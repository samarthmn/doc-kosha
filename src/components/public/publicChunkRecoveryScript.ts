import { getPublicMessages } from "@/modules/public-links/i18n";
import { PUBLIC_LANGUAGE_VALUES } from "@/modules/public-links/types";

/**
 * Inline recovery watchdog for the public recipient routes (/d, /r).
 *
 * When a JS chunk fails to load (stale chunk URLs after a deploy, a blocked
 * request, a flaky network), client hydration dies before React mounts, so
 * neither error.tsx nor global-error ever renders — recipients are stuck on
 * the server-rendered loading screen with no way forward. Worse, some chunk
 * failures surface only as resource error events that can fire before any
 * body script has registered a listener, so event listening alone is not
 * reliable. This script therefore recovers without React on two signals:
 *
 * 1. Fast path: window "error" / "unhandledrejection" events that look like
 *    chunk-load failures.
 * 2. Backstop: a post-`load` hydration deadline. PublicHydrationMarker (in
 *    the /d and /r layouts) sets `__dkPublicHydrated` when React mounts; if
 *    the flag never appears, hydration is dead regardless of why.
 *
 * Recovery reloads once per short window (fresh HTML references fresh chunk
 * URLs, which resolves the stale-deploy case) and falls back to a plain
 * reload prompt when reloading did not help. It self-gates to /d and /r.
 *
 * 3. Caught chunk errors: when React has mounted and a page chunk fails, the
 *    route's error boundary (PublicRouteErrorScreen) catches the error, so
 *    neither signal above sees it. The boundary calls
 *    `window.__dkChunkReloadOnce(error)`, which takes the same one reload per
 *    window and otherwise leaves the boundary's own reload screen in place.
 *    The boundary first asks `window.__dkChunkReloadPending(error)` and shows
 *    nothing while that reload is due, so the prompt appears only once the
 *    reload has been used.
 *
 * The prompt speaks the link's language: the viewer's server HTML wraps the
 * page in `[data-dk-public-shell]` with the link's `lang`, which is there even
 * when React never mounts.
 */
const recoveryCopy = Object.fromEntries(
  PUBLIC_LANGUAGE_VALUES.map((language) => {
    const { viewer } = getPublicMessages(language);
    return [
      language,
      {
        message: viewer.chunkRecoveryMessage,
        reload: viewer.routeError.reload,
      },
    ];
  }),
);

export const publicChunkRecoveryScript = `(function () {
  if (!/^\\/(d|r)\\//.test(window.location.pathname)) return;
  var COPY = ${JSON.stringify(recoveryCopy)};
  // Keyed on the path the reload happens at, read when it is taken: after
  // navigating inside a room, the reload loads the file's path, so that is
  // the path whose one reload has been used (DK-59).
  var reloadKey = function () {
    return "dk-chunk-recovery:" + window.location.pathname;
  };
  var RELOAD_WINDOW_MS = 30000;
  var HYDRATION_GRACE_MS = 8000;

  var isChunkLoadError = function (candidate) {
    if (!candidate) return false;
    var name = typeof candidate.name === "string" ? candidate.name : "";
    if (name === "ChunkLoadError") return true;
    var message = typeof candidate.message === "string" ? candidate.message : String(candidate);
    return /Failed to load chunk|Loading chunk .* failed|error loading dynamically imported module|Importing a module script failed/i.test(message);
  };

  var showReloadPrompt = function () {
    if (!document.body || document.getElementById("dk-chunk-recovery-prompt")) return;
    var shell = document.querySelector("[data-dk-public-shell]");
    var language = shell && shell.getAttribute("lang");
    if (!language || !Object.prototype.hasOwnProperty.call(COPY, language)) language = "en";
    var copy = COPY[language];
    var overlay = document.createElement("div");
    overlay.id = "dk-chunk-recovery-prompt";
    overlay.setAttribute("role", "alert");
    overlay.setAttribute("lang", language);
    overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:24px;background-color:Canvas;color:CanvasText;text-align:center;";
    var box = document.createElement("div");
    box.style.cssText = "max-width:26rem;font:14px/1.6 system-ui,sans-serif;";
    var text = document.createElement("p");
    text.textContent = copy.message;
    text.style.cssText = "margin:0 0 16px;";
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = copy.reload;
    button.style.cssText = "font:inherit;padding:8px 20px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;";
    button.onclick = function () { window.location.reload(); };
    box.appendChild(text);
    box.appendChild(button);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  };

  var reloadDue = function () {
    var lastReloadAt = 0;
    try {
      lastReloadAt = Number(window.sessionStorage.getItem(reloadKey()) || 0);
    } catch (storageError) {}
    return Date.now() - lastReloadAt > RELOAD_WINDOW_MS;
  };

  var reloadOnce = function () {
    if (!reloadDue()) return false;
    try {
      window.sessionStorage.setItem(reloadKey(), String(Date.now()));
      window.location.reload();
      return true;
    } catch (storageError) {}
    return false;
  };

  var recover = function () {
    if (window.__dkPublicHydrated) return;
    if (!reloadOnce()) showReloadPrompt();
  };

  window.__dkChunkReloadOnce = function (error) {
    return isChunkLoadError(error) && reloadOnce();
  };
  // Asks without reloading, so the error screen can stay blank instead of
  // flashing its reload prompt just before the automatic reload.
  window.__dkChunkReloadPending = function (error) {
    return isChunkLoadError(error) && reloadDue();
  };

  window.addEventListener("error", function (event) {
    if (event && isChunkLoadError(event.error)) recover();
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    if (event && isChunkLoadError(event.reason)) recover();
  });

  var armHydrationDeadline = function () {
    window.setTimeout(function () {
      if (!window.__dkPublicHydrated) recover();
    }, HYDRATION_GRACE_MS);
  };
  if (document.readyState === "complete") {
    armHydrationDeadline();
  } else {
    window.addEventListener("load", armHydrationDeadline);
  }
})();`;
