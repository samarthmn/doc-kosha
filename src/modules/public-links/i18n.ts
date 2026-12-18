import {
  DEFAULT_PUBLIC_LANGUAGE,
  type PublicLanguage,
} from "@/modules/public-links/types";

/** The kinds of file a viewer can open; matches `describeFileType`. */
export type PublicResourceCategory = "doc" | "image" | "video" | "audio";

/**
 * Every string video.js passes through `localize`: the keys of its English
 * dictionary plus the literal labels in its code. `public-i18n.test.ts` checks
 * this list against the installed video.js, so an upgrade that adds a label
 * fails until it is translated.
 */
export const VIDEO_JS_LABELS = [
  "Audio Player",
  "Video Player",
  "Play",
  "Pause",
  "Replay",
  "Current Time",
  "Duration",
  "Remaining Time",
  "Stream Type",
  "LIVE",
  "Seek to live, currently behind live",
  "Seek to live, currently playing live",
  "Loaded",
  "Progress",
  "Progress Bar",
  "progress bar timing: currentTime={1} duration={2}",
  "Fullscreen",
  "Exit Fullscreen",
  "Mute",
  "Unmute",
  "Playback Rate",
  "Subtitles",
  "subtitles off",
  "Captions",
  "captions off",
  "Chapters",
  "Descriptions",
  "descriptions off",
  "Audio Track",
  "Volume Level",
  "You aborted the media playback",
  "A network error caused the media download to fail part-way.",
  "The media could not be loaded, either because the server or network failed or because the format is not supported.",
  "The media playback was aborted due to a corruption problem or because the media used features your browser did not support.",
  "No compatible source was found for this media.",
  "The media is encrypted and we do not have the keys to decrypt it.",
  "Play Video",
  "Close",
  "Close Modal Dialog",
  "Modal Window",
  "This is a modal window",
  "This is a modal window.",
  "This modal can be closed by pressing the Escape key or activating the close button.",
  ", opens captions settings dialog",
  ", opens subtitles settings dialog",
  ", opens descriptions settings dialog",
  ", selected",
  "captions settings",
  "subtitles settings",
  "descriptions settings",
  "Text",
  "White",
  "Black",
  "Red",
  "Green",
  "Blue",
  "Yellow",
  "Magenta",
  "Cyan",
  "Background",
  "Window",
  "Transparent",
  "Semi-Transparent",
  "Opaque",
  "Font Size",
  "Text Edge Style",
  "None",
  "Raised",
  "Depressed",
  "Uniform",
  "Drop shadow",
  "Font Family",
  "Proportional Sans-Serif",
  "Monospace Sans-Serif",
  "Proportional Serif",
  "Monospace Serif",
  "Casual",
  "Script",
  "Small Caps",
  "Reset",
  "restore all settings to the default values",
  "Done",
  "Caption Settings Dialog",
  "Beginning of dialog window. Escape will cancel and close the window.",
  "End of dialog window.",
  "{1} is loading.",
  "Exit Picture-in-Picture",
  "Picture-in-Picture",
  "Playing in Picture-in-Picture",
  "Playing in picture-in-picture",
  "No content",
  "Color",
  "Opacity",
  "Text Background",
  "Caption Area Background",
  "Skip backward {1} seconds",
  "Skip forward {1} seconds",
  "Skip Backward",
  "Skip Forward",
  "Time",
] as const;

type VideoJsLabel = (typeof VIDEO_JS_LABELS)[number];

type ResourceCopy = {
  /** Fallback file name, e.g. "Document". */
  label: string;
  /** Used in gate sentences, e.g. "this document". */
  plainName: string;
  /** Used in gate sentences, e.g. "view". */
  actionVerb: string;
};

type TitledCopy = { title: string; description: string };

/**
 * The fixed reasons a viewer may see when a background job fails. The server
 * maps each stored error code to one of these; raw errors are never shown.
 */
export const PUBLIC_JOB_FAILURE_REASONS = [
  "generic",
  "sourceMissing",
  "watermarkFailed",
  "accessRevoked",
  "limitExceeded",
  "timedOut",
] as const;
export type PublicJobFailureReason =
  (typeof PUBLIC_JOB_FAILURE_REASONS)[number];

/** A whole number in the link's language, e.g. "20,000" or "20 000". */
const formatCount = (languageTag: string, value: number): string =>
  new Intl.NumberFormat(languageTag, { maximumFractionDigits: 0 }).format(
    value,
  );

/** Bytes as a number of GiB in the link's language, e.g. "10" or "1,5". */
const formatGibibytes = (languageTag: string, bytes: number): string =>
  new Intl.NumberFormat(languageTag, { maximumFractionDigits: 1 }).format(
    bytes / 1024 ** 3,
  );

export type PublicMessages = {
  metadata: {
    documentViewerTitle: string;
    documentViewerDescription: string;
    dataRoomViewerTitle: string;
    dataRoomViewerDescription: string;
    secureViewerLinkTitle: string;
    secureViewerLinkDescription: string;
  };
  header: {
    sharedViaDocKosha: string;
    feedback: string;
    giveFeedback: string;
    feedbackPlaceholder: string;
    submitFeedback: string;
    comments: string;
    hideComments: string;
    showComments: string;
    qAndA: string;
    frequentlyAskedQuestions: string;
    download: string;
    verifiedWorkspace: string;
    backToDataRoom: string;
    poweredByDocKosha: string;
    documentTitleFallback: string;
    logoAlt: string;
    feedbackSubmitFailed: string;
  };
  common: {
    emailRequired: string;
    validEmailRequired: string;
    enterVerificationCode: string;
    failedToSendCode: string;
    verificationFailed: string;
    unableToVerifyNdaStatus: string;
    unableToOpenLink: string;
    incorrectPassword: string;
    passwordRequired: string;
    linkUnavailable: string;
    tryAgain: string;
    tryDifferentAccount: string;
    sending: string;
    sendCode: string;
    resendCode: string;
    resendIn: (seconds: number) => string;
    changeEmail: string;
    verify: string;
    verifying: string;
    checking: string;
    continue: string;
    change: string;
    loadingDataRoom: string;
    didntGetCode: string;
    contactLinkOwner: string;
    contactSenderForHelp: string;
    close: string;
    cancel: string;
    emailAddressLabel: string;
    verificationCodeLabel: string;
    accessPasswordLabel: string;
    emailNotAllowed: string;
    tooManyRequests: string;
    invalidOrExpiredCode: string;
    devVerificationCode: (code: string) => string;
  };
  document: {
    emailVerificationRequired: string;
    verifyEmailToAccess: (
      resourceActionVerb: string,
      resourcePlainName: string,
    ) => string;
    passwordProtectedLink: string;
    protectedDescription: (
      resourceActionVerb: string,
      resourcePlainName: string,
    ) => string;
    unlock: string;
    enterEmailPlaceholder: string;
    enterCodePlaceholder: string;
    enterPasswordPlaceholder: string;
    verifyEmailToCommentTitle: string;
    verifyEmailToCommentDescription: string;
    sendCommentCode: string;
    commentEmailPlaceholder: string;
    commentCodePlaceholder: string;
    documentResolveError: (code: string) => string;
    sharedDocumentFallback: string;
    unableToDownload: string;
    unableToPrint: string;
    allowPopupsToPrint: string;
    commentActionFailed: string;
    commentSelectionFailed: string;
    commentEmailLabel: string;
    commentCodeLabel: string;
  };
  dataRoom: {
    protectedTitle: string;
    protectedDescription: string;
    unlock: string;
    emailVerificationRequired: string;
    verifyEmailDescription: string;
    dataRoomResolveError: (code: string) => string;
    browseFolders: string;
    browseSharedContent: string;
    viewingFolderContents: string;
    downloadEntireDataRoomZip: string;
    downloadThisFolderZip: string;
    noFolderSelectedForDownload: string;
    unableToDownloadZip: string;
    foldersTitle: string;
    noDocumentsYet: string;
    emptyFolder: string;
    name: string;
    size: string;
    actions: string;
    empty: string;
    fileCount: (count: number) => string;
    open: string;
    allDocuments: string;
    untitledFolder: string;
    untitledDocument: string;
    resourcePlainName: string;
    resourceActionVerb: string;
    breadcrumbs: string;
    /** The room was disabled after the viewer opened it. */
    roomUnavailable: TitledCopy;
  };
  comments: {
    addComment: string;
    threadTitle: string;
    commentPlaceholder: string;
    replyPlaceholder: string;
    submitComment: string;
    sendReply: string;
    loadingThread: string;
    unableToLoadThread: string;
    closeComments: string;
    resolve: string;
    reopen: string;
    resolved: string;
    viewThread: string;
    hideThread: string;
    deleteComment: string;
    deleted: string;
    resolvedDescription: string;
    openCommentThread: string;
    you: string;
    viewer: string;
    /** Links whose comments are private to each viewer and the team. */
    privateThreads: {
      /** Badge on a private thread. */
      badge: string;
      /** Shown above the comments on a private-comments link. */
      explanation: string;
      emptyState: string;
      /** An unverified viewer sees no private thread. */
      verifyToView: string;
    };
    /** Comment requests refused by an identity gate. */
    gateErrors: {
      emailVerificationRequired: string;
      ndaSignatureRequired: string;
      /** 403 `NDA_PDF_PENDING`: signed, but the PDF is not ready yet. */
      ndaPdfPending: string;
    };
  };
  nda: {
    processingTitle: string;
    processingMessage: string;
    retrying: string;
    signAgain: string;
    introTitle: string;
    verifyEmailTitle: string;
    verifyEmailDescription: string;
    sendVerificationCode: string;
    signTitle: string;
    signDescription: string;
    fullNameLabel: string;
    fullNamePlaceholder: string;
    emailLabel: string;
    emailPlaceholder: string;
    verificationCodePlaceholder: string;
    emailVerified: string;
    agreementBetween: (
      workspaceName: string,
      fullName: string,
      resourcePlainName: string,
    ) => string;
    /** Stands in for the workspace name in `agreementBetween`. */
    workspaceFallback: string;
    templateUnavailable: string;
    agreementPreview: string;
    reviewBeforeSigning: string;
    drawSignature: string;
    typeSignature: string;
    selected: string;
    drawSignatureHelp: string;
    clearSignature: string;
    typeSignaturePlaceholder: string;
    acceptAndSign: string;
    signing: string;
    enterFullName: string;
    provideSignature: string;
    failedToSign: string;
    /** Before signing: no provisional timestamp, only this sentence. */
    signingTimeNotice: string;
    /**
     * Stand in for the covered document or room name until the server sends
     * it; they fit the resource slot of `agreementBetween`.
     */
    coveredDocumentPlaceholder: string;
    coveredDataRoomPlaceholder: string;
    /** Label beside the signing time recorded in the signed PDF. */
    recordedTimeLabel: string;
    introDescription: (
      workspaceName: string | null,
      resourceActionVerb: string,
      resourceQuotedName: string,
      resourcePlainName: string,
    ) => string;
  };
  emails: {
    linkOtpSubject: string;
    linkOtpTitle: string;
    linkOtpPreheader: string;
    linkOtpIntro: string;
    linkOtpExpiry: (minutes: number) => string;
    linkInviteSubjectDocument: (resourceName: string) => string;
    linkInviteSubjectDataRoom: (resourceName: string) => string;
    linkInviteTitleDocument: string;
    linkInviteTitleDataRoom: string;
    linkInvitePreheader: (resourceName: string) => string;
    linkInviteIntroDocument: (resourceName: string) => string;
    linkInviteIntroDataRoom: (resourceName: string) => string;
    linkInviteOpenLink: string;
    linkInviteExpiry: (dateLabel: string) => string;
    ndaSignedViewerSubject: (resourceTitle: string) => string;
    ndaSignedViewerTitle: string;
    ndaSignedViewerPreheader: (workspaceName: string) => string;
    ndaSignedViewerBody: (
      contextLabel: string,
      resourceTitle: string,
    ) => string;
    ndaSignedViewerAttachment: string;
    commentReplySubject: (documentTitle: string) => string;
    commentReplyTitle: string;
    commentReplyPreheader: string;
    commentReplyBody: (
      replyAuthorEmail: string,
      documentTitle: string,
    ) => string;
    commentReplyLine: (replyBody: string) => string;
    commentReplyOpenDocument: string;
  };
  /** Shared viewer surfaces: loading, processing, errors, PDF controls. */
  viewer: {
    loading: string;
    resources: Record<PublicResourceCategory, ResourceCopy>;
    loadingResource: (category: PublicResourceCategory) => string;
    processingResource: (category: PublicResourceCategory) => string;
    noAccess: (category: PublicResourceCategory) => string;
    securePreviewUnavailable: string;
    refresh: string;
    processingTakingLonger: string;
    refreshToCheckStatus: string;
    restartProcessing: string;
    previewAppearsWhenReady: string;
    processingFailed: string;
    queuedForProcessing: string;
    retryProcessing: string;
    startProcessing: string;
    previewNotReady: string;
    previewBeingPrepared: string;
    previewNotSupported: (extension: string) => string;
    downloadFile: string;
    /** Byte, kilobyte, megabyte, gigabyte and terabyte symbols. */
    fileSizeUnits: readonly [string, string, string, string, string];
    screenshotProtectionTitle: string;
    screenshotProtectionNote: string;
    collapseFolder: (folderName: string) => string;
    expandFolder: (folderName: string) => string;
    image: {
      loading: string;
      alt: string;
      loadFailed: string;
    };
    pdf: {
      pages: string;
      outline: string;
      files: string;
      openSidebar: string;
      hideSidebar: string;
      showSidebar: string;
      previousPage: string;
      currentPage: string;
      nextPage: string;
      zoomOut: string;
      zoomLevel: string;
      zoomIn: string;
      pageFit: string;
      pageWidth: string;
      actualSize: string;
      rotateLeft: string;
      rotateRight: string;
      download: string;
      print: string;
      moreActions: string;
      documentNavigation: string;
      search: string;
      searchPlaceholder: string;
      searchDocument: string;
      noResults: string;
      matchCase: string;
      wholeWords: string;
      previousMatch: string;
      nextMatch: string;
      collapseSection: string;
      expandSection: string;
      untitledBookmark: string;
      loadingOutline: string;
      noBookmarks: string;
      noPages: string;
      /** A page's name for thumbnails and screen readers, e.g. "Page 3". */
      page: (page: number | string) => string;
      loadingAttachments: string;
      noAttachments: string;
      passwordRequired: string;
      passwordIncorrect: string;
      passwordLabel: string;
      submit: string;
      loadingDocument: string;
      couldNotLoad: string;
      loadError: Record<
        "bandwidth" | "forbidden" | "missing" | "generic",
        TitledCopy
      >;
      retry: string;
      /** pdf.js alt text for a note icon, e.g. "[Comment Annotation]". */
      textAnnotation: (type: string) => string;
      showComment: string;
    };
    routeError: TitledCopy & { reload: string };
    chunkRecoveryMessage: string;
  };
  /** The video and audio players, including every video.js label. */
  player: {
    loadingVideo: string;
    unableToPlayVideo: string;
    videoPlayerFailed: string;
    videoInlineUnavailable: (extension: string) => string;
    videoInlineUnsupported: (extension: string) => string;
    videoCodecUnsupportedDownload: string;
    videoCodecUnsupported: string;
    audioUnsupported: (extension: string) => string;
    videoJs: Record<VideoJsLabel, string>;
  };
  /** Viewer messages from the copy table (V1 to V4) and later phases. */
  messages: {
    /** V1: preview failed; no download, or a watermark link. */
    previewFailed: string;
    /** V2: preview failed; downloads allowed and no watermark. */
    previewFailedCanDownload: string;
    /** V2 button. */
    downloadFile: string;
    /** V3: the on-screen watermark could not be drawn. */
    watermarkFailed: string;
    /** V4: a room's list could not load in full. */
    roomListFailed: string;
    /** V4 button. */
    tryAgain: string;
  };
  /** A large room prepared as one ZIP in the background. */
  roomZip: {
    requestTitle: string;
    requestDescription: string;
    requestButton: string;
    requesting: string;
    preparingTitle: string;
    preparingDescription: string;
    progress: (done: number, total: number) => string;
    /** Accessible name of the progress bar. */
    progressLabel: string;
    readyTitle: string;
    readyDescription: string;
    download: string;
    failedTitle: string;
    retry: string;
    prepareAgain: string;
    requestFailed: string;
    statusCheckFailed: string;
    /** Title for either ceiling being exceeded. */
    tooLargeTitle: string;
    /** More than `BACKGROUND_ZIP_MAX_FILES` files. */
    tooManyFiles: (maxFiles: number) => string;
    /** More than `BACKGROUND_ZIP_MAX_BYTES` bytes. */
    tooManyBytes: (maxBytes: number) => string;
    /** A large room while background jobs are switched off. */
    backgroundUnavailable: string;
    /** The link's required watermark includes the viewer's IP address. */
    ipWatermarkRefused: TitledCopy;
    accessLost: string;
    downloadsDisabled: string;
    expired: string;
    /** A ready ZIP no longer matches the viewer's access or watermark. */
    outOfDate: string;
    failureReasons: Record<PublicJobFailureReason, string>;
  };
  /** The analytics consent banner, which follows `<html lang>`. */
  cookieBanner: {
    title: string;
    gpcEnabled: string;
    optInOnly: string;
    manageAnytime: string;
    close: string;
    analytics: string;
    analyticsDescription: string;
    toggleAnalytics: string;
    sessionRecording: string;
    sessionRecordingDescription: string;
    toggleSessionRecording: string;
    customize: string;
    cancel: string;
    savePreferences: string;
    reject: string;
    accept: string;
  };
};

const ENGLISH_RESOURCES: Record<PublicResourceCategory, ResourceCopy> = {
  doc: { label: "Document", plainName: "this document", actionVerb: "view" },
  image: { label: "Image", plainName: "this image", actionVerb: "view" },
  video: { label: "Video", plainName: "this video", actionVerb: "watch" },
  audio: { label: "Audio", plainName: "this audio", actionVerb: "listen to" },
};

const ENGLISH_NOUNS: Record<PublicResourceCategory, string> = {
  doc: "document",
  image: "image",
  video: "video",
  audio: "audio",
};

// video.js speaks English by default; its English dictionary only rewrites
// the progress bar's value text.
const ENGLISH_VIDEO_JS_LABELS: Record<VideoJsLabel, string> = {
  ...(Object.fromEntries(
    VIDEO_JS_LABELS.map((label) => [label, label]),
  ) as Record<VideoJsLabel, string>),
  "progress bar timing: currentTime={1} duration={2}": "{1} of {2}",
};

