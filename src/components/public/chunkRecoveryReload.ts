declare global {
  interface Window {
    /** Set by publicChunkRecoveryScript on /d and /r. */
    __dkChunkReloadOnce?: (error: unknown) => boolean;
    /** Set by publicChunkRecoveryScript on /d and /r; never reloads. */
    __dkChunkReloadPending?: (error: unknown) => boolean;
  }
}

/**
 * Asks the inline chunk recovery watchdog for its one automatic reload when
 * `error` is a failed chunk. Returns true when the page is reloading. Off the
 * public routes, or for any other error, it does nothing.
 */
export const requestChunkRecoveryReload = (error: unknown): boolean => {
  if (typeof window === "undefined") return false;
  const reloadOnce = window.__dkChunkReloadOnce;
  return typeof reloadOnce === "function" && reloadOnce(error) === true;
};

/**
 * Whether `error` is a failed chunk and the watchdog's automatic reload is
 * still due. It only asks: nothing reloads and nothing is stored.
 */
export const isChunkRecoveryReloadDue = (error: unknown): boolean => {
  if (typeof window === "undefined") return false;
  const reloadPending = window.__dkChunkReloadPending;
  return typeof reloadPending === "function" && reloadPending(error) === true;
};
