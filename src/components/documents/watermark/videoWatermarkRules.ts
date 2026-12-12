/**
 * Video rules on watermark links (DK-13, decision 20, Q16). The mark lives
 * inside the video.js player element, so only places that keep that element
 * on screen may show the video: the page and the player's own fullscreen.
 * Picture-in-picture, the device's own fullscreen player (iPhone) and the
 * bare `<video>` element in fullscreen would show the file without the mark,
 * so they are off, or left at once with playback paused.
 */

type EventSource = Pick<
  EventTarget,
  "addEventListener" | "removeEventListener"
>;

export type FullscreenDocumentLike = EventSource & {
  readonly fullscreenEnabled?: boolean;
  readonly webkitFullscreenEnabled?: boolean;
  readonly fullscreenElement?: unknown;
  readonly webkitFullscreenElement?: unknown;
  readonly pictureInPictureElement?: unknown;
  exitFullscreen?: () => Promise<void> | void;
  webkitExitFullscreen?: () => void;
  exitPictureInPicture?: () => Promise<void> | void;
};

export type GuardedVideoLike = EventSource & {
  pause: () => void;
  readonly webkitDisplayingFullscreen?: boolean;
  readonly webkitPresentationMode?: string;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitExitFullscreen?: () => void;
};

/**
 * True where the page can put the player element itself in fullscreen. Where
 * it cannot (iPhone), video fullscreen means the device's own player, which
 * leaves the mark behind.
 */
export const supportsElementFullscreen = (
  doc: Pick<
    FullscreenDocumentLike,
    "fullscreenEnabled" | "webkitFullscreenEnabled"
  >,
): boolean =>
  doc.fullscreenEnabled === true || doc.webkitFullscreenEnabled === true;

/** video.js options for a watermark link. */
export const onScreenWatermarkPlayerOptions = ({
  elementFullscreen,
}: {
  elementFullscreen: boolean;
}) => ({
  disablePictureInPicture: true,
  enableDocumentPictureInPicture: false,
  controlBar: {
    pictureInPictureToggle: false,
    fullscreenToggle: elementFullscreen,
  },
  userActions: { doubleClick: elementFullscreen },
});

/** True when the `<video>` element alone fills the screen, without the mark. */
export const isBareVideoFullscreen = (
  doc: Pick<
    FullscreenDocumentLike,
    "fullscreenElement" | "webkitFullscreenElement"
  >,
  video: Pick<GuardedVideoLike, "webkitDisplayingFullscreen">,
): boolean =>
  (doc.fullscreenElement != null && doc.fullscreenElement === video) ||
  (doc.webkitFullscreenElement != null &&
    doc.webkitFullscreenElement === video) ||
  video.webkitDisplayingFullscreen === true;

const ignoreRejection = (result: Promise<void> | void): void => {
  if (result && typeof result.catch === "function") {
    result.catch(() => undefined);
  }
};

const run = (step: () => void): void => {
  try {
    step();
  } catch {
    // Leaving a mode can throw where it is half supported; the pause stands.
  }
};

/**
 * Pauses the video and leaves the mode whenever the bare video goes
 * fullscreen, picture-in-picture starts, or the device's own player takes
 * over. Checks once at the start too. Returns the cleanup.
 */
export const guardOnScreenWatermarkVideo = ({
  document: doc,
  video,
}: {
  document: FullscreenDocumentLike;
  video: GuardedVideoLike;
}): (() => void) => {
  const pause = () => run(() => video.pause());

  const leaveBareFullscreen = () => {
    if (!isBareVideoFullscreen(doc, video)) return;
    pause();
    run(() => {
      if (typeof doc.exitFullscreen === "function") {
        ignoreRejection(doc.exitFullscreen());
      } else if (typeof doc.webkitExitFullscreen === "function") {
        doc.webkitExitFullscreen();
      } else if (typeof video.webkitExitFullscreen === "function") {
        video.webkitExitFullscreen();
      }
    });
  };

  const leavePictureInPicture = () => {
    pause();
    run(() => {
      if (doc.pictureInPictureElement && doc.exitPictureInPicture) {
        ignoreRejection(doc.exitPictureInPicture());
      }
    });
  };

  const leaveNativePlayer = () => {
    pause();
    run(() => video.webkitExitFullscreen?.());
  };

  const leavePresentationMode = () => {
    const mode = video.webkitPresentationMode;
    if (!mode || mode === "inline") return;
    pause();
    run(() => video.webkitSetPresentationMode?.("inline"));
  };

  doc.addEventListener("fullscreenchange", leaveBareFullscreen);
  doc.addEventListener("webkitfullscreenchange", leaveBareFullscreen);
  video.addEventListener("enterpictureinpicture", leavePictureInPicture);
  video.addEventListener("webkitbeginfullscreen", leaveNativePlayer);
  video.addEventListener(
    "webkitpresentationmodechanged",
    leavePresentationMode,
  );

  leaveBareFullscreen();
  if (
    doc.pictureInPictureElement != null &&
    doc.pictureInPictureElement === video
  ) {
    leavePictureInPicture();
  }
  leavePresentationMode();

  return () => {
    doc.removeEventListener("fullscreenchange", leaveBareFullscreen);
    doc.removeEventListener("webkitfullscreenchange", leaveBareFullscreen);
    video.removeEventListener("enterpictureinpicture", leavePictureInPicture);
    video.removeEventListener("webkitbeginfullscreen", leaveNativePlayer);
    video.removeEventListener(
      "webkitpresentationmodechanged",
      leavePresentationMode,
    );
  };
};