// The video.js control labels in French.
const FRENCH_VIDEO_JS_LABELS: Record<VideoJsLabel, string> = {
  "Audio Player": "Lecteur audio",
  "Video Player": "Lecteur vidéo",
  Play: "Lecture",
  Pause: "Pause",
  Replay: "Revoir",
  "Current Time": "Temps écoulé",
  Duration: "Durée",
  "Remaining Time": "Temps restant",
  "Stream Type": "Type de flux",
  LIVE: "EN DIRECT",
  "Seek to live, currently behind live":
    "Revenir au direct, actuellement en différé",
  "Seek to live, currently playing live":
    "Revenir au direct, actuellement en direct",
  Loaded: "Chargé",
  Progress: "Progression",
  "Progress Bar": "Barre de progression",
  "progress bar timing: currentTime={1} duration={2}": "{1} sur {2}",
  Fullscreen: "Plein écran",
  "Exit Fullscreen": "Quitter le plein écran",
  Mute: "Couper le son",
  Unmute: "Rétablir le son",
  "Playback Rate": "Vitesse de lecture",
  Subtitles: "Sous-titres",
  "subtitles off": "sous-titres désactivés",
  Captions: "Sous-titres pour malentendants",
  "captions off": "sous-titres pour malentendants désactivés",
  Chapters: "Chapitres",
  Descriptions: "Audiodescription",
  "descriptions off": "audiodescription désactivée",
  "Audio Track": "Piste audio",
  "Volume Level": "Niveau du volume",
  "You aborted the media playback": "Vous avez interrompu la lecture.",
  "A network error caused the media download to fail part-way.":
    "Une erreur réseau a interrompu le téléchargement du média.",
  "The media could not be loaded, either because the server or network failed or because the format is not supported.":
    "Le média n’a pas pu être chargé, soit à cause d’une erreur du serveur ou du réseau, soit parce que son format n’est pas pris en charge.",
  "The media playback was aborted due to a corruption problem or because the media used features your browser did not support.":
    "La lecture a été interrompue, car le média est corrompu ou utilise des fonctionnalités que votre navigateur ne prend pas en charge.",
  "No compatible source was found for this media.":
    "Aucune source compatible n’a été trouvée pour ce média.",
  "The media is encrypted and we do not have the keys to decrypt it.":
    "Le média est chiffré et nous ne disposons pas des clés pour le déchiffrer.",
  "Play Video": "Lire la vidéo",
  Close: "Fermer",
  "Close Modal Dialog": "Fermer la boîte de dialogue",
  "Modal Window": "Fenêtre modale",
  "This is a modal window": "Ceci est une fenêtre modale",
  "This is a modal window.": "Ceci est une fenêtre modale.",
  "This modal can be closed by pressing the Escape key or activating the close button.":
    "Vous pouvez fermer cette fenêtre en appuyant sur la touche Échap ou en activant le bouton Fermer.",
  ", opens captions settings dialog":
    ", ouvre les paramètres des sous-titres pour malentendants",
  ", opens subtitles settings dialog": ", ouvre les paramètres des sous-titres",
  ", opens descriptions settings dialog":
    ", ouvre les paramètres de l’audiodescription",
  ", selected": ", sélectionné",
  "captions settings": "paramètres des sous-titres pour malentendants",
  "subtitles settings": "paramètres des sous-titres",
  "descriptions settings": "paramètres de l’audiodescription",
  Text: "Texte",
  White: "Blanc",
  Black: "Noir",
  Red: "Rouge",
  Green: "Vert",
  Blue: "Bleu",
  Yellow: "Jaune",
  Magenta: "Magenta",
  Cyan: "Cyan",
  Background: "Arrière-plan",
  Window: "Fenêtre",
  Transparent: "Transparent",
  "Semi-Transparent": "Semi-transparent",
  Opaque: "Opaque",
  "Font Size": "Taille de police",
  "Text Edge Style": "Style de contour du texte",
  None: "Aucun",
  Raised: "En relief",
  Depressed: "En creux",
  Uniform: "Uniforme",
  "Drop shadow": "Ombre portée",
  "Font Family": "Police",
  "Proportional Sans-Serif": "Sans empattement proportionnelle",
  "Monospace Sans-Serif": "Sans empattement à chasse fixe",
  "Proportional Serif": "Avec empattement proportionnelle",
  "Monospace Serif": "Avec empattement à chasse fixe",
  Casual: "Décontractée",
  Script: "Manuscrite",
  "Small Caps": "Petites majuscules",
  Reset: "Réinitialiser",
  "restore all settings to the default values":
    "rétablir tous les paramètres par défaut",
  Done: "Terminé",
  "Caption Settings Dialog": "Paramètres des sous-titres",
  "Beginning of dialog window. Escape will cancel and close the window.":
    "Début de la boîte de dialogue. La touche Échap annule et ferme la fenêtre.",
  "End of dialog window.": "Fin de la boîte de dialogue.",
  "{1} is loading.": "{1} en cours de chargement.",
  "Exit Picture-in-Picture": "Quitter le mode image dans l’image",
  "Picture-in-Picture": "Image dans l’image",
  "Playing in Picture-in-Picture": "Lecture en mode image dans l’image",
  "Playing in picture-in-picture": "Lecture en mode image dans l’image",
  "No content": "Aucun contenu",
  Color: "Couleur",
  Opacity: "Opacité",
  "Text Background": "Arrière-plan du texte",
  "Caption Area Background": "Arrière-plan de la zone des sous-titres",
  "Skip backward {1} seconds": "Reculer de {1} secondes",
  "Skip forward {1} seconds": "Avancer de {1} secondes",
  "Skip Backward": "Reculer",
  "Skip Forward": "Avancer",
  Time: "Temps",
};

// The video.js control labels in Spanish.
const SPANISH_VIDEO_JS_LABELS: Record<VideoJsLabel, string> = {
  "Audio Player": "Reproductor de audio",
  "Video Player": "Reproductor de vídeo",
  Play: "Reproducir",
  Pause: "Pausa",
  Replay: "Volver a reproducir",
  "Current Time": "Tiempo actual",
  Duration: "Duración",
  "Remaining Time": "Tiempo restante",
  "Stream Type": "Tipo de transmisión",
  LIVE: "EN DIRECTO",
  "Seek to live, currently behind live": "Ir al directo; ahora en diferido",
  "Seek to live, currently playing live": "Ir al directo; ahora en directo",
  Loaded: "Cargado",
  Progress: "Progreso",
  "Progress Bar": "Barra de progreso",
  "progress bar timing: currentTime={1} duration={2}": "{1} de {2}",
  Fullscreen: "Pantalla completa",
  "Exit Fullscreen": "Salir de pantalla completa",
  Mute: "Silenciar",
  Unmute: "Activar sonido",
  "Playback Rate": "Velocidad de reproducción",
  Subtitles: "Subtítulos",
  "subtitles off": "subtítulos desactivados",
  Captions: "Subtítulos para sordos",
  "captions off": "subtítulos para sordos desactivados",
  Chapters: "Capítulos",
  Descriptions: "Audiodescripción",
  "descriptions off": "audiodescripción desactivada",
  "Audio Track": "Pista de audio",
  "Volume Level": "Nivel de volumen",
  "You aborted the media playback": "Has cancelado la reproducción.",
  "A network error caused the media download to fail part-way.":
    "Un error de red ha interrumpido la descarga del contenido.",
  "The media could not be loaded, either because the server or network failed or because the format is not supported.":
    "No se ha podido cargar el contenido, bien por un fallo del servidor o de la red, bien porque el formato no es compatible.",
  "The media playback was aborted due to a corruption problem or because the media used features your browser did not support.":
    "La reproducción se ha interrumpido porque el contenido está dañado o usa funciones que tu navegador no admite.",
  "No compatible source was found for this media.":
    "No se ha encontrado ninguna fuente compatible para este contenido.",
  "The media is encrypted and we do not have the keys to decrypt it.":
    "El contenido está cifrado y no tenemos las claves para descifrarlo.",
  "Play Video": "Reproducir vídeo",
  Close: "Cerrar",
  "Close Modal Dialog": "Cerrar cuadro de diálogo",
  "Modal Window": "Ventana modal",
  "This is a modal window": "Esta es una ventana modal",
  "This is a modal window.": "Esta es una ventana modal.",
  "This modal can be closed by pressing the Escape key or activating the close button.":
    "Puedes cerrar esta ventana pulsando la tecla Esc o activando el botón Cerrar.",
  ", opens captions settings dialog":
    ", abre la configuración de subtítulos para sordos",
  ", opens subtitles settings dialog": ", abre la configuración de subtítulos",
  ", opens descriptions settings dialog":
    ", abre la configuración de la audiodescripción",
  ", selected": ", seleccionado",
  "captions settings": "configuración de subtítulos para sordos",
  "subtitles settings": "configuración de subtítulos",
  "descriptions settings": "configuración de la audiodescripción",
  Text: "Texto",
  White: "Blanco",
  Black: "Negro",
  Red: "Rojo",
  Green: "Verde",
  Blue: "Azul",
  Yellow: "Amarillo",
  Magenta: "Magenta",
  Cyan: "Cian",
  Background: "Fondo",
  Window: "Ventana",
  Transparent: "Transparente",
  "Semi-Transparent": "Semitransparente",
  Opaque: "Opaco",
  "Font Size": "Tamaño de fuente",
  "Text Edge Style": "Estilo del borde del texto",
  None: "Ninguno",
  Raised: "En relieve",
  Depressed: "Hundido",
  Uniform: "Uniforme",
  "Drop shadow": "Sombra paralela",
  "Font Family": "Familia de fuentes",
  "Proportional Sans-Serif": "Sans serif proporcional",
  "Monospace Sans-Serif": "Sans serif monoespaciada",
  "Proportional Serif": "Serif proporcional",
  "Monospace Serif": "Serif monoespaciada",
  Casual: "Informal",
  Script: "Manuscrita",
  "Small Caps": "Versalitas",
  Reset: "Restablecer",
  "restore all settings to the default values":
    "restablecer todos los ajustes a los valores predeterminados",
  Done: "Listo",
  "Caption Settings Dialog": "Configuración de subtítulos",
  "Beginning of dialog window. Escape will cancel and close the window.":
    "Inicio del cuadro de diálogo. Pulsa Esc para cancelar y cerrar la ventana.",
  "End of dialog window.": "Fin del cuadro de diálogo.",
  "{1} is loading.": "{1} se está cargando.",
  "Exit Picture-in-Picture": "Salir del modo imagen en imagen",
  "Picture-in-Picture": "Imagen en imagen",
  "Playing in Picture-in-Picture": "Reproduciendo en modo imagen en imagen",
  "Playing in picture-in-picture": "Reproduciendo en modo imagen en imagen",
  "No content": "Sin contenido",
  Color: "Color",
  Opacity: "Opacidad",
  "Text Background": "Fondo del texto",
  "Caption Area Background": "Fondo del área de subtítulos",
  "Skip backward {1} seconds": "Retroceder {1} segundos",
  "Skip forward {1} seconds": "Avanzar {1} segundos",
  "Skip Backward": "Retroceder",
  "Skip Forward": "Avanzar",
  Time: "Tiempo",
};

// The video.js control labels in German.
const GERMAN_VIDEO_JS_LABELS: Record<VideoJsLabel, string> = {
  "Audio Player": "Audioplayer",
  "Video Player": "Videoplayer",
  Play: "Abspielen",
  Pause: "Pause",
  Replay: "Erneut abspielen",
  "Current Time": "Aktuelle Zeit",
  Duration: "Dauer",
  "Remaining Time": "Verbleibende Zeit",
  "Stream Type": "Streamtyp",
  LIVE: "LIVE",
  "Seek to live, currently behind live":
    "Zum Live-Bild springen, aktuell zeitversetzt",
  "Seek to live, currently playing live":
    "Zum Live-Bild springen, aktuell live",
  Loaded: "Geladen",
  Progress: "Fortschritt",
  "Progress Bar": "Fortschrittsbalken",
  "progress bar timing: currentTime={1} duration={2}": "{1} von {2}",
  Fullscreen: "Vollbild",
  "Exit Fullscreen": "Vollbild beenden",
  Mute: "Stummschalten",
  Unmute: "Ton einschalten",
  "Playback Rate": "Wiedergabegeschwindigkeit",
  Subtitles: "Untertitel",
  "subtitles off": "Untertitel aus",
  Captions: "Untertitel für Hörgeschädigte",
  "captions off": "Untertitel für Hörgeschädigte aus",
  Chapters: "Kapitel",
  Descriptions: "Audiodeskription",
  "descriptions off": "Audiodeskription aus",
  "Audio Track": "Tonspur",
  "Volume Level": "Lautstärke",
  "You aborted the media playback": "Du hast die Wiedergabe abgebrochen.",
  "A network error caused the media download to fail part-way.":
    "Ein Netzwerkfehler hat den Download des Mediums unterbrochen.",
  "The media could not be loaded, either because the server or network failed or because the format is not supported.":
    "Das Medium konnte nicht geladen werden, entweder wegen eines Server- oder Netzwerkfehlers oder weil das Format nicht unterstützt wird.",
  "The media playback was aborted due to a corruption problem or because the media used features your browser did not support.":
    "Die Wiedergabe wurde abgebrochen, weil das Medium beschädigt ist oder Funktionen nutzt, die dein Browser nicht unterstützt.",
  "No compatible source was found for this media.":
    "Für dieses Medium wurde keine kompatible Quelle gefunden.",
  "The media is encrypted and we do not have the keys to decrypt it.":
    "Das Medium ist verschlüsselt, und uns fehlen die Schlüssel, um es zu entschlüsseln.",
  "Play Video": "Video abspielen",
  Close: "Schließen",
  "Close Modal Dialog": "Dialogfenster schließen",
  "Modal Window": "Dialogfenster",
  "This is a modal window": "Dies ist ein Dialogfenster",
  "This is a modal window.": "Dies ist ein Dialogfenster.",
  "This modal can be closed by pressing the Escape key or activating the close button.":
    "Du kannst dieses Fenster mit der Esc-Taste oder über die Schaltfläche „Schließen“ schließen.",
  ", opens captions settings dialog": ", öffnet die Untertiteleinstellungen",
  ", opens subtitles settings dialog": ", öffnet die Untertiteleinstellungen",
  ", opens descriptions settings dialog":
    ", öffnet die Einstellungen für die Audiodeskription",
  ", selected": ", ausgewählt",
  "captions settings": "Untertiteleinstellungen",
  "subtitles settings": "Untertiteleinstellungen",
  "descriptions settings": "Einstellungen für die Audiodeskription",
  Text: "Schrift",
  White: "Weiß",
  Black: "Schwarz",
  Red: "Rot",
  Green: "Grün",
  Blue: "Blau",
  Yellow: "Gelb",
  Magenta: "Magenta",
  Cyan: "Cyan",
  Background: "Hintergrund",
  Window: "Fenster",
  Transparent: "Transparent",
  "Semi-Transparent": "Halbtransparent",
  Opaque: "Deckend",
  "Font Size": "Schriftgröße",
  "Text Edge Style": "Textrand",
  None: "Keiner",
  Raised: "Erhaben",
  Depressed: "Vertieft",
  Uniform: "Kontur",
  "Drop shadow": "Schlagschatten",
  "Font Family": "Schriftart",
  "Proportional Sans-Serif": "Serifenlose Proportionalschrift",
  "Monospace Sans-Serif": "Serifenlose Festbreitenschrift",
  "Proportional Serif": "Proportionalschrift mit Serifen",
  "Monospace Serif": "Festbreitenschrift mit Serifen",
  Casual: "Freihand",
  Script: "Schreibschrift",
  "Small Caps": "Kapitälchen",
  Reset: "Zurücksetzen",
  "restore all settings to the default values":
    "alle Einstellungen auf die Standardwerte zurücksetzen",
  Done: "Fertig",
  "Caption Settings Dialog": "Untertiteleinstellungen",
  "Beginning of dialog window. Escape will cancel and close the window.":
    "Anfang des Dialogfensters. Mit Esc brichst du ab und schließt das Fenster.",
  "End of dialog window.": "Ende des Dialogfensters.",
  "{1} is loading.": "{1} wird geladen.",
  "Exit Picture-in-Picture": "Bild-im-Bild beenden",
  "Picture-in-Picture": "Bild-im-Bild",
  "Playing in Picture-in-Picture": "Wiedergabe im Bild-im-Bild-Modus",
  "Playing in picture-in-picture": "Wiedergabe im Bild-im-Bild-Modus",
  "No content": "Kein Inhalt",
  Color: "Farbe",
  Opacity: "Deckkraft",
  "Text Background": "Texthintergrund",
  "Caption Area Background": "Hintergrund des Untertitelbereichs",
  "Skip backward {1} seconds": "{1} Sekunden zurückspringen",
  "Skip forward {1} seconds": "{1} Sekunden vorspringen",
  "Skip Backward": "Zurückspringen",
  "Skip Forward": "Vorspringen",
  Time: "Zeit",
};

const FRENCH_RESOURCES: Record<PublicResourceCategory, ResourceCopy> = {
  doc: { label: "Document", plainName: "ce document", actionVerb: "voir" },
  image: { label: "Image", plainName: "cette image", actionVerb: "voir" },
  video: { label: "Vidéo", plainName: "cette vidéo", actionVerb: "voir" },
  audio: {
    label: "Fichier audio",
    plainName: "cet audio",
    actionVerb: "écouter",
  },
};

/** "du document", "de l’image": the French nouns after "Chargement". */
const FRENCH_OF_NOUNS: Record<PublicResourceCategory, string> = {
  doc: "du document",
  image: "de l’image",
  video: "de la vidéo",
  audio: "du fichier audio",
};

/** French elides "de" before a vowel: "d’écouter", but "de voir". */
const frenchDe = (word: string): string =>
  /^[aeiouyhàâéèêëîïôûù]/iu.test(word) ? `d’${word}` : `de ${word}`;

const SPANISH_RESOURCES: Record<PublicResourceCategory, ResourceCopy> = {
  doc: { label: "Documento", plainName: "este documento", actionVerb: "ver" },
  image: { label: "Imagen", plainName: "esta imagen", actionVerb: "ver" },
  video: { label: "Vídeo", plainName: "este vídeo", actionVerb: "ver" },
  audio: {
    label: "Archivo de audio",
    plainName: "este audio",
    actionVerb: "escuchar",
  },
};

const SPANISH_NOUNS: Record<PublicResourceCategory, string> = {
  doc: "documento",
  image: "imagen",
  video: "vídeo",
  audio: "audio",
};

const GERMAN_RESOURCES: Record<PublicResourceCategory, ResourceCopy> = {
  doc: {
    label: "Dokument",
    plainName: "dieses Dokument",
    actionVerb: "ansehen",
  },
  image: { label: "Bild", plainName: "dieses Bild", actionVerb: "ansehen" },
  video: { label: "Video", plainName: "dieses Video", actionVerb: "ansehen" },
  audio: {
    label: "Audiodatei",
    plainName: "diese Audiodatei",
    actionVerb: "anhören",
  },
};

const dictionaries: Record<PublicLanguage, PublicMessages> = {
  en: {
    metadata: {
      documentViewerTitle: "Document Viewer",
      documentViewerDescription: "Secure public document viewer",
      dataRoomViewerTitle: "Data Room Viewer",
      dataRoomViewerDescription: "Secure public data room viewer",
      secureViewerLinkTitle: "Secure Viewer Link",
      secureViewerLinkDescription: "Secure public viewer link",
    },
    header: {
      sharedViaDocKosha: "Shared via DocKosha",
      feedback: "Feedback",
      giveFeedback: "Give Feedback",
      feedbackPlaceholder: "Share your thoughts...",
      submitFeedback: "Submit Feedback",
      comments: "Comments",
      hideComments: "Hide comments",
      showComments: "Show comments",
      qAndA: "Q&A",
      frequentlyAskedQuestions: "Frequently Asked Questions",
      download: "Download",
      verifiedWorkspace: "Verified workspace",
      backToDataRoom: "Back to data room",
      poweredByDocKosha: "Powered by DocKosha",
      documentTitleFallback: "Document Viewer",
      logoAlt: "Company logo",
      feedbackSubmitFailed:
        "We couldn't submit your feedback. Please try again.",
    },
    common: {
      emailRequired: "Email is required.",
      validEmailRequired: "Enter a valid email address.",
      enterVerificationCode: "Enter the verification code",
      failedToSendCode: "Failed to send code",
      verificationFailed: "Verification failed",
      unableToVerifyNdaStatus: "Unable to verify NDA status",
      unableToOpenLink: "Unable to open link",
      incorrectPassword: "Incorrect password. Please try again.",
      passwordRequired: "Password is required.",
      linkUnavailable: "Link Unavailable",
      tryAgain: "Try again",
      tryDifferentAccount: "Try with a different account",
      sending: "Sending…",
      sendCode: "Send Code",
      resendCode: "Resend code",
      resendIn: (seconds) => `Resend in ${seconds}s`,
      changeEmail: "Change email",
      verify: "Verify",
      verifying: "Verifying…",
      checking: "Checking…",
      continue: "Continue",
      change: "Change",
      loadingDataRoom: "Loading data room…",
      didntGetCode: "Didn't get the code?",
      contactLinkOwner:
        "If you believe this is a mistake, contact the person who shared the link with you.",
      contactSenderForHelp:
        "If you believe this is a mistake, contact the sender for help.",
      close: "Close",
      cancel: "Cancel",
      emailAddressLabel: "Email address",
      verificationCodeLabel: "Verification code",
      accessPasswordLabel: "Access password",
      emailNotAllowed: "This email address isn't allowed for this link.",
      tooManyRequests:
        "Too many attempts. Please wait a few minutes and try again.",
      invalidOrExpiredCode: "This code is invalid or has expired.",
      devVerificationCode: (code) =>
        `Dev mode: your verification code is ${code}.`,
    },
    document: {
      emailVerificationRequired: "Email Verification Required",
      verifyEmailToAccess: (resourceActionVerb, resourcePlainName) =>
        `Verify your email to ${resourceActionVerb} ${resourcePlainName}.`,
      passwordProtectedLink: "Password Protected Link",
      protectedDescription: (resourceActionVerb, resourcePlainName) =>
        `Enter the password to ${resourceActionVerb} ${resourcePlainName}.`,
      unlock: "Unlock",
      enterEmailPlaceholder: "Enter your email…",
      enterCodePlaceholder: "Enter 6-digit code…",
      enterPasswordPlaceholder: "Enter password…",
      verifyEmailToCommentTitle: "Verify Email to Comment",
      verifyEmailToCommentDescription:
        "Verify your email to create a comment on this document.",
      sendCommentCode: "Send Code",
      commentEmailPlaceholder: "Enter your email…",
      commentCodePlaceholder: "Enter 6-digit code…",
      documentResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "This document link is invalid or has been revoked.";
          case "EXPIRED":
            return "This document link has expired.";
          case "REVOKED":
            return "The workspace owner has revoked this link.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "This document can only be opened from a verified workspace domain.";
          case "EMAIL_OTP_REQUIRED":
            return "This link requires email verification. Please reload and verify your email to continue.";
          case "ALC_NOT_ALLOWED":
            return "You don’t have permission to access this document.";
          case "NDA_SIGN_REQUIRED":
            return "You must sign the NDA before viewing this document.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "This workspace has reached its viewing limit for the month.";
          default:
            return "We were unable to open this document. The link may be unavailable.";
        }
      },
      sharedDocumentFallback: "Shared document",
      unableToDownload:
        "Unable to download the document right now. Please try again.",
      unableToPrint:
        "Unable to print the document right now. Please try again.",
      allowPopupsToPrint: "Please allow popups to print this document.",
      commentActionFailed: "Unable to complete comment action",
      commentSelectionFailed:
        "Couldn't start a comment from this selection. Please reselect the text and try again.",
      commentEmailLabel: "Comment verification email",
      commentCodeLabel: "Comment verification code",
    },
    dataRoom: {
      protectedTitle: "Protected Data Room",
      protectedDescription:
        "Enter the password provided by the data room owner to continue.",
      unlock: "Unlock Data Room",
      emailVerificationRequired: "Email Verification Required",
      verifyEmailDescription: "Verify your email to access this data room.",
      dataRoomResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "This data room link is invalid or has been revoked.";
          case "EXPIRED":
            return "This data room link has expired.";
          case "REVOKED":
            return "The workspace owner has revoked this link.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "This link can only be opened from the verified workspace domain.";
          case "EMAIL_OTP_REQUIRED":
            return "This link requires email verification. Please reload and verify your email to continue.";
          case "ALC_NOT_ALLOWED":
            return "You don’t have permission to access this data room.";
          case "NDA_SIGN_REQUIRED":
            return "You must sign the NDA before viewing this data room.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "This link has hit its viewing limit. Please contact the sender for access.";
          default:
            return "We were unable to open this data room. The link may be unavailable.";
        }
      },
      browseFolders: "Browse folders",
      browseSharedContent:
        "Browse the shared folders and documents in this data room.",
      viewingFolderContents: "Viewing the contents of this folder.",
      downloadEntireDataRoomZip: "Download entire data room (.zip)",
      downloadThisFolderZip: "Download this folder (.zip)",
      noFolderSelectedForDownload: "No folder selected for download.",
      unableToDownloadZip:
        "Unable to download ZIP right now. Please try again.",
      foldersTitle: "Folders",
      noDocumentsYet: "There are no documents in this data room yet.",
      emptyFolder: "This folder is empty.",
      name: "Name",
      size: "Size",
      actions: "Actions",
      empty: "Empty",
      fileCount: (count) => `${count} file${count === 1 ? "" : "s"}`,
      open: "View",
      allDocuments: "All documents",
      untitledFolder: "Untitled folder",
      untitledDocument: "Untitled document",
      resourcePlainName: "this data room",
      resourceActionVerb: "view",
      breadcrumbs: "Folder breadcrumbs",
      roomUnavailable: {
        title: "Data room unavailable",
        description:
          "This data room is no longer available. Please contact the person who shared it with you.",
      },
    },
    comments: {
      addComment: "Add comment",
      threadTitle: "Comment",
      commentPlaceholder: "Add a comment…",
      replyPlaceholder: "Reply…",
      submitComment: "Comment",
      sendReply: "Send",
      loadingThread: "Loading thread…",
      unableToLoadThread: "Unable to load thread",
      closeComments: "Close comments",
      resolve: "Resolve",
      reopen: "Reopen",
      resolved: "Resolved",
      viewThread: "View thread",
      hideThread: "Hide thread",
      deleteComment: "Delete comment",
      deleted: "(deleted)",
      resolvedDescription: "This thread is resolved.",
      openCommentThread: "Open comment thread",
      you: "You",
      viewer: "Viewer",
      privateThreads: {
        badge: "Only you and the team can see this thread",
        explanation:
          "Your comments here are private. Only you and the document’s team can see this conversation.",
        emptyState:
          "No comments yet. Start a private conversation with the document’s team.",
        verifyToView:
          "Verify your email to see or start your private conversation.",
      },
      gateErrors: {
        emailVerificationRequired:
          "Verify your email to use comments on this document.",
        ndaSignatureRequired: "Sign the NDA to use comments on this document.",
        ndaPdfPending:
          "Your signed NDA is still being prepared. Comments will be available shortly.",
      },
    },
    nda: {
      processingTitle: "Processing your NDA",
      processingMessage:
        "We’re generating the signed NDA PDF. Please keep this tab open.",
      retrying: "Retrying...",
      signAgain: "Sign again",
      introTitle: "Non-Disclosure Agreement Required",
      verifyEmailTitle: "Verify Your Email",
      verifyEmailDescription:
        "We'll send a one-time code to confirm your identity before checking NDA status.",
      sendVerificationCode: "Send verification code",
      signTitle: "Sign the NDA",
      signDescription:
        "Confirm your details and provide a signature to proceed.",
      fullNameLabel: "Full name",
      fullNamePlaceholder: "Full name",
      emailLabel: "Email",
      emailPlaceholder: "Email",
      verificationCodePlaceholder: "Verification code",
      emailVerified: "Email verified.",
      agreementBetween: (workspaceName, fullName, resourcePlainName) =>
        `This agreement is between ${workspaceName} and ${fullName} in connection with ${resourcePlainName}. By signing you agree to keep the shared materials confidential.`,
      workspaceFallback: "the workspace",
      templateUnavailable:
        "NDA template is unavailable. Please contact the sender.",
      agreementPreview: "Agreement Preview",
      reviewBeforeSigning: "Review before signing",
      drawSignature: "Draw signature",
      typeSignature: "Type signature",
      selected: "Selected",
      drawSignatureHelp:
        "Use your mouse or trackpad to capture a handwritten signature.",
      clearSignature: "Clear",
      typeSignaturePlaceholder: "Start typing above...",
      acceptAndSign: "Accept & Sign",
      signing: "Signing...",
      enterFullName: "Please enter your full name.",
      provideSignature: "Please provide your signature (draw or type).",
      failedToSign: "Failed to sign NDA",
      signingTimeNotice:
        "The date and time will be recorded in UTC when you sign.",
      coveredDocumentPlaceholder: "the shared document",
      coveredDataRoomPlaceholder: "the shared data room",
      recordedTimeLabel: "Recorded (UTC)",
      introDescription: (
        workspaceName,
        resourceActionVerb,
        resourceQuotedName,
        resourcePlainName,
      ) =>
        workspaceName
          ? `Before you ${resourceActionVerb} ${resourceQuotedName}, please verify your email and sign the NDA for ${workspaceName}.`
          : `Before you ${resourceActionVerb} ${resourcePlainName}, please verify your email and sign the NDA.`,
    },
    emails: {
      linkOtpSubject: "Your DocKosha Verification Code",
      linkOtpTitle: "Your verification code",
      linkOtpPreheader: "Use this code to verify your email address.",
      linkOtpIntro: "Use this code to verify your email address.",
      linkOtpExpiry: (minutes) => `This code expires in ${minutes} minutes.`,
      linkInviteSubjectDocument: (resourceName) =>
        `You've been granted access to ${resourceName}`,
      linkInviteSubjectDataRoom: (resourceName) =>
        `You've been invited to ${resourceName}`,
      linkInviteTitleDocument: "Access granted",
      linkInviteTitleDataRoom: "You are invited",
      linkInvitePreheader: (resourceName) =>
        `Open ${resourceName} to review the latest materials.`,
      linkInviteIntroDocument: (resourceName) =>
        `You now have access to ${resourceName}.`,
      linkInviteIntroDataRoom: (resourceName) =>
        `You have been invited to ${resourceName}.`,
      linkInviteOpenLink: "Open link",
      linkInviteExpiry: (dateLabel) => `This link expires on ${dateLabel}.`,
      ndaSignedViewerSubject: (resourceTitle) => `NDA Signed: ${resourceTitle}`,
      ndaSignedViewerTitle: "NDA signed",
      ndaSignedViewerPreheader: (workspaceName) =>
        `Your NDA for ${workspaceName} is complete.`,
      ndaSignedViewerBody: (contextLabel, resourceTitle) =>
        `You have successfully signed the NDA for the ${contextLabel} ${resourceTitle}.`,
      ndaSignedViewerAttachment: "A copy of the signed NDA is attached.",
      commentReplySubject: (documentTitle) => `New reply: ${documentTitle}`,
      commentReplyTitle: "New reply",
      commentReplyPreheader: "Someone replied to your comment.",
      commentReplyBody: (replyAuthorEmail, documentTitle) =>
        `${replyAuthorEmail} replied to your comment on ${documentTitle}.`,
      commentReplyLine: (replyBody) => `Reply: ${replyBody}`,
      commentReplyOpenDocument: "Open document",
    },
    viewer: {
      loading: "Loading",
      resources: ENGLISH_RESOURCES,
      loadingResource: (category) => `Loading ${ENGLISH_NOUNS[category]}`,
      processingResource: (category) => `Processing ${ENGLISH_NOUNS[category]}`,
      noAccess: (category) =>
        `You don’t have access to ${ENGLISH_RESOURCES[category].actionVerb} ${ENGLISH_RESOURCES[category].plainName}.`,
      securePreviewUnavailable: "Secure preview temporarily unavailable.",
      refresh: "Refresh",
      processingTakingLonger: "Processing is taking longer than expected.",
      refreshToCheckStatus: "Refresh to check the latest status.",
      restartProcessing: "Restart processing",
      previewAppearsWhenReady:
        "The preview will appear here automatically once it's ready.",
      processingFailed: "Processing failed.",
      queuedForProcessing: "This file is queued for processing.",
      retryProcessing: "Retry processing",
      startProcessing: "Start processing",
      previewNotReady:
        "Preview isn't available yet. Download the original file to view it.",
      previewBeingPrepared:
        "Preview is being prepared. Download the original file to view it now.",
      previewNotSupported: (extension) =>
        `Preview for .${extension} is not supported. Download to view.`,
      downloadFile: "Download file",
      fileSizeUnits: ["B", "KB", "MB", "GB", "TB"],
      screenshotProtectionTitle: "Screenshot protection enabled",
      screenshotProtectionNote:
        "Best-effort only. OS-level screenshots (for example, Windows PrintScreen) can’t be fully blocked in the browser.",
      collapseFolder: (folderName) => `Collapse ${folderName}`,
      expandFolder: (folderName) => `Expand ${folderName}`,
      image: {
        loading: "Loading image",
        alt: "Document image",
        loadFailed:
          "This image could not be loaded. Refresh the page or contact the sender.",
      },
      pdf: {
        pages: "Pages",
        outline: "Outline",
        files: "Files",
        openSidebar: "Open sidebar",
        hideSidebar: "Hide sidebar",
        showSidebar: "Show sidebar",
        previousPage: "Previous page",
        currentPage: "Current page",
        nextPage: "Next page",
        zoomOut: "Zoom out",
        zoomLevel: "Zoom level",
        zoomIn: "Zoom in",
        pageFit: "Page fit",
        pageWidth: "Page width",
        actualSize: "Actual size",
        rotateLeft: "Rotate left",
        rotateRight: "Rotate right",
        download: "Download",
        print: "Print",
        moreActions: "More actions",
        documentNavigation: "Document navigation",
        search: "Search",
        searchPlaceholder: "Enter to search",
        searchDocument: "Search document",
        noResults: "No results found",
        matchCase: "Match case",
        wholeWords: "Whole words",
        previousMatch: "Previous match",
        nextMatch: "Next match",
        collapseSection: "Collapse section",
        expandSection: "Expand section",
        untitledBookmark: "Untitled",
        loadingOutline: "Loading outline…",
        noBookmarks: "There is no bookmark",
        noPages: "There is no page",
        page: (page) => `Page ${page}`,
        loadingAttachments: "Loading attachments…",
        noAttachments: "There is no attachment",
        passwordRequired: "This document requires a password to open.",
        passwordIncorrect: "The password is wrong. Please try again.",
        passwordLabel: "Document password",
        submit: "Submit",
        loadingDocument: "Loading document…",
        couldNotLoad: "Document could not be loaded",
        loadError: {
          bandwidth: {
            title: "Viewing limit reached",
            description:
              "This shared document is temporarily unavailable because the sender's workspace has reached its public viewing limit. Please contact the sender for help.",
          },
          forbidden: {
            title: "Document unavailable",
            description:
              "We could not load this document with the current access session. Please refresh the page or contact the sender if this continues.",
          },
          missing: {
            title: "Document unavailable",
            description:
              "This document is no longer available from this link. Please contact the sender for help.",
          },
          generic: {
            title: "Document could not be loaded",
            description:
              "We could not retrieve this document right now. Please try again or contact the sender if this continues.",
          },
        },
        retry: "Retry",
        textAnnotation: (type) => `[${type} Annotation]`,
        showComment: "Show comment",
      },
      routeError: {
        title: "Something went wrong",
        description:
          "This page couldn't be displayed. Reloading usually fixes it — if the problem persists, ask the sender for a fresh link.",
        reload: "Reload page",
      },
      chunkRecoveryMessage:
        "This page could not finish loading. Check your connection or any content blockers, then reload.",
    },
    player: {
      loadingVideo: "Loading video…",
      unableToPlayVideo: "Unable to play video",
      videoPlayerFailed:
        "The video player failed to load. Reload the page to try again, or download the original file.",
      videoInlineUnavailable: (extension) =>
        `Inline playback for .${extension} is unavailable. Download to view.`,
      videoInlineUnsupported: (extension) =>
        `Inline playback for .${extension} is not supported in this browser.`,
      videoCodecUnsupportedDownload:
        "This video can't be played in your browser (unsupported codec). Download it to view.",
      videoCodecUnsupported:
        "This video can't be played in your browser (unsupported codec).",
      audioUnsupported: (extension) =>
        `This browser cannot play .${extension} audio. Download to listen.`,
      videoJs: ENGLISH_VIDEO_JS_LABELS,
    },
    messages: {
      previewFailed:
        "This file can't be shown here. Please contact the person who shared it.",
      previewFailedCanDownload:
        "This file can't be shown here. You can download it or contact the person who shared it.",
      downloadFile: "Download file",
      watermarkFailed:
        "This file can't be shown because its watermark couldn't be added. Please contact the person who shared it.",
      roomListFailed: "This room's files couldn't load.",
      tryAgain: "Try again",
    },
    roomZip: {
      requestTitle: "Large download",
      requestDescription:
        "This is too large to download straight away. We can prepare it as one ZIP file in the background.",
      requestButton: "Prepare ZIP",
      requesting: "Starting…",
      preparingTitle: "Preparing your ZIP",
      preparingDescription: "You can keep browsing while we prepare it.",
      progress: (done, total) =>
        `${formatCount("en-US", done)} of ${formatCount("en-US", total)} files`,
      progressLabel: "ZIP preparation progress",
      readyTitle: "Your ZIP is ready",
      readyDescription: "The download stays available for 24 hours.",
      download: "Download ZIP",
      failedTitle: "The ZIP couldn’t be prepared",
      retry: "Try again",
      prepareAgain: "Prepare a new ZIP",
      requestFailed: "We couldn’t start preparing the ZIP. Please try again.",
      statusCheckFailed:
        "We couldn’t check on your ZIP right now. We’ll keep trying.",
      tooLargeTitle: "This room is too large for one download",
      tooManyFiles: (maxFiles) =>
        `It has more than ${formatCount("en-US", maxFiles)} files, the most one ZIP can hold. Download it one folder at a time instead.`,
      tooManyBytes: (maxBytes) =>
        `It is larger than ${formatGibibytes("en-US", maxBytes)} GiB, the most one ZIP can hold. Download it one folder at a time instead.`,
      backgroundUnavailable:
        "This room is too large to download in one go right now. Download it one folder at a time instead.",
      ipWatermarkRefused: {
        title: "This room can’t be prepared as one ZIP",
        description:
          "This link’s watermark needs your IP address, which DocKosha never stores, so a large room can’t be prepared in the background. Smaller selections, such as a single folder, still download directly.",
      },
      accessLost:
        "You no longer have access to this room, so the ZIP can’t be prepared or downloaded.",
      downloadsDisabled: "Downloads are turned off for this link.",
      expired: "This ZIP has expired. Prepare a new one to download the room.",
      outOfDate:
        "This room or your access to it has changed since this ZIP was prepared. Prepare a new one to download the room.",
      failureReasons: {
        generic:
          "Something went wrong while preparing the ZIP. Please try again.",
        sourceMissing:
          "A file in this room is no longer available, so the ZIP couldn’t be completed.",
        watermarkFailed:
          "A required watermark couldn’t be added to one of the files, so no ZIP was created.",
        accessRevoked:
          "Your access to this room changed, so the ZIP was stopped.",
        limitExceeded: "This room is now larger than one ZIP can hold.",
        timedOut: "Preparing the ZIP took too long. Please try again.",
      },
    },
    cookieBanner: {
      title: "Privacy Preferences",
      gpcEnabled:
        "Global Privacy Control is enabled in your browser. Analytics and session recording are disabled automatically.",
      optInOnly: "We only load analytics after you opt in.",
      manageAnytime:
        "You can manage analytics and session recording anytime from Privacy settings.",
      close: "Close privacy banner",
      analytics: "Analytics",
      analyticsDescription:
        "Helps us understand usage and improve the product.",
      toggleAnalytics: "Toggle product analytics",
      sessionRecording: "Session Recording",
      sessionRecordingDescription:
        "Helps diagnose UX issues. Sensitive surfaces are masked and blocked from capture.",
      toggleSessionRecording: "Toggle session recording",
      customize: "Customize",
      cancel: "Cancel",
      savePreferences: "Save Preferences",
      reject: "Reject",
      accept: "Accept",
    },
  },
  fr: {
    metadata: {
      documentViewerTitle: "Visionneuse de document",
      documentViewerDescription: "Visionneuse publique sécurisée de document",
      dataRoomViewerTitle: "Visionneuse de data room",
      dataRoomViewerDescription: "Visionneuse publique sécurisée de data room",
      secureViewerLinkTitle: "Lien de visualisation sécurisé",
      secureViewerLinkDescription: "Lien public sécurisé de visualisation",
    },
    header: {
      sharedViaDocKosha: "Partagé via DocKosha",
      feedback: "Avis",
      giveFeedback: "Donner un retour",
      feedbackPlaceholder: "Partagez votre avis...",
      submitFeedback: "Envoyer le retour",
      comments: "Commentaires",
      hideComments: "Masquer les commentaires",
      showComments: "Afficher les commentaires",
      qAndA: "Q&R",
      frequentlyAskedQuestions: "Questions fréquentes",
      download: "Télécharger",
      verifiedWorkspace: "Espace vérifié",
      backToDataRoom: "Retour à la data room",
      poweredByDocKosha: "Propulsé par DocKosha",
      documentTitleFallback: "Visionneuse de document",
      logoAlt: "Logo de l’entreprise",
      feedbackSubmitFailed:
        "Impossible d’envoyer votre retour. Veuillez réessayer.",
    },
    common: {
      emailRequired: "L’adresse mail est obligatoire.",
      validEmailRequired: "Saisissez une adresse mail valide.",
      enterVerificationCode: "Saisissez le code de vérification",
      failedToSendCode: "Impossible d’envoyer le code",
      verificationFailed: "La vérification a échoué",
      unableToVerifyNdaStatus:
        "Impossible de vérifier le statut de l’accord de confidentialité",
      unableToOpenLink: "Impossible d’ouvrir le lien",
      incorrectPassword: "Mot de passe incorrect. Veuillez réessayer.",
      passwordRequired: "Le mot de passe est obligatoire.",
      linkUnavailable: "Lien indisponible",
      tryAgain: "Réessayer",
      tryDifferentAccount: "Essayer avec un autre compte",
      sending: "Envoi...",
      sendCode: "Envoyer le code",
      resendCode: "Renvoyer le code",
      resendIn: (seconds) => `Renvoyer dans ${seconds}s`,
      changeEmail: "Changer d’adresse mail",
      verify: "Vérifier",
      verifying: "Vérification...",
      checking: "Vérification en cours...",
      continue: "Continuer",
      change: "Changer",
      loadingDataRoom: "Chargement de votre data room...",
      didntGetCode: "Vous n’avez pas reçu le code ?",
      contactLinkOwner:
        "Si vous pensez qu'il s'agit d'une erreur, contactez la personne qui vous a partagé ce lien.",
      contactSenderForHelp:
        "Si vous pensez qu'il s'agit d'une erreur, contactez l'expéditeur pour obtenir de l'aide.",
      close: "Fermer",
      cancel: "Annuler",
      emailAddressLabel: "Adresse mail",
      verificationCodeLabel: "Code de vérification",
      accessPasswordLabel: "Mot de passe d’accès",
      emailNotAllowed: "Cette adresse mail n’est pas autorisée pour ce lien.",
      tooManyRequests:
        "Trop de tentatives. Veuillez patienter quelques minutes, puis réessayer.",
      invalidOrExpiredCode: "Ce code est invalide ou a expiré.",
      devVerificationCode: (code) =>
        `Mode développement : votre code de vérification est ${code}.`,
    },
    document: {
      emailVerificationRequired: "Vérification de l’adresse mail requise",
      verifyEmailToAccess: (resourceActionVerb, resourcePlainName) =>
        `Vérifiez votre adresse mail pour ${resourceActionVerb} ${resourcePlainName}.`,
      passwordProtectedLink: "Lien protégé par mot de passe",
      protectedDescription: (resourceActionVerb, resourcePlainName) =>
        `Saisissez le mot de passe pour ${resourceActionVerb} ${resourcePlainName}.`,
      unlock: "Déverrouiller",
      enterEmailPlaceholder: "Saisissez votre adresse mail…",
      enterCodePlaceholder: "Saisissez le code à 6 chiffres…",
      enterPasswordPlaceholder: "Saisissez le mot de passe…",
      verifyEmailToCommentTitle: "Vérifiez votre adresse mail pour commenter",
      verifyEmailToCommentDescription:
        "Vérifiez votre adresse mail pour ajouter un commentaire à ce document.",
      sendCommentCode: "Envoyer le code",
      commentEmailPlaceholder: "Saisissez votre adresse mail…",
      commentCodePlaceholder: "Saisissez le code à 6 chiffres…",
      documentResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Ce lien de document est invalide ou a été révoqué.";
          case "EXPIRED":
            return "Ce lien de document a expiré.";
          case "REVOKED":
            return "Le propriétaire de l’espace a révoqué ce lien.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Ce document ne peut être ouvert que depuis un domaine vérifié de l’espace.";
          case "EMAIL_OTP_REQUIRED":
            return "Ce lien nécessite une vérification par e-mail. Rechargez la page et vérifiez votre e-mail pour continuer.";
          case "ALC_NOT_ALLOWED":
            return "Vous n’avez pas l’autorisation d’accéder à ce document.";
          case "NDA_SIGN_REQUIRED":
            return "Vous devez signer l’accord de confidentialité avant de consulter ce document.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Cet espace a atteint sa limite mensuelle de consultation.";
          default:
            return "Nous n’avons pas pu ouvrir ce document. Le lien est peut-être indisponible.";
        }
      },
      sharedDocumentFallback: "Document partagé",
      unableToDownload:
        "Impossible de télécharger le document pour le moment. Veuillez réessayer.",
      unableToPrint:
        "Impossible d’imprimer le document pour le moment. Veuillez réessayer.",
      allowPopupsToPrint:
        "Veuillez autoriser les fenêtres pop-up pour imprimer ce document.",
      commentActionFailed: "Impossible d’effectuer cette action de commentaire",
      commentSelectionFailed:
        "Impossible de créer un commentaire à partir de cette sélection. Veuillez sélectionner à nouveau le texte et réessayer.",
      commentEmailLabel: "Adresse mail de vérification pour commenter",
      commentCodeLabel: "Code de vérification pour commenter",
    },
    dataRoom: {
      protectedTitle: "Data room protégée",
      protectedDescription:
        "Saisissez le mot de passe fourni par le propriétaire de la data room pour continuer.",
      unlock: "Déverrouiller la data room",
      emailVerificationRequired: "Vérification de l’adresse mail requise",
      verifyEmailDescription:
        "Vérifiez votre adresse mail pour accéder à cette data room.",
      dataRoomResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Ce lien de data room est invalide ou a été révoqué.";
          case "EXPIRED":
            return "Ce lien de data room a expiré.";
          case "REVOKED":
            return "Le propriétaire de l’espace a révoqué ce lien.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Ce lien ne peut être ouvert que depuis le domaine vérifié de l’espace.";
          case "EMAIL_OTP_REQUIRED":
            return "Ce lien nécessite une vérification par e-mail. Rechargez la page et vérifiez votre e-mail pour continuer.";
          case "ALC_NOT_ALLOWED":
            return "Vous n’avez pas l’autorisation d’accéder à cette data room.";
          case "NDA_SIGN_REQUIRED":
            return "Vous devez signer l’accord de confidentialité avant de consulter cette data room.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Ce lien a atteint sa limite de consultation. Veuillez contacter l’expéditeur pour obtenir l’accès.";
          default:
            return "Nous n’avons pas pu ouvrir cette data room. Le lien est peut-être indisponible.";
        }
      },
      browseFolders: "Parcourir les dossiers",
      browseSharedContent:
        "Parcourez les dossiers et documents partagés dans cette data room.",
      viewingFolderContents: "Affichage du contenu de ce dossier.",
      downloadEntireDataRoomZip: "Télécharger toute la data room (.zip)",
      downloadThisFolderZip: "Télécharger ce dossier (.zip)",
      noFolderSelectedForDownload:
        "Aucun dossier sélectionné pour le téléchargement.",
      unableToDownloadZip:
        "Impossible de télécharger l’archive ZIP pour le moment. Veuillez réessayer.",
      foldersTitle: "Dossiers",
      noDocumentsYet:
        "Aucun document n’est encore disponible dans cette data room.",
      emptyFolder: "Ce dossier est vide.",
      name: "Nom",
      size: "Taille",
      actions: "Actions",
      empty: "Vide",
      fileCount: (count) => `${count} fichier${count > 1 ? "s" : ""}`,
      open: "Ouvrir",
      allDocuments: "Tous les documents",
      untitledFolder: "Dossier sans titre",
      untitledDocument: "Document sans titre",
      resourcePlainName: "cette data room",
      resourceActionVerb: "voir",
      breadcrumbs: "Fil d’Ariane des dossiers",
      roomUnavailable: {
        title: "Data room indisponible",
        description:
          "Cette data room n’est plus disponible. Veuillez contacter la personne qui vous l’a partagée.",
      },
    },
    comments: {
      addComment: "Ajouter un commentaire",
      threadTitle: "Commentaire",
      commentPlaceholder: "Ajouter un commentaire…",
      replyPlaceholder: "Répondre…",
      submitComment: "Commenter",
      sendReply: "Envoyer",
      loadingThread: "Chargement du fil…",
      unableToLoadThread: "Impossible de charger le fil",
      closeComments: "Fermer les commentaires",
      resolve: "Résoudre",
      reopen: "Rouvrir",
      resolved: "Résolu",
      viewThread: "Voir le fil",
      hideThread: "Masquer le fil",
      deleteComment: "Supprimer le commentaire",
      deleted: "(supprimé)",
      resolvedDescription: "Ce fil est résolu.",
      openCommentThread: "Ouvrir le fil de commentaires",
      you: "Vous",
      viewer: "Lecteur",
      privateThreads: {
        badge: "Seuls vous et l’équipe pouvez voir ce fil",
        explanation:
          "Vos commentaires ici sont privés. Seuls vous et l’équipe du document pouvez voir cette conversation.",
        emptyState:
          "Aucun commentaire pour l’instant. Démarrez une conversation privée avec l’équipe du document.",
        verifyToView:
          "Vérifiez votre adresse e-mail pour voir ou démarrer votre conversation privée.",
      },
      gateErrors: {
        emailVerificationRequired:
          "Vérifiez votre adresse e-mail pour utiliser les commentaires de ce document.",
        ndaSignatureRequired:
          "Signez l’accord de confidentialité pour utiliser les commentaires de ce document.",
        ndaPdfPending:
          "Votre accord de confidentialité signé est en cours de préparation. Les commentaires seront bientôt disponibles.",
      },
    },
    nda: {
      processingTitle: "Traitement de votre accord de confidentialité",
      processingMessage:
        "Nous générons le PDF signé de l’accord de confidentialité. Veuillez garder cet onglet ouvert.",
      retrying: "Nouvelle tentative...",
      signAgain: "Signer à nouveau",
      introTitle: "Accord de confidentialité requis",
      verifyEmailTitle: "Vérifiez votre adresse mail",
      verifyEmailDescription:
        "Nous enverrons un code à usage unique pour confirmer votre identité avant de vérifier le statut de l’accord de confidentialité.",
      sendVerificationCode: "Envoyer le code de vérification",
      signTitle: "Signer l’accord de confidentialité",
      signDescription:
        "Confirmez vos informations et fournissez une signature pour continuer.",
      fullNameLabel: "Nom complet",
      fullNamePlaceholder: "Nom complet",
      emailLabel: "Adresse mail",
      emailPlaceholder: "Adresse mail",
      verificationCodePlaceholder: "Code de vérification",
      emailVerified: "Adresse mail vérifiée.",
      agreementBetween: (workspaceName, fullName, resourcePlainName) =>
        `Le présent accord est conclu entre ${workspaceName} et ${fullName} au sujet de ${resourcePlainName}. En le signant, vous acceptez de garder les documents partagés confidentiels.`,
      workspaceFallback: "l’espace",
      templateUnavailable:
        "Le modèle d’accord de confidentialité est indisponible. Veuillez contacter l’expéditeur.",
      agreementPreview: "Aperçu de l’accord",
      reviewBeforeSigning: "Relire avant de signer",
      drawSignature: "Dessiner la signature",
      typeSignature: "Saisir la signature",
      selected: "Sélectionné",
      drawSignatureHelp:
        "Utilisez votre souris ou votre pavé tactile pour saisir votre signature.",
      clearSignature: "Effacer",
      typeSignaturePlaceholder: "Commencez à taper ci-dessus...",
      acceptAndSign: "Accepter et signer",
      signing: "Signature...",
      enterFullName: "Veuillez saisir votre nom complet.",
      provideSignature:
        "Veuillez fournir votre signature (dessinée ou saisie).",
      failedToSign: "Échec de la signature de l’accord de confidentialité",
      signingTimeNotice:
        "La date et l'heure seront enregistrées en UTC au moment de votre signature.",
      coveredDocumentPlaceholder: "ce document partagé",
      coveredDataRoomPlaceholder: "cette data room partagée",
      recordedTimeLabel: "Enregistré (UTC)",
      introDescription: (
        workspaceName,
        resourceActionVerb,
        resourceQuotedName,
        resourcePlainName,
      ) =>
        workspaceName
          ? `Avant ${frenchDe(resourceActionVerb)} ${resourceQuotedName}, veuillez vérifier votre adresse mail et signer l’accord de confidentialité de ${workspaceName}.`
          : `Avant ${frenchDe(resourceActionVerb)} ${resourcePlainName}, veuillez vérifier votre adresse mail et signer l’accord de confidentialité.`,
    },
    emails: {
      linkOtpSubject: "Votre code de vérification DocKosha",
      linkOtpTitle: "Votre code de vérification",
      linkOtpPreheader: "Utilisez ce code pour vérifier votre adresse e-mail.",
      linkOtpIntro: "Utilisez ce code pour vérifier votre adresse e-mail.",
      linkOtpExpiry: (minutes) => `Ce code expire dans ${minutes} minutes.`,
      linkInviteSubjectDocument: (resourceName) =>
        `Vous avez reçu l’accès à ${resourceName}`,
      linkInviteSubjectDataRoom: (resourceName) =>
        `Vous êtes invité à ${resourceName}`,
      linkInviteTitleDocument: "Accès accordé",
      linkInviteTitleDataRoom: "Vous êtes invité",
      linkInvitePreheader: (resourceName) =>
        `Ouvrez ${resourceName} pour consulter les derniers documents.`,
      linkInviteIntroDocument: (resourceName) =>
        `Vous avez maintenant accès à ${resourceName}.`,
      linkInviteIntroDataRoom: (resourceName) =>
        `Vous avez été invité à ${resourceName}.`,
      linkInviteOpenLink: "Ouvrir le lien",
      linkInviteExpiry: (dateLabel) => `Ce lien expire le ${dateLabel}.`,
      ndaSignedViewerSubject: (resourceTitle) =>
        `Accord de confidentialité signé : ${resourceTitle}`,
      ndaSignedViewerTitle: "Accord de confidentialité signé",
      ndaSignedViewerPreheader: (workspaceName) =>
        `Votre accord de confidentialité pour ${workspaceName} est finalisé.`,
      ndaSignedViewerBody: (contextLabel, resourceTitle) =>
        `Vous avez signé avec succès l’accord de confidentialité pour le ${contextLabel} ${resourceTitle}.`,
      ndaSignedViewerAttachment:
        "Une copie de l’accord de confidentialité signé est jointe.",
      commentReplySubject: (documentTitle) =>
        `Nouvelle réponse : ${documentTitle}`,
      commentReplyTitle: "Nouvelle réponse",
      commentReplyPreheader: "Quelqu’un a répondu à votre commentaire.",
      commentReplyBody: (replyAuthorEmail, documentTitle) =>
        `${replyAuthorEmail} a répondu à votre commentaire sur ${documentTitle}.`,
      commentReplyLine: (replyBody) => `Réponse : ${replyBody}`,
      commentReplyOpenDocument: "Ouvrir le document",
    },
    viewer: {
      loading: "Chargement",
      resources: FRENCH_RESOURCES,
      loadingResource: (category) => `Chargement ${FRENCH_OF_NOUNS[category]}`,
      processingResource: (category) =>
        `Traitement ${FRENCH_OF_NOUNS[category]}`,
      noAccess: (category) =>
        `Vous n’avez pas accès à ${FRENCH_RESOURCES[category].plainName}.`,
      securePreviewUnavailable:
        "L’aperçu sécurisé est temporairement indisponible.",
      refresh: "Actualiser",
      processingTakingLonger: "Le traitement prend plus de temps que prévu.",
      refreshToCheckStatus:
        "Actualisez la page pour connaître l’état le plus récent.",
      restartProcessing: "Relancer le traitement",
      previewAppearsWhenReady:
        "L’aperçu s’affichera ici automatiquement dès qu’il sera prêt.",
      processingFailed: "Le traitement a échoué.",
      queuedForProcessing: "Ce fichier est en attente de traitement.",
      retryProcessing: "Réessayer le traitement",
      startProcessing: "Lancer le traitement",
      previewNotReady:
        "L’aperçu n’est pas encore disponible. Téléchargez le fichier d’origine pour le consulter.",
      previewBeingPrepared:
        "L’aperçu est en cours de préparation. Téléchargez le fichier d’origine pour le consulter dès maintenant.",
      previewNotSupported: (extension) =>
        `L’aperçu des fichiers .${extension} n’est pas pris en charge. Téléchargez le fichier pour le consulter.`,
      downloadFile: "Télécharger le fichier",
      fileSizeUnits: ["o", "Ko", "Mo", "Go", "To"],
      screenshotProtectionTitle:
        "Protection contre les captures d’écran activée",
      screenshotProtectionNote:
        "Protection limitée : les captures d’écran faites par le système (par exemple avec la touche Impr. écran de Windows) ne peuvent pas être totalement bloquées dans le navigateur.",
      collapseFolder: (folderName) => `Replier ${folderName}`,
      expandFolder: (folderName) => `Déplier ${folderName}`,
      image: {
        loading: "Chargement de l’image",
        alt: "Image du document",
        loadFailed:
          "Impossible de charger cette image. Actualisez la page ou contactez l’expéditeur.",
      },
      pdf: {
        pages: "Pages",
        outline: "Plan",
        files: "Fichiers",
        openSidebar: "Ouvrir le panneau latéral",
        hideSidebar: "Masquer le panneau latéral",
        showSidebar: "Afficher le panneau latéral",
        previousPage: "Page précédente",
        currentPage: "Page actuelle",
        nextPage: "Page suivante",
        zoomOut: "Zoom arrière",
        zoomLevel: "Niveau de zoom",
        zoomIn: "Zoom avant",
        pageFit: "Page entière",
        pageWidth: "Pleine largeur",
        actualSize: "Taille réelle",
        rotateLeft: "Pivoter à gauche",
        rotateRight: "Pivoter à droite",
        download: "Télécharger",
        print: "Imprimer",
        moreActions: "Plus d’actions",
        documentNavigation: "Navigation dans le document",
        search: "Rechercher",
        searchPlaceholder: "Entrée pour rechercher",
        searchDocument: "Rechercher dans le document",
        noResults: "Aucun résultat",
        matchCase: "Respecter la casse",
        wholeWords: "Mots entiers",
        previousMatch: "Résultat précédent",
        nextMatch: "Résultat suivant",
        collapseSection: "Replier la section",
        expandSection: "Déplier la section",
        untitledBookmark: "Sans titre",
        loadingOutline: "Chargement du plan…",
        noBookmarks: "Aucun signet",
        noPages: "Aucune page",
        page: (page) => `Page ${page}`,
        loadingAttachments: "Chargement des pièces jointes…",
        noAttachments: "Aucune pièce jointe",
        passwordRequired:
          "Un mot de passe est nécessaire pour ouvrir ce document.",
        passwordIncorrect: "Mot de passe incorrect. Veuillez réessayer.",
        passwordLabel: "Mot de passe du document",
        submit: "Valider",
        loadingDocument: "Chargement du document…",
        couldNotLoad: "Impossible de charger le document",
        loadError: {
          bandwidth: {
            title: "Limite de consultation atteinte",
            description:
              "Ce document partagé est temporairement indisponible, car l’espace de l’expéditeur a atteint sa limite de consultation publique. Veuillez contacter l’expéditeur pour obtenir de l’aide.",
          },
          forbidden: {
            title: "Document indisponible",
            description:
              "Nous n’avons pas pu charger ce document avec la session d’accès actuelle. Actualisez la page ou contactez l’expéditeur si le problème persiste.",
          },
          missing: {
            title: "Document indisponible",
            description:
              "Ce document n’est plus disponible depuis ce lien. Veuillez contacter l’expéditeur pour obtenir de l’aide.",
          },
          generic: {
            title: "Impossible de charger le document",
            description:
              "Nous n’avons pas pu récupérer ce document pour le moment. Veuillez réessayer ou contacter l’expéditeur si le problème persiste.",
          },
        },
        retry: "Réessayer",
        textAnnotation: (type) => `[Annotation ${type}]`,
        showComment: "Afficher le commentaire",
      },
      routeError: {
        title: "Une erreur s’est produite",
        description:
          "Cette page n’a pas pu s’afficher. Un rechargement suffit généralement ; si le problème persiste, demandez un nouveau lien à l’expéditeur.",
        reload: "Recharger la page",
      },
      chunkRecoveryMessage:
        "Cette page n’a pas pu finir de se charger. Vérifiez votre connexion ou vos bloqueurs de contenu, puis rechargez la page.",
    },
    player: {
      loadingVideo: "Chargement de la vidéo…",
      unableToPlayVideo: "Impossible de lire la vidéo",
      videoPlayerFailed:
        "Le lecteur vidéo n’a pas pu se charger. Rechargez la page pour réessayer ou téléchargez le fichier d’origine.",
      videoInlineUnavailable: (extension) =>
        `La lecture intégrée des fichiers .${extension} n’est pas disponible. Téléchargez le fichier pour le regarder.`,
      videoInlineUnsupported: (extension) =>
        `La lecture intégrée des fichiers .${extension} n’est pas prise en charge par ce navigateur.`,
      videoCodecUnsupportedDownload:
        "Cette vidéo ne peut pas être lue dans votre navigateur (codec non pris en charge). Téléchargez-la pour la regarder.",
      videoCodecUnsupported:
        "Cette vidéo ne peut pas être lue dans votre navigateur (codec non pris en charge).",
      audioUnsupported: (extension) =>
        `Ce navigateur ne peut pas lire les fichiers audio .${extension}. Téléchargez le fichier pour l’écouter.`,
      videoJs: FRENCH_VIDEO_JS_LABELS,
    },
    messages: {
      previewFailed:
        "Ce fichier ne peut pas être affiché ici. Veuillez contacter la personne qui l’a partagé.",
      previewFailedCanDownload:
        "Ce fichier ne peut pas être affiché ici. Vous pouvez le télécharger ou contacter la personne qui l’a partagé.",
      downloadFile: "Télécharger le fichier",
      watermarkFailed:
        "Ce fichier ne peut pas être affiché, car son filigrane n’a pas pu être ajouté. Veuillez contacter la personne qui l’a partagé.",
      roomListFailed:
        "Les fichiers de cette data room n’ont pas pu être chargés.",
      tryAgain: "Réessayer",
    },
    roomZip: {
      requestTitle: "Téléchargement volumineux",
      requestDescription:
        "Ce contenu est trop volumineux pour être téléchargé immédiatement. Nous pouvons le préparer en arrière-plan dans un seul fichier ZIP.",
      requestButton: "Préparer le ZIP",
      requesting: "Démarrage…",
      preparingTitle: "Préparation de votre ZIP",
      preparingDescription:
        "Vous pouvez continuer à naviguer pendant la préparation.",
      progress: (done, total) =>
        `${formatCount("fr-FR", done)} fichiers sur ${formatCount("fr-FR", total)}`,
      progressLabel: "Progression de la préparation du ZIP",
      readyTitle: "Votre ZIP est prêt",
      readyDescription: "Le téléchargement reste disponible pendant 24 heures.",
      download: "Télécharger le ZIP",
      failedTitle: "Le ZIP n’a pas pu être préparé",
      retry: "Réessayer",
      prepareAgain: "Préparer un nouveau ZIP",
      requestFailed:
        "Impossible de lancer la préparation du ZIP. Veuillez réessayer.",
      statusCheckFailed:
        "Impossible de vérifier l’état de votre ZIP pour le moment. Nous continuons d’essayer.",
      tooLargeTitle:
        "Cette data room est trop volumineuse pour un seul téléchargement",
      tooManyFiles: (maxFiles) =>
        `Elle contient plus de ${formatCount("fr-FR", maxFiles)} fichiers, le maximum pour un seul ZIP. Téléchargez-la plutôt dossier par dossier.`,
      tooManyBytes: (maxBytes) =>
        `Elle dépasse ${formatGibibytes("fr-FR", maxBytes)} Gio, le maximum pour un seul ZIP. Téléchargez-la plutôt dossier par dossier.`,
      backgroundUnavailable:
        "Cette data room est trop volumineuse pour être téléchargée en une fois pour le moment. Téléchargez-la plutôt dossier par dossier.",
      ipWatermarkRefused: {
        title: "Cette data room ne peut pas être préparée en un seul ZIP",
        description:
          "Le filigrane de ce lien nécessite votre adresse IP, que DocKosha n’enregistre jamais. Une data room volumineuse ne peut donc pas être préparée en arrière-plan. Les sélections plus petites, comme un seul dossier, se téléchargent toujours directement.",
      },
      accessLost:
        "Vous n’avez plus accès à cette data room : le ZIP ne peut être ni préparé ni téléchargé.",
      downloadsDisabled: "Les téléchargements sont désactivés pour ce lien.",
      expired:
        "Ce ZIP a expiré. Préparez-en un nouveau pour télécharger la data room.",
      outOfDate:
        "Cette data room ou votre accès a changé depuis la préparation de ce ZIP. Préparez-en un nouveau pour télécharger la data room.",
      failureReasons: {
        generic:
          "Un problème est survenu pendant la préparation du ZIP. Veuillez réessayer.",
        sourceMissing:
          "Un fichier de cette data room n’est plus disponible : le ZIP n’a pas pu être terminé.",
        watermarkFailed:
          "Un filigrane obligatoire n’a pas pu être ajouté à l’un des fichiers : aucun ZIP n’a été créé.",
        accessRevoked:
          "Votre accès à cette data room a changé : la préparation du ZIP a été arrêtée.",
        limitExceeded:
          "Cette data room dépasse désormais la taille maximale d’un seul ZIP.",
        timedOut:
          "La préparation du ZIP a pris trop de temps. Veuillez réessayer.",
      },
    },
    cookieBanner: {
      title: "Préférences de confidentialité",
      gpcEnabled:
        "Global Privacy Control est activé dans votre navigateur. La mesure d’audience et l’enregistrement de session sont désactivés automatiquement.",
      optInOnly:
        "Nous ne chargeons la mesure d’audience qu’après votre accord.",
      manageAnytime:
        "Vous pouvez gérer la mesure d’audience et l’enregistrement de session à tout moment dans les paramètres de confidentialité.",
      close: "Fermer la bannière de confidentialité",
      analytics: "Mesure d’audience",
      analyticsDescription:
        "Nous aide à comprendre l’utilisation du produit et à l’améliorer.",
      toggleAnalytics: "Activer ou désactiver la mesure d’audience",
      sessionRecording: "Enregistrement de session",
      sessionRecordingDescription:
        "Aide à diagnostiquer les problèmes d’ergonomie. Les zones sensibles sont masquées et exclues de l’enregistrement.",
      toggleSessionRecording:
        "Activer ou désactiver l’enregistrement de session",
      customize: "Personnaliser",
      cancel: "Annuler",
      savePreferences: "Enregistrer les préférences",
      reject: "Refuser",
      accept: "Accepter",
    },
  },
  es: {
    metadata: {
      documentViewerTitle: "Visor de documentos",
      documentViewerDescription: "Visor público seguro de documentos",
      dataRoomViewerTitle: "Visor de data room",
      dataRoomViewerDescription: "Visor público seguro de data room",
      secureViewerLinkTitle: "Enlace de visor seguro",
      secureViewerLinkDescription: "Enlace público seguro del visor",
    },
    header: {
      sharedViaDocKosha: "Compartido vía DocKosha",
      feedback: "Comentarios",
      giveFeedback: "Enviar comentarios",
      feedbackPlaceholder: "Comparte tu opinión...",
      submitFeedback: "Enviar comentario",
      comments: "Comentarios",
      hideComments: "Ocultar comentarios",
      showComments: "Mostrar comentarios",
      qAndA: "Preguntas y respuestas",
      frequentlyAskedQuestions: "Preguntas frecuentes",
      download: "Descargar",
      verifiedWorkspace: "Workspace verificado",
      backToDataRoom: "Volver al data room",
      poweredByDocKosha: "Con tecnología de DocKosha",
      documentTitleFallback: "Visor de documentos",
      logoAlt: "Logotipo de la empresa",
      feedbackSubmitFailed:
        "No se pudieron enviar tus comentarios. Inténtalo de nuevo.",
    },
    common: {
      emailRequired: "El correo electrónico es obligatorio.",
      validEmailRequired: "Introduce un correo electrónico válido.",
      enterVerificationCode: "Introduce el código de verificación",
      failedToSendCode: "No se pudo enviar el código",
      verificationFailed: "La verificación ha fallado",
      unableToVerifyNdaStatus: "No se pudo verificar el estado del NDA",
      unableToOpenLink: "No se pudo abrir el enlace",
      incorrectPassword: "Contraseña incorrecta. Inténtalo de nuevo.",
      passwordRequired: "La contraseña es obligatoria.",
      linkUnavailable: "Enlace no disponible",
      tryAgain: "Intentar de nuevo",
      tryDifferentAccount: "Probar con otra cuenta",
      sending: "Enviando...",
      sendCode: "Enviar código",
      resendCode: "Reenviar código",
      resendIn: (seconds) => `Reenviar en ${seconds}s`,
      changeEmail: "Cambiar correo",
      verify: "Verificar",
      verifying: "Verificando...",
      checking: "Comprobando...",
      continue: "Continuar",
      change: "Cambiar",
      loadingDataRoom: "Cargando data room...",
      didntGetCode: "¿No recibiste el código?",
      contactLinkOwner:
        "Si crees que esto es un error, contacta con la persona que te compartió el enlace.",
      contactSenderForHelp:
        "Si crees que esto es un error, contacta con el remitente para obtener ayuda.",
      close: "Cerrar",
      cancel: "Cancelar",
      emailAddressLabel: "Correo electrónico",
      verificationCodeLabel: "Código de verificación",
      accessPasswordLabel: "Contraseña de acceso",
      emailNotAllowed: "Este correo no tiene acceso a este enlace.",
      tooManyRequests:
        "Demasiados intentos. Espera unos minutos e inténtalo de nuevo.",
      invalidOrExpiredCode: "Este código no es válido o ha caducado.",
      devVerificationCode: (code) =>
        `Modo de desarrollo: tu código de verificación es ${code}.`,
    },
    document: {
      emailVerificationRequired: "Verificación de correo requerida",
      verifyEmailToAccess: (resourceActionVerb, resourcePlainName) =>
        `Verifica tu correo para ${resourceActionVerb} ${resourcePlainName}.`,
      passwordProtectedLink: "Enlace protegido por contraseña",
      protectedDescription: (resourceActionVerb, resourcePlainName) =>
        `Introduce la contraseña para ${resourceActionVerb} ${resourcePlainName}.`,
      unlock: "Desbloquear",
      enterEmailPlaceholder: "Introduce tu correo...",
      enterCodePlaceholder: "Introduce el código de 6 dígitos...",
      enterPasswordPlaceholder: "Introduce la contraseña...",
      verifyEmailToCommentTitle: "Verifica tu correo para comentar",
      verifyEmailToCommentDescription:
        "Verifica tu correo para crear un comentario en este documento.",
      sendCommentCode: "Enviar código",
      commentEmailPlaceholder: "Introduce tu correo...",
      commentCodePlaceholder: "Introduce el código de 6 dígitos...",
      documentResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Este enlace del documento no es válido o fue revocado.";
          case "EXPIRED":
            return "Este enlace del documento ha caducado.";
          case "REVOKED":
            return "El propietario del workspace ha revocado este enlace.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Este documento solo puede abrirse desde un dominio verificado del workspace.";
          case "EMAIL_OTP_REQUIRED":
            return "Este enlace requiere verificación por correo. Recarga la página y verifica tu correo para continuar.";
          case "ALC_NOT_ALLOWED":
            return "No tienes permiso para acceder a este documento.";
          case "NDA_SIGN_REQUIRED":
            return "Debes firmar el NDA antes de ver este documento.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Este workspace ha alcanzado su límite mensual de visualización.";
          default:
            return "No hemos podido abrir este documento. El enlace puede no estar disponible.";
        }
      },
      sharedDocumentFallback: "Documento compartido",
      unableToDownload:
        "No se puede descargar el documento ahora mismo. Inténtalo de nuevo.",
      unableToPrint:
        "No se puede imprimir el documento ahora mismo. Inténtalo de nuevo.",
      allowPopupsToPrint:
        "Permite las ventanas emergentes para imprimir este documento.",
      commentActionFailed: "No se pudo completar la acción del comentario",
      commentSelectionFailed:
        "No se pudo iniciar un comentario desde esta selección. Vuelve a seleccionar el texto e inténtalo de nuevo.",
      commentEmailLabel: "Correo de verificación para comentar",
      commentCodeLabel: "Código de verificación para comentar",
    },
    dataRoom: {
      protectedTitle: "Data room protegido",
      protectedDescription:
        "Introduce la contraseña proporcionada por el propietario del data room para continuar.",
      unlock: "Desbloquear data room",
      emailVerificationRequired: "Verificación de correo requerida",
      verifyEmailDescription:
        "Verifica tu correo para acceder a este data room.",
      dataRoomResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Este enlace del data room no es válido o fue revocado.";
          case "EXPIRED":
            return "Este enlace del data room ha caducado.";
          case "REVOKED":
            return "El propietario del workspace ha revocado este enlace.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Este enlace solo puede abrirse desde el dominio verificado del workspace.";
          case "EMAIL_OTP_REQUIRED":
            return "Este enlace requiere verificación por correo. Recarga la página y verifica tu correo para continuar.";
          case "ALC_NOT_ALLOWED":
            return "No tienes permiso para acceder a este data room.";
          case "NDA_SIGN_REQUIRED":
            return "Debes firmar el NDA antes de ver este data room.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Este enlace ha alcanzado su límite de visualización. Ponte en contacto con el remitente para obtener acceso.";
          default:
            return "No hemos podido abrir este data room. El enlace puede no estar disponible.";
        }
      },
      browseFolders: "Explorar carpetas",
      browseSharedContent:
        "Explora las carpetas y documentos compartidos en este data room.",
      viewingFolderContents: "Viendo el contenido de esta carpeta.",
      downloadEntireDataRoomZip: "Descargar todo el data room (.zip)",
      downloadThisFolderZip: "Descargar esta carpeta (.zip)",
      noFolderSelectedForDownload:
        "No hay ninguna carpeta seleccionada para descargar.",
      unableToDownloadZip:
        "No se puede descargar el ZIP ahora mismo. Inténtalo de nuevo.",
      foldersTitle: "Carpetas",
      noDocumentsYet: "Todavía no hay documentos en este data room.",
      emptyFolder: "Esta carpeta está vacía.",
      name: "Nombre",
      size: "Tamaño",
      actions: "Acciones",
      empty: "Vacío",
      fileCount: (count) => `${count} archivo${count === 1 ? "" : "s"}`,
      open: "Abrir",
      allDocuments: "Todos los documentos",
      untitledFolder: "Carpeta sin título",
      untitledDocument: "Documento sin título",
      resourcePlainName: "este data room",
      resourceActionVerb: "ver",
      breadcrumbs: "Ruta de carpetas",
      roomUnavailable: {
        title: "Data room no disponible",
        description:
          "Este data room ya no está disponible. Ponte en contacto con la persona que lo compartió contigo.",
      },
    },
    comments: {
      addComment: "Agregar comentario",
      threadTitle: "Comentario",
      commentPlaceholder: "Agregar un comentario...",
      replyPlaceholder: "Responder...",
      submitComment: "Comentar",
      sendReply: "Enviar",
      loadingThread: "Cargando hilo...",
      unableToLoadThread: "No se pudo cargar el hilo",
      closeComments: "Cerrar comentarios",
      resolve: "Resolver",
      reopen: "Reabrir",
      resolved: "Resuelto",
      viewThread: "Ver hilo",
      hideThread: "Ocultar hilo",
      deleteComment: "Eliminar comentario",
      deleted: "(eliminado)",
      resolvedDescription: "Este hilo está resuelto.",
      openCommentThread: "Abrir hilo de comentarios",
      you: "Tú",
      viewer: "Lector",
      privateThreads: {
        badge: "Visible solo para ti y el equipo",
        explanation:
          "Tus comentarios aquí son privados. Esta conversación solo es visible para ti y el equipo del documento.",
        emptyState:
          "Aún no hay comentarios. Inicia una conversación privada con el equipo del documento.",
        verifyToView:
          "Verifica tu correo para ver o iniciar tu conversación privada.",
      },
      gateErrors: {
        emailVerificationRequired:
          "Verifica tu correo para usar los comentarios de este documento.",
        ndaSignatureRequired:
          "Firma el NDA para usar los comentarios de este documento.",
        ndaPdfPending:
          "Tu NDA firmado todavía se está preparando. Los comentarios estarán disponibles en breve.",
      },
    },
    nda: {
      processingTitle: "Procesando tu NDA",
      processingMessage:
        "Estamos generando el PDF firmado del NDA. Mantén esta pestaña abierta.",
      retrying: "Reintentando...",
      signAgain: "Firmar de nuevo",
      introTitle: "Se requiere acuerdo de confidencialidad",
      verifyEmailTitle: "Verifica tu correo",
      verifyEmailDescription:
        "Enviaremos un código de un solo uso para confirmar tu identidad antes de comprobar el estado del NDA.",
      sendVerificationCode: "Enviar código de verificación",
      signTitle: "Firmar el NDA",
      signDescription:
        "Confirma tus datos y proporciona una firma para continuar.",
      fullNameLabel: "Nombre completo",
      fullNamePlaceholder: "Nombre completo",
      emailLabel: "Correo",
      emailPlaceholder: "Correo",
      verificationCodePlaceholder: "Código de verificación",
      emailVerified: "Correo verificado.",
      agreementBetween: (workspaceName, fullName, resourcePlainName) =>
        `Este acuerdo es entre ${workspaceName} y ${fullName} en relación con ${resourcePlainName}. Al firmar aceptas mantener confidenciales los materiales compartidos.`,
      workspaceFallback: "el workspace",
      templateUnavailable:
        "La plantilla de NDA no está disponible. Ponte en contacto con el remitente.",
      agreementPreview: "Vista previa del acuerdo",
      reviewBeforeSigning: "Revisar antes de firmar",
      drawSignature: "Dibujar firma",
      typeSignature: "Escribir firma",
      selected: "Seleccionado",
      drawSignatureHelp:
        "Usa el ratón o el trackpad para capturar una firma manuscrita.",
      clearSignature: "Borrar",
      typeSignaturePlaceholder: "Empieza a escribir arriba...",
      acceptAndSign: "Aceptar y firmar",
      signing: "Firmando...",
      enterFullName: "Introduce tu nombre completo.",
      provideSignature: "Proporciona tu firma (dibujada o escrita).",
      failedToSign: "No se pudo firmar el NDA",
      signingTimeNotice:
        "La fecha y la hora se registrarán en UTC cuando firme.",
      coveredDocumentPlaceholder: "el documento compartido",
      coveredDataRoomPlaceholder: "el data room compartido",
      recordedTimeLabel: "Registrado (UTC)",
      introDescription: (
        workspaceName,
        resourceActionVerb,
        resourceQuotedName,
        resourcePlainName,
      ) =>
        workspaceName
          ? `Antes de ${resourceActionVerb} ${resourceQuotedName}, verifica tu correo y firma el NDA de ${workspaceName}.`
          : `Antes de ${resourceActionVerb} ${resourcePlainName}, verifica tu correo y firma el NDA.`,
    },
    emails: {
      linkOtpSubject: "Tu código de verificación de DocKosha",
      linkOtpTitle: "Tu código de verificación",
      linkOtpPreheader:
        "Usa este código para verificar tu dirección de correo.",
      linkOtpIntro: "Usa este código para verificar tu dirección de correo.",
      linkOtpExpiry: (minutes) => `Este código caduca en ${minutes} minutos.`,
      linkInviteSubjectDocument: (resourceName) =>
        `Se te ha concedido acceso a ${resourceName}`,
      linkInviteSubjectDataRoom: (resourceName) =>
        `Has sido invitado a ${resourceName}`,
      linkInviteTitleDocument: "Acceso concedido",
      linkInviteTitleDataRoom: "Has sido invitado",
      linkInvitePreheader: (resourceName) =>
        `Abre ${resourceName} para revisar los últimos materiales.`,
      linkInviteIntroDocument: (resourceName) =>
        `Ahora tienes acceso a ${resourceName}.`,
      linkInviteIntroDataRoom: (resourceName) =>
        `Has sido invitado a ${resourceName}.`,
      linkInviteOpenLink: "Abrir enlace",
      linkInviteExpiry: (dateLabel) => `Este enlace caduca el ${dateLabel}.`,
      ndaSignedViewerSubject: (resourceTitle) =>
        `NDA firmado: ${resourceTitle}`,
      ndaSignedViewerTitle: "NDA firmado",
      ndaSignedViewerPreheader: (workspaceName) =>
        `Tu NDA para ${workspaceName} está completo.`,
      ndaSignedViewerBody: (contextLabel, resourceTitle) =>
        `Has firmado correctamente el NDA para ${contextLabel} ${resourceTitle}.`,
      ndaSignedViewerAttachment: "Se adjunta una copia del NDA firmado.",
      commentReplySubject: (documentTitle) =>
        `Nueva respuesta: ${documentTitle}`,
      commentReplyTitle: "Nueva respuesta",
      commentReplyPreheader: "Alguien respondió a tu comentario.",
      commentReplyBody: (replyAuthorEmail, documentTitle) =>
        `${replyAuthorEmail} respondió a tu comentario en ${documentTitle}.`,
      commentReplyLine: (replyBody) => `Respuesta: ${replyBody}`,
      commentReplyOpenDocument: "Abrir documento",
    },
    viewer: {
      loading: "Cargando",
      resources: SPANISH_RESOURCES,
      loadingResource: (category) => `Cargando ${SPANISH_NOUNS[category]}`,
      processingResource: (category) => `Procesando ${SPANISH_NOUNS[category]}`,
      noAccess: (category) =>
        `No tienes acceso a ${SPANISH_RESOURCES[category].plainName}.`,
      securePreviewUnavailable:
        "La vista previa segura no está disponible temporalmente.",
      refresh: "Actualizar",
      processingTakingLonger:
        "El procesamiento está tardando más de lo esperado.",
      refreshToCheckStatus:
        "Actualiza la página para comprobar el estado más reciente.",
      restartProcessing: "Reiniciar el procesamiento",
      previewAppearsWhenReady:
        "La vista previa aparecerá aquí automáticamente cuando esté lista.",
      processingFailed: "El procesamiento ha fallado.",
      queuedForProcessing: "Este archivo está en cola para procesarse.",
      retryProcessing: "Reintentar el procesamiento",
      startProcessing: "Iniciar el procesamiento",
      previewNotReady:
        "La vista previa aún no está disponible. Descarga el archivo original para verlo.",
      previewBeingPrepared:
        "Se está preparando la vista previa. Descarga el archivo original para verlo ahora.",
      previewNotSupported: (extension) =>
        `La vista previa de archivos .${extension} no es compatible. Descarga el archivo para verlo.`,
      downloadFile: "Descargar archivo",
      fileSizeUnits: ["B", "KB", "MB", "GB", "TB"],
      screenshotProtectionTitle:
        "Protección contra capturas de pantalla activada",
      screenshotProtectionNote:
        "Protección limitada: las capturas de pantalla del sistema operativo (por ejemplo, con la tecla Impr Pant de Windows) no se pueden bloquear por completo en el navegador.",
      collapseFolder: (folderName) => `Contraer ${folderName}`,
      expandFolder: (folderName) => `Expandir ${folderName}`,
      image: {
        loading: "Cargando imagen",
        alt: "Imagen del documento",
        loadFailed:
          "No se pudo cargar esta imagen. Actualiza la página o ponte en contacto con el remitente.",
      },
      pdf: {
        pages: "Páginas",
        outline: "Índice",
        files: "Archivos",
        openSidebar: "Abrir panel lateral",
        hideSidebar: "Ocultar panel lateral",
        showSidebar: "Mostrar panel lateral",
        previousPage: "Página anterior",
        currentPage: "Página actual",
        nextPage: "Página siguiente",
        zoomOut: "Alejar",
        zoomLevel: "Nivel de zoom",
        zoomIn: "Acercar",
        pageFit: "Ajustar a la página",
        pageWidth: "Ajustar al ancho",
        actualSize: "Tamaño real",
        rotateLeft: "Girar a la izquierda",
        rotateRight: "Girar a la derecha",
        download: "Descargar",
        print: "Imprimir",
        moreActions: "Más acciones",
        documentNavigation: "Navegación del documento",
        search: "Buscar",
        searchPlaceholder: "Intro para buscar",
        searchDocument: "Buscar en el documento",
        noResults: "No se encontraron resultados",
        matchCase: "Distinguir mayúsculas y minúsculas",
        wholeWords: "Palabras completas",
        previousMatch: "Coincidencia anterior",
        nextMatch: "Coincidencia siguiente",
        collapseSection: "Contraer sección",
        expandSection: "Expandir sección",
        untitledBookmark: "Sin título",
        loadingOutline: "Cargando índice…",
        noBookmarks: "No hay marcadores",
        noPages: "No hay páginas",
        page: (page) => `Página ${page}`,
        loadingAttachments: "Cargando archivos adjuntos…",
        noAttachments: "No hay archivos adjuntos",
        passwordRequired:
          "Este documento necesita una contraseña para abrirse.",
        passwordIncorrect: "La contraseña no es correcta. Inténtalo de nuevo.",
        passwordLabel: "Contraseña del documento",
        submit: "Enviar",
        loadingDocument: "Cargando documento…",
        couldNotLoad: "No se pudo cargar el documento",
        loadError: {
          bandwidth: {
            title: "Límite de visualización alcanzado",
            description:
              "Este documento compartido no está disponible temporalmente porque el workspace del remitente ha alcanzado su límite de visualización pública. Ponte en contacto con el remitente para obtener ayuda.",
          },
          forbidden: {
            title: "Documento no disponible",
            description:
              "No hemos podido cargar este documento con la sesión de acceso actual. Actualiza la página o ponte en contacto con el remitente si el problema continúa.",
          },
          missing: {
            title: "Documento no disponible",
            description:
              "Este documento ya no está disponible desde este enlace. Ponte en contacto con el remitente para obtener ayuda.",
          },
          generic: {
            title: "No se pudo cargar el documento",
            description:
              "No hemos podido obtener este documento ahora mismo. Inténtalo de nuevo o ponte en contacto con el remitente si el problema continúa.",
          },
        },
        retry: "Reintentar",
        textAnnotation: (type) => `[Anotación ${type}]`,
        showComment: "Mostrar comentario",
      },
      routeError: {
        title: "Algo ha salido mal",
        description:
          "No se ha podido mostrar esta página. Recargarla suele solucionarlo; si el problema continúa, pide un enlace nuevo al remitente.",
        reload: "Recargar página",
      },
      chunkRecoveryMessage:
        "Esta página no ha terminado de cargarse. Comprueba tu conexión o los bloqueadores de contenido y vuelve a cargarla.",
    },
    player: {
      loadingVideo: "Cargando vídeo…",
      unableToPlayVideo: "No se puede reproducir el vídeo",
      videoPlayerFailed:
        "No se pudo cargar el reproductor de vídeo. Recarga la página para intentarlo de nuevo o descarga el archivo original.",
      videoInlineUnavailable: (extension) =>
        `La reproducción integrada de archivos .${extension} no está disponible. Descarga el archivo para verlo.`,
      videoInlineUnsupported: (extension) =>
        `Este navegador no admite la reproducción integrada de archivos .${extension}.`,
      videoCodecUnsupportedDownload:
        "Este vídeo no se puede reproducir en tu navegador (códec no compatible). Descárgalo para verlo.",
      videoCodecUnsupported:
        "Este vídeo no se puede reproducir en tu navegador (códec no compatible).",
      audioUnsupported: (extension) =>
        `Este navegador no puede reproducir audio .${extension}. Descarga el archivo para escucharlo.`,
      videoJs: SPANISH_VIDEO_JS_LABELS,
    },
    messages: {
      previewFailed:
        "Este archivo no se puede mostrar aquí. Ponte en contacto con la persona que lo compartió.",
      previewFailedCanDownload:
        "Este archivo no se puede mostrar aquí. Puedes descargarlo o ponerte en contacto con la persona que lo compartió.",
      downloadFile: "Descargar archivo",
      watermarkFailed:
        "Este archivo no se puede mostrar porque no se pudo añadir su marca de agua. Ponte en contacto con la persona que lo compartió.",
      roomListFailed: "No se pudieron cargar los archivos de este data room.",
      tryAgain: "Intentar de nuevo",
    },
    roomZip: {
      requestTitle: "Descarga grande",
      requestDescription:
        "Es demasiado grande para descargarlo al instante. Podemos prepararlo en segundo plano como un solo archivo ZIP.",
      requestButton: "Preparar ZIP",
      requesting: "Iniciando…",
      preparingTitle: "Preparando tu ZIP",
      preparingDescription: "Puedes seguir navegando mientras lo preparamos.",
      progress: (done, total) =>
        `${formatCount("es-ES", done)} de ${formatCount("es-ES", total)} archivos`,
      progressLabel: "Progreso de la preparación del ZIP",
      readyTitle: "Tu ZIP está listo",
      readyDescription: "La descarga estará disponible durante 24 horas.",
      download: "Descargar ZIP",
      failedTitle: "No se pudo preparar el ZIP",
      retry: "Intentar de nuevo",
      prepareAgain: "Preparar un nuevo ZIP",
      requestFailed:
        "No se pudo empezar a preparar el ZIP. Inténtalo de nuevo.",
      statusCheckFailed:
        "Ahora mismo no podemos comprobar el estado de tu ZIP. Seguiremos intentándolo.",
      tooLargeTitle:
        "Este data room es demasiado grande para una sola descarga",
      tooManyFiles: (maxFiles) =>
        `Tiene más de ${formatCount("es-ES", maxFiles)} archivos, el máximo que admite un ZIP. Descárgalo carpeta por carpeta.`,
      tooManyBytes: (maxBytes) =>
        `Ocupa más de ${formatGibibytes("es-ES", maxBytes)} GiB, el máximo que admite un ZIP. Descárgalo carpeta por carpeta.`,
      backgroundUnavailable:
        "Ahora mismo este data room es demasiado grande para descargarlo de una vez. Descárgalo carpeta por carpeta.",
      ipWatermarkRefused: {
        title: "Este data room no se puede preparar como un solo ZIP",
        description:
          "La marca de agua de este enlace necesita tu dirección IP, que DocKosha nunca guarda, así que un data room grande no se puede preparar en segundo plano. Las selecciones más pequeñas, como una sola carpeta, se siguen descargando directamente.",
      },
      accessLost:
        "Ya no tienes acceso a este data room, así que el ZIP no se puede preparar ni descargar.",
      downloadsDisabled: "Las descargas están desactivadas para este enlace.",
      expired:
        "Este ZIP ha caducado. Prepara uno nuevo para descargar el data room.",
      outOfDate:
        "Este data room o tu acceso han cambiado desde que se preparó este ZIP. Prepara uno nuevo para descargar el data room.",
      failureReasons: {
        generic: "Algo salió mal al preparar el ZIP. Inténtalo de nuevo.",
        sourceMissing:
          "Un archivo de este data room ya no está disponible, así que no se pudo completar el ZIP.",
        watermarkFailed:
          "No se pudo añadir una marca de agua obligatoria a uno de los archivos, así que no se creó ningún ZIP.",
        accessRevoked:
          "Tu acceso a este data room ha cambiado, así que se detuvo el ZIP.",
        limitExceeded:
          "Este data room ahora es más grande de lo que admite un solo ZIP.",
        timedOut: "La preparación del ZIP tardó demasiado. Inténtalo de nuevo.",
      },
    },
    cookieBanner: {
      title: "Preferencias de privacidad",
      gpcEnabled:
        "Global Privacy Control está activado en tu navegador. La analítica y la grabación de sesiones se desactivan automáticamente.",
      optInOnly:
        "Solo cargamos la analítica después de que des tu consentimiento.",
      manageAnytime:
        "Puedes gestionar la analítica y la grabación de sesiones en cualquier momento desde la configuración de privacidad.",
      close: "Cerrar el aviso de privacidad",
      analytics: "Analítica",
      analyticsDescription:
        "Nos ayuda a entender el uso y a mejorar el producto.",
      toggleAnalytics: "Activar o desactivar la analítica del producto",
      sessionRecording: "Grabación de sesiones",
      sessionRecordingDescription:
        "Ayuda a diagnosticar problemas de usabilidad. Las zonas sensibles se ocultan y se excluyen de la grabación.",
      toggleSessionRecording: "Activar o desactivar la grabación de sesiones",
      customize: "Personalizar",
      cancel: "Cancelar",
      savePreferences: "Guardar preferencias",
      reject: "Rechazar",
      accept: "Aceptar",
    },
  },
  de: {
    metadata: {
      documentViewerTitle: "Dokumentenanzeige",
      documentViewerDescription: "Sichere öffentliche Dokumentenanzeige",
      dataRoomViewerTitle: "Datenraum-Anzeige",
      dataRoomViewerDescription: "Sichere öffentliche Datenraum-Anzeige",
      secureViewerLinkTitle: "Sicherer Viewer-Link",
      secureViewerLinkDescription:
        "Sicherer öffentlich freigegebener Viewer-Link",
    },
    header: {
      sharedViaDocKosha: "Geteilt über DocKosha",
      feedback: "Feedback",
      giveFeedback: "Feedback geben",
      feedbackPlaceholder: "Teile deine Gedanken...",
      submitFeedback: "Feedback senden",
      comments: "Kommentare",
      hideComments: "Kommentare ausblenden",
      showComments: "Kommentare anzeigen",
      qAndA: "Fragen und Antworten",
      frequentlyAskedQuestions: "Häufig gestellte Fragen",
      download: "Herunterladen",
      verifiedWorkspace: "Verifizierter Workspace",
      backToDataRoom: "Zurück zum Datenraum",
      poweredByDocKosha: "Bereitgestellt von DocKosha",
      documentTitleFallback: "Dokumentenanzeige",
      logoAlt: "Firmenlogo",
      feedbackSubmitFailed:
        "Dein Feedback konnte nicht gesendet werden. Bitte versuche es erneut.",
    },
    common: {
      emailRequired: "E-Mail ist erforderlich.",
      validEmailRequired: "Gib eine gültige E-Mail-Adresse ein.",
      enterVerificationCode: "Gib den Verifizierungscode ein",
      failedToSendCode: "Code konnte nicht gesendet werden",
      verificationFailed: "Verifizierung fehlgeschlagen",
      unableToVerifyNdaStatus: "NDA-Status konnte nicht überprüft werden",
      unableToOpenLink: "Link konnte nicht geöffnet werden",
      incorrectPassword: "Falsches Passwort. Bitte versuche es erneut.",
      passwordRequired: "Passwort ist erforderlich.",
      linkUnavailable: "Link nicht verfügbar",
      tryAgain: "Erneut versuchen",
      tryDifferentAccount: "Mit einem anderen Konto versuchen",
      sending: "Wird gesendet...",
      sendCode: "Code senden",
      resendCode: "Code erneut senden",
      resendIn: (seconds) => `Erneut senden in ${seconds}s`,
      changeEmail: "E-Mail ändern",
      verify: "Verifizieren",
      verifying: "Wird verifiziert...",
      checking: "Wird geprüft...",
      continue: "Weiter",
      change: "Ändern",
      loadingDataRoom: "Datenraum wird geladen...",
      didntGetCode: "Code nicht erhalten?",
      contactLinkOwner:
        "Wenn du glaubst, dass dies ein Fehler ist, kontaktiere die Person, die dir den Link geschickt hat.",
      contactSenderForHelp:
        "Wenn du glaubst, dass dies ein Fehler ist, kontaktiere den Absender, um Hilfe zu erhalten.",
      close: "Schließen",
      cancel: "Abbrechen",
      emailAddressLabel: "E-Mail-Adresse",
      verificationCodeLabel: "Verifizierungscode",
      accessPasswordLabel: "Zugangspasswort",
      emailNotAllowed:
        "Diese E-Mail-Adresse ist für diesen Link nicht zugelassen.",
      tooManyRequests:
        "Zu viele Versuche. Bitte warte ein paar Minuten und versuche es dann erneut.",
      invalidOrExpiredCode: "Dieser Code ist ungültig oder abgelaufen.",
      devVerificationCode: (code) =>
        `Entwicklungsmodus: Dein Verifizierungscode lautet ${code}.`,
    },
    document: {
      emailVerificationRequired: "E-Mail-Verifizierung erforderlich",
      // German puts the verb last ("um … zuzugreifen"), so these sentences
      // use one verb for every kind of file.
      verifyEmailToAccess: (_resourceActionVerb, resourcePlainName) =>
        `Verifiziere deine E-Mail, um auf ${resourcePlainName} zuzugreifen.`,
      passwordProtectedLink: "Passwortgeschützter Link",
      protectedDescription: (_resourceActionVerb, resourcePlainName) =>
        `Gib das Passwort ein, um auf ${resourcePlainName} zuzugreifen.`,
      unlock: "Entsperren",
      enterEmailPlaceholder: "Gib deine E-Mail ein...",
      enterCodePlaceholder: "6-stelligen Code eingeben...",
      enterPasswordPlaceholder: "Passwort eingeben...",
      verifyEmailToCommentTitle: "E-Mail zum Kommentieren verifizieren",
      verifyEmailToCommentDescription:
        "Verifiziere deine E-Mail, um einen Kommentar zu diesem Dokument zu erstellen.",
      sendCommentCode: "Code senden",
      commentEmailPlaceholder: "Gib deine E-Mail ein...",
      commentCodePlaceholder: "6-stelligen Code eingeben...",
      documentResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Dieser Dokumentenlink ist ungültig oder wurde widerrufen.";
          case "EXPIRED":
            return "Dieser Dokumentenlink ist abgelaufen.";
          case "REVOKED":
            return "Der Workspace-Eigentümer hat diesen Link widerrufen.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Dieses Dokument kann nur über eine verifizierte Workspace-Domain geöffnet werden.";
          case "EMAIL_OTP_REQUIRED":
            return "Dieser Link erfordert eine E-Mail-Verifizierung. Lade die Seite neu und verifiziere deine E-Mail, um fortzufahren.";
          case "ALC_NOT_ALLOWED":
            return "Du hast keine Berechtigung, auf dieses Dokument zuzugreifen.";
          case "NDA_SIGN_REQUIRED":
            return "Du musst das NDA unterschreiben, bevor du dieses Dokument ansehen kannst.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Dieser Workspace hat sein monatliches Ansichtslimit erreicht.";
          default:
            return "Dieses Dokument konnte nicht geöffnet werden. Der Link ist möglicherweise nicht verfügbar.";
        }
      },
      sharedDocumentFallback: "Geteiltes Dokument",
      unableToDownload:
        "Das Dokument kann gerade nicht heruntergeladen werden. Bitte versuche es erneut.",
      unableToPrint:
        "Das Dokument kann gerade nicht gedruckt werden. Bitte versuche es erneut.",
      allowPopupsToPrint:
        "Bitte erlaube Pop-ups, um dieses Dokument zu drucken.",
      commentActionFailed: "Kommentaraktion konnte nicht abgeschlossen werden",
      commentSelectionFailed:
        "Von dieser Auswahl aus konnte kein Kommentar gestartet werden. Bitte wähle den Text erneut aus und versuche es noch einmal.",
      commentEmailLabel: "E-Mail für die Kommentar-Verifizierung",
      commentCodeLabel: "Code für die Kommentar-Verifizierung",
    },
    dataRoom: {
      protectedTitle: "Geschützter Datenraum",
      protectedDescription:
        "Gib das vom Eigentümer des Datenraums bereitgestellte Passwort ein, um fortzufahren.",
      unlock: "Datenraum entsperren",
      emailVerificationRequired: "E-Mail-Verifizierung erforderlich",
      verifyEmailDescription:
        "Verifiziere deine E-Mail, um auf diesen Datenraum zuzugreifen.",
      dataRoomResolveError: (code) => {
        switch (code) {
          case "NOT_FOUND":
            return "Dieser Datenraum-Link ist ungültig oder wurde widerrufen.";
          case "EXPIRED":
            return "Dieser Datenraum-Link ist abgelaufen.";
          case "REVOKED":
            return "Der Workspace-Eigentümer hat diesen Link widerrufen.";
          case "INVALID_DOMAIN":
          case "INVALID_HOST":
            return "Dieser Link kann nur über die verifizierte Workspace-Domain geöffnet werden.";
          case "EMAIL_OTP_REQUIRED":
            return "Dieser Link erfordert eine E-Mail-Verifizierung. Lade die Seite neu und verifiziere deine E-Mail, um fortzufahren.";
          case "ALC_NOT_ALLOWED":
            return "Du hast keine Berechtigung, auf diesen Datenraum zuzugreifen.";
          case "NDA_SIGN_REQUIRED":
            return "Du musst das NDA unterschreiben, bevor du diesen Datenraum ansehen kannst.";
          case "BANDWIDTH_LIMIT_REACHED":
            return "Dieser Link hat sein Ansichtslimit erreicht. Bitte kontaktiere den Absender für Zugriff.";
          default:
            return "Dieser Datenraum konnte nicht geöffnet werden. Der Link ist möglicherweise nicht verfügbar.";
        }
      },
      browseFolders: "Ordner durchsuchen",
      browseSharedContent:
        "Durchsuche die freigegebenen Ordner und Dokumente in diesem Datenraum.",
      viewingFolderContents: "Inhalt dieses Ordners wird angezeigt.",
      downloadEntireDataRoomZip: "Gesamten Datenraum herunterladen (.zip)",
      downloadThisFolderZip: "Diesen Ordner herunterladen (.zip)",
      noFolderSelectedForDownload: "Kein Ordner für den Download ausgewählt.",
      unableToDownloadZip:
        "ZIP kann derzeit nicht heruntergeladen werden. Bitte versuche es erneut.",
      foldersTitle: "Ordner",
      noDocumentsYet:
        "In diesem Datenraum sind noch keine Dokumente vorhanden.",
      emptyFolder: "Dieser Ordner ist leer.",
      name: "Name",
      size: "Größe",
      actions: "Aktionen",
      empty: "Leer",
      fileCount: (count) => `${count} Datei${count === 1 ? "" : "en"}`,
      open: "Öffnen",
      allDocuments: "Alle Dokumente",
      untitledFolder: "Ordner ohne Titel",
      untitledDocument: "Dokument ohne Titel",
      resourcePlainName: "diesen Datenraum",
      resourceActionVerb: "ansehen",
      breadcrumbs: "Ordnerpfad",
      roomUnavailable: {
        title: "Datenraum nicht verfügbar",
        description:
          "Dieser Datenraum ist nicht mehr verfügbar. Bitte kontaktiere die Person, die ihn mit dir geteilt hat.",
      },
    },
    comments: {
      addComment: "Kommentar hinzufügen",
      threadTitle: "Kommentar",
      commentPlaceholder: "Kommentar hinzufügen...",
      replyPlaceholder: "Antworten...",
      submitComment: "Kommentieren",
      sendReply: "Senden",
      loadingThread: "Thread wird geladen...",
      unableToLoadThread: "Thread konnte nicht geladen werden",
      closeComments: "Kommentare schließen",
      resolve: "Als gelöst markieren",
      reopen: "Erneut öffnen",
      resolved: "Gelöst",
      viewThread: "Thread anzeigen",
      hideThread: "Thread ausblenden",
      deleteComment: "Kommentar löschen",
      deleted: "(gelöscht)",
      resolvedDescription: "Dieser Thread ist gelöst.",
      openCommentThread: "Kommentar-Thread öffnen",
      you: "Du",
      viewer: "Betrachter",
      privateThreads: {
        badge: "Nur du und das Team sehen diesen Thread",
        explanation:
          "Deine Kommentare hier sind privat. Nur du und das Team des Dokuments sehen diese Unterhaltung.",
        emptyState:
          "Noch keine Kommentare. Beginne eine private Unterhaltung mit dem Team des Dokuments.",
        verifyToView:
          "Verifiziere deine E-Mail, um deine private Unterhaltung zu sehen oder zu beginnen.",
      },
      gateErrors: {
        emailVerificationRequired:
          "Verifiziere deine E-Mail, um die Kommentare zu diesem Dokument zu nutzen.",
        ndaSignatureRequired:
          "Unterschreibe das NDA, um die Kommentare zu diesem Dokument zu nutzen.",
        ndaPdfPending:
          "Dein unterschriebenes NDA wird noch vorbereitet. Die Kommentare sind gleich verfügbar.",
      },
    },
    nda: {
      processingTitle: "Dein NDA wird verarbeitet",
      processingMessage:
        "Wir erstellen die signierte NDA-PDF. Bitte lass diesen Tab geöffnet.",
      retrying: "Erneuter Versuch...",
      signAgain: "Erneut unterschreiben",
      introTitle: "Vertraulichkeitsvereinbarung erforderlich",
      verifyEmailTitle: "Verifiziere deine E-Mail",
      verifyEmailDescription:
        "Wir senden einen Einmalcode, um deine Identität zu bestätigen, bevor wir den NDA-Status prüfen.",
      sendVerificationCode: "Verifizierungscode senden",
      signTitle: "NDA unterschreiben",
      signDescription:
        "Bestätige deine Angaben und gib eine Unterschrift an, um fortzufahren.",
      fullNameLabel: "Vollständiger Name",
      fullNamePlaceholder: "Vollständiger Name",
      emailLabel: "E-Mail",
      emailPlaceholder: "E-Mail",
      verificationCodePlaceholder: "Verifizierungscode",
      emailVerified: "E-Mail verifiziert.",
      agreementBetween: (workspaceName, fullName, resourcePlainName) =>
        `Diese Vereinbarung zwischen ${workspaceName} und ${fullName} betrifft ${resourcePlainName}. Mit deiner Unterschrift stimmst du zu, die geteilten Materialien vertraulich zu behandeln.`,
      workspaceFallback: "dem Workspace",
      templateUnavailable:
        "NDA-Vorlage ist nicht verfügbar. Bitte kontaktiere den Absender.",
      agreementPreview: "Vorschau der Vereinbarung",
      reviewBeforeSigning: "Vor dem Unterschreiben prüfen",
      drawSignature: "Unterschrift zeichnen",
      typeSignature: "Unterschrift eingeben",
      selected: "Ausgewählt",
      drawSignatureHelp:
        "Verwende Maus oder Trackpad, um eine handschriftliche Unterschrift zu erfassen.",
      clearSignature: "Löschen",
      typeSignaturePlaceholder: "Oben mit dem Tippen beginnen...",
      acceptAndSign: "Akzeptieren und unterschreiben",
      signing: "Wird unterschrieben...",
      enterFullName: "Bitte gib deinen vollständigen Namen ein.",
      provideSignature:
        "Bitte gib deine Unterschrift an (zeichnen oder tippen).",
      failedToSign: "NDA konnte nicht unterschrieben werden",
      signingTimeNotice:
        "Datum und Uhrzeit werden bei Ihrer Unterschrift in UTC erfasst.",
      coveredDocumentPlaceholder: "das geteilte Dokument",
      coveredDataRoomPlaceholder: "den geteilten Datenraum",
      recordedTimeLabel: "Erfasst (UTC)",
      introDescription: (
        workspaceName,
        resourceActionVerb,
        resourceQuotedName,
        resourcePlainName,
      ) =>
        workspaceName
          ? `Bevor du auf ${resourceQuotedName} zugreifen kannst, verifiziere bitte deine E-Mail und unterschreibe das NDA für ${workspaceName}.`
          : `Bevor du auf ${resourcePlainName} zugreifen kannst, verifiziere bitte deine E-Mail und unterschreibe das NDA.`,
    },
    emails: {
      linkOtpSubject: "Dein DocKosha-Verifizierungscode",
      linkOtpTitle: "Dein Verifizierungscode",
      linkOtpPreheader:
        "Verwende diesen Code, um deine E-Mail-Adresse zu verifizieren.",
      linkOtpIntro:
        "Verwende diesen Code, um deine E-Mail-Adresse zu verifizieren.",
      linkOtpExpiry: (minutes) => `Dieser Code läuft in ${minutes} Minuten ab.`,
      linkInviteSubjectDocument: (resourceName) =>
        `Dir wurde Zugriff auf ${resourceName} gewährt`,
      linkInviteSubjectDataRoom: (resourceName) =>
        `Du wurdest zu ${resourceName} eingeladen`,
      linkInviteTitleDocument: "Zugriff gewährt",
      linkInviteTitleDataRoom: "Du bist eingeladen",
      linkInvitePreheader: (resourceName) =>
        `Öffne ${resourceName}, um die neuesten Unterlagen zu prüfen.`,
      linkInviteIntroDocument: (resourceName) =>
        `Du hast jetzt Zugriff auf ${resourceName}.`,
      linkInviteIntroDataRoom: (resourceName) =>
        `Du wurdest zu ${resourceName} eingeladen.`,
      linkInviteOpenLink: "Link öffnen",
      linkInviteExpiry: (dateLabel) => `Dieser Link läuft am ${dateLabel} ab.`,
      ndaSignedViewerSubject: (resourceTitle) =>
        `NDA unterschrieben: ${resourceTitle}`,
      ndaSignedViewerTitle: "NDA unterschrieben",
      ndaSignedViewerPreheader: (workspaceName) =>
        `Dein NDA für ${workspaceName} ist abgeschlossen.`,
      ndaSignedViewerBody: (contextLabel, resourceTitle) =>
        `Du hast das NDA für ${contextLabel} ${resourceTitle} erfolgreich unterschrieben.`,
      ndaSignedViewerAttachment:
        "Eine Kopie des unterschriebenen NDA ist angehängt.",
      commentReplySubject: (documentTitle) => `Neue Antwort: ${documentTitle}`,
      commentReplyTitle: "Neue Antwort",
      commentReplyPreheader: "Jemand hat auf deinen Kommentar geantwortet.",
      commentReplyBody: (replyAuthorEmail, documentTitle) =>
        `${replyAuthorEmail} hat auf deinen Kommentar zu ${documentTitle} geantwortet.`,
      commentReplyLine: (replyBody) => `Antwort: ${replyBody}`,
      commentReplyOpenDocument: "Dokument öffnen",
    },
    viewer: {
      loading: "Wird geladen",
      resources: GERMAN_RESOURCES,
      loadingResource: (category) =>
        `${GERMAN_RESOURCES[category].label} wird geladen`,
      processingResource: (category) =>
        `${GERMAN_RESOURCES[category].label} wird verarbeitet`,
      noAccess: (category) =>
        `Du hast keinen Zugriff auf ${GERMAN_RESOURCES[category].plainName}.`,
      securePreviewUnavailable:
        "Die sichere Vorschau ist vorübergehend nicht verfügbar.",
      refresh: "Aktualisieren",
      processingTakingLonger: "Die Verarbeitung dauert länger als erwartet.",
      refreshToCheckStatus:
        "Aktualisiere die Seite, um den neuesten Status zu sehen.",
      restartProcessing: "Verarbeitung neu starten",
      previewAppearsWhenReady:
        "Die Vorschau erscheint hier automatisch, sobald sie bereit ist.",
      processingFailed: "Die Verarbeitung ist fehlgeschlagen.",
      queuedForProcessing: "Diese Datei wartet auf die Verarbeitung.",
      retryProcessing: "Verarbeitung erneut versuchen",
      startProcessing: "Verarbeitung starten",
      previewNotReady:
        "Die Vorschau ist noch nicht verfügbar. Lade die Originaldatei herunter, um sie anzusehen.",
      previewBeingPrepared:
        "Die Vorschau wird vorbereitet. Lade die Originaldatei herunter, um sie sofort anzusehen.",
      previewNotSupported: (extension) =>
        `Für .${extension}-Dateien gibt es keine Vorschau. Lade die Datei herunter, um sie anzusehen.`,
      downloadFile: "Datei herunterladen",
      fileSizeUnits: ["B", "KB", "MB", "GB", "TB"],
      screenshotProtectionTitle: "Screenshot-Schutz aktiviert",
      screenshotProtectionNote:
        "Nur eingeschränkter Schutz: Screenshots auf Systemebene (zum Beispiel mit der Druck-Taste unter Windows) lassen sich im Browser nicht vollständig verhindern.",
      collapseFolder: (folderName) => `${folderName} einklappen`,
      expandFolder: (folderName) => `${folderName} ausklappen`,
      image: {
        loading: "Bild wird geladen",
        alt: "Bild aus dem Dokument",
        loadFailed:
          "Dieses Bild konnte nicht geladen werden. Lade die Seite neu oder kontaktiere den Absender.",
      },
      pdf: {
        pages: "Seiten",
        outline: "Gliederung",
        files: "Dateien",
        openSidebar: "Seitenleiste öffnen",
        hideSidebar: "Seitenleiste ausblenden",
        showSidebar: "Seitenleiste einblenden",
        previousPage: "Vorherige Seite",
        currentPage: "Aktuelle Seite",
        nextPage: "Nächste Seite",
        zoomOut: "Verkleinern",
        zoomLevel: "Zoomstufe",
        zoomIn: "Vergrößern",
        pageFit: "Ganze Seite",
        pageWidth: "Seitenbreite",
        actualSize: "Originalgröße",
        rotateLeft: "Nach links drehen",
        rotateRight: "Nach rechts drehen",
        download: "Herunterladen",
        print: "Drucken",
        moreActions: "Weitere Aktionen",
        documentNavigation: "Dokumentnavigation",
        search: "Suchen",
        searchPlaceholder: "Eingabetaste zum Suchen",
        searchDocument: "Dokument durchsuchen",
        noResults: "Keine Ergebnisse gefunden",
        matchCase: "Groß-/Kleinschreibung beachten",
        wholeWords: "Ganze Wörter",
        previousMatch: "Vorheriger Treffer",
        nextMatch: "Nächster Treffer",
        collapseSection: "Abschnitt einklappen",
        expandSection: "Abschnitt ausklappen",
        untitledBookmark: "Ohne Titel",
        loadingOutline: "Gliederung wird geladen…",
        noBookmarks: "Keine Lesezeichen vorhanden",
        noPages: "Keine Seiten vorhanden",
        page: (page) => `Seite ${page}`,
        loadingAttachments: "Anhänge werden geladen…",
        noAttachments: "Keine Anhänge vorhanden",
        passwordRequired:
          "Zum Öffnen dieses Dokuments ist ein Passwort erforderlich.",
        passwordIncorrect: "Das Passwort ist falsch. Bitte versuche es erneut.",
        passwordLabel: "Dokumentpasswort",
        submit: "Bestätigen",
        loadingDocument: "Dokument wird geladen…",
        couldNotLoad: "Dokument konnte nicht geladen werden",
        loadError: {
          bandwidth: {
            title: "Ansichtslimit erreicht",
            description:
              "Dieses geteilte Dokument ist vorübergehend nicht verfügbar, weil der Workspace des Absenders sein Limit für öffentliche Ansichten erreicht hat. Bitte kontaktiere den Absender, um Hilfe zu erhalten.",
          },
          forbidden: {
            title: "Dokument nicht verfügbar",
            description:
              "Dieses Dokument konnte mit der aktuellen Zugriffssitzung nicht geladen werden. Bitte lade die Seite neu oder kontaktiere den Absender, wenn das Problem weiterhin besteht.",
          },
          missing: {
            title: "Dokument nicht verfügbar",
            description:
              "Dieses Dokument ist über diesen Link nicht mehr verfügbar. Bitte kontaktiere den Absender, um Hilfe zu erhalten.",
          },
          generic: {
            title: "Dokument konnte nicht geladen werden",
            description:
              "Dieses Dokument konnte gerade nicht abgerufen werden. Bitte versuche es erneut oder kontaktiere den Absender, wenn das Problem weiterhin besteht.",
          },
        },
        retry: "Erneut versuchen",
        textAnnotation: (type) => `[${type}-Anmerkung]`,
        showComment: "Kommentar anzeigen",
      },
      routeError: {
        title: "Etwas ist schiefgelaufen",
        description:
          "Diese Seite konnte nicht angezeigt werden. Meist hilft es, die Seite neu zu laden. Wenn das Problem bleibt, bitte den Absender um einen neuen Link.",
        reload: "Seite neu laden",
      },
      chunkRecoveryMessage:
        "Diese Seite konnte nicht vollständig geladen werden. Prüfe deine Verbindung oder Inhaltsblocker und lade die Seite dann neu.",
    },
    player: {
      loadingVideo: "Video wird geladen…",
      unableToPlayVideo: "Video kann nicht abgespielt werden",
      videoPlayerFailed:
        "Der Videoplayer konnte nicht geladen werden. Lade die Seite neu, um es erneut zu versuchen, oder lade die Originaldatei herunter.",
      videoInlineUnavailable: (extension) =>
        `Die eingebettete Wiedergabe von .${extension}-Dateien ist nicht verfügbar. Lade die Datei herunter, um sie anzusehen.`,
      videoInlineUnsupported: (extension) =>
        `Die eingebettete Wiedergabe von .${extension}-Dateien wird in diesem Browser nicht unterstützt.`,
      videoCodecUnsupportedDownload:
        "Dieses Video kann in deinem Browser nicht abgespielt werden (nicht unterstützter Codec). Lade es herunter, um es anzusehen.",
      videoCodecUnsupported:
        "Dieses Video kann in deinem Browser nicht abgespielt werden (nicht unterstützter Codec).",
      audioUnsupported: (extension) =>
        `Dieser Browser kann .${extension}-Audiodateien nicht abspielen. Lade die Datei herunter, um sie anzuhören.`,
      videoJs: GERMAN_VIDEO_JS_LABELS,
    },
    messages: {
      previewFailed:
        "Diese Datei kann hier nicht angezeigt werden. Bitte kontaktiere die Person, die sie geteilt hat.",
      previewFailedCanDownload:
        "Diese Datei kann hier nicht angezeigt werden. Du kannst sie herunterladen oder die Person kontaktieren, die sie geteilt hat.",
      downloadFile: "Datei herunterladen",
      watermarkFailed:
        "Diese Datei kann nicht angezeigt werden, weil ihr Wasserzeichen nicht hinzugefügt werden konnte. Bitte kontaktiere die Person, die sie geteilt hat.",
      roomListFailed:
        "Die Dateien dieses Datenraums konnten nicht geladen werden.",
      tryAgain: "Erneut versuchen",
    },
    roomZip: {
      requestTitle: "Großer Download",
      requestDescription:
        "Das ist zu groß für einen sofortigen Download. Wir können es im Hintergrund als eine ZIP-Datei vorbereiten.",
      requestButton: "ZIP vorbereiten",
      requesting: "Wird gestartet…",
      preparingTitle: "Deine ZIP-Datei wird vorbereitet",
      preparingDescription: "Du kannst währenddessen weiter stöbern.",
      progress: (done, total) =>
        `${formatCount("de-DE", done)} von ${formatCount("de-DE", total)} Dateien`,
      progressLabel: "Fortschritt der ZIP-Vorbereitung",
      readyTitle: "Deine ZIP-Datei ist bereit",
      readyDescription: "Der Download bleibt 24 Stunden lang verfügbar.",
      download: "ZIP herunterladen",
      failedTitle: "Die ZIP-Datei konnte nicht vorbereitet werden",
      retry: "Erneut versuchen",
      prepareAgain: "Neue ZIP-Datei vorbereiten",
      requestFailed:
        "Die Vorbereitung der ZIP-Datei konnte nicht gestartet werden. Bitte versuche es erneut.",
      statusCheckFailed:
        "Der Status deiner ZIP-Datei kann gerade nicht abgefragt werden. Wir versuchen es weiter.",
      tooLargeTitle: "Dieser Datenraum ist zu groß für einen einzigen Download",
      tooManyFiles: (maxFiles) =>
        `Er enthält mehr als ${formatCount("de-DE", maxFiles)} Dateien, das Maximum für eine ZIP-Datei. Lade ihn stattdessen ordnerweise herunter.`,
      tooManyBytes: (maxBytes) =>
        `Er ist größer als ${formatGibibytes("de-DE", maxBytes)} GiB, das Maximum für eine ZIP-Datei. Lade ihn stattdessen ordnerweise herunter.`,
      backgroundUnavailable:
        "Dieser Datenraum ist gerade zu groß, um ihn auf einmal herunterzuladen. Lade ihn stattdessen ordnerweise herunter.",
      ipWatermarkRefused: {
        title:
          "Dieser Datenraum kann nicht als eine ZIP-Datei vorbereitet werden",
        description:
          "Das Wasserzeichen dieses Links benötigt deine IP-Adresse, die DocKosha nie speichert. Deshalb kann ein großer Datenraum nicht im Hintergrund vorbereitet werden. Kleinere Auswahlen, etwa ein einzelner Ordner, lassen sich weiterhin direkt herunterladen.",
      },
      accessLost:
        "Du hast keinen Zugriff mehr auf diesen Datenraum. Die ZIP-Datei kann daher weder vorbereitet noch heruntergeladen werden.",
      downloadsDisabled: "Downloads sind für diesen Link deaktiviert.",
      expired:
        "Diese ZIP-Datei ist abgelaufen. Bereite eine neue vor, um den Datenraum herunterzuladen.",
      outOfDate:
        "Dieser Datenraum oder dein Zugriff hat sich geändert, seit diese ZIP-Datei vorbereitet wurde. Bereite eine neue vor, um den Datenraum herunterzuladen.",
      failureReasons: {
        generic:
          "Beim Vorbereiten der ZIP-Datei ist etwas schiefgelaufen. Bitte versuche es erneut.",
        sourceMissing:
          "Eine Datei in diesem Datenraum ist nicht mehr verfügbar. Die ZIP-Datei konnte daher nicht fertiggestellt werden.",
        watermarkFailed:
          "Ein erforderliches Wasserzeichen konnte einer der Dateien nicht hinzugefügt werden. Es wurde keine ZIP-Datei erstellt.",
        accessRevoked:
          "Dein Zugriff auf diesen Datenraum hat sich geändert. Die ZIP-Vorbereitung wurde gestoppt.",
        limitExceeded:
          "Dieser Datenraum ist inzwischen größer, als eine einzelne ZIP-Datei fassen kann.",
        timedOut:
          "Die Vorbereitung der ZIP-Datei hat zu lange gedauert. Bitte versuche es erneut.",
      },
    },
    cookieBanner: {
      title: "Datenschutzeinstellungen",
      gpcEnabled:
        "Global Privacy Control ist in deinem Browser aktiviert. Analyse und Sitzungsaufzeichnung sind automatisch deaktiviert.",
      optInOnly: "Wir laden Analysedienste erst, nachdem du zugestimmt hast.",
      manageAnytime:
        "Du kannst Analyse und Sitzungsaufzeichnung jederzeit in den Datenschutzeinstellungen verwalten.",
      close: "Datenschutzhinweis schließen",
      analytics: "Analyse",
      analyticsDescription:
        "Hilft uns, die Nutzung zu verstehen und das Produkt zu verbessern.",
      toggleAnalytics: "Produktanalyse ein- oder ausschalten",
      sessionRecording: "Sitzungsaufzeichnung",
      sessionRecordingDescription:
        "Hilft bei der Diagnose von Bedienproblemen. Sensible Bereiche werden maskiert und nicht aufgezeichnet.",
      toggleSessionRecording: "Sitzungsaufzeichnung ein- oder ausschalten",
      customize: "Anpassen",
      cancel: "Abbrechen",
      savePreferences: "Einstellungen speichern",
      reject: "Ablehnen",
      accept: "Akzeptieren",
    },
  },
};

const PUBLIC_LANGUAGE_TAGS: Record<PublicLanguage, string> = {
  en: "en-US",
  fr: "fr-FR",
  es: "es-ES",
  de: "de-DE",
};

export const getPublicMessages = (
  language: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE,
): PublicMessages => dictionaries[language] ?? dictionaries.en;

const getPublicLanguageTag = (
  language: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE,
): string => {
  return PUBLIC_LANGUAGE_TAGS[language] ?? PUBLIC_LANGUAGE_TAGS.en;
};

export const formatPublicDate = (
  value: Date,
  language: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE,
  options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
  },
): string => {
  return new Intl.DateTimeFormat(
    getPublicLanguageTag(language),
    options,
  ).format(value);
};

/**
 * A file size in the link's language: "1.5 KB", "1,5 Ko", "1,5 KB".
 * Matches `formatFileSize`: "—" when the size is unknown.
 */
export const formatPublicFileSize = (
  bytes: number | null | undefined,
  language: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE,
): string => {
  if (typeof bytes !== "number" || Number.isNaN(bytes)) return "—";
  const units = getPublicMessages(language).viewer.fileSizeUnits;
  if (bytes <= 0) return `0 ${units[0]}`;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const precision = value < 10 && unitIndex > 0 ? 1 : 0;
  const number = new Intl.NumberFormat(getPublicLanguageTag(language), {
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
    useGrouping: false,
  }).format(value);
  return `${number} ${units[unitIndex]}`;
};

/** A ratio as a whole percentage in the link's language: "125%", "125 %". */
export const formatPublicPercent = (
  value: number,
  language: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE,
): string =>
  new Intl.NumberFormat(getPublicLanguageTag(language), {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(value);

/**
 * Server error text is written in English, so only English viewers see it;
 * everyone else gets the translated fallback.
 */
export const pickPublicErrorMessage = (
  language: PublicLanguage,
  serverMessage: unknown,
  fallback: string,
): string =>
  language === "en" &&
  typeof serverMessage === "string" &&
  serverMessage.trim().length > 0
    ? serverMessage
    : fallback;

/**
 * The message for a failed public request: the server's text for English
 * links; otherwise the translation of a failure the viewer can name (an email
 * that is not allowed, too many attempts) or the given fallback.
 */
export const pickPublicRequestError = (
  language: PublicLanguage,
  response: { status: number; body: unknown },
  fallback: string,
): string => {
  const body =
    typeof response.body === "object" && response.body !== null
      ? (response.body as { error?: unknown; code?: unknown })
      : {};
  const { common } = getPublicMessages(language);
  const translated =
    body.code === "EMAIL_NOT_ALLOWED"
      ? common.emailNotAllowed
      : response.status === 429
        ? common.tooManyRequests
        : fallback;
  return pickPublicErrorMessage(language, body.error, translated);
};
