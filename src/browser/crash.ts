/**
 * The browser (or a tab's renderer) is gone: "Target crashed", or it closed or disconnected. Seen after a long session:
 * the browser process stayed up, so no `disconnected` event came, but every new context and tab failed, call after call.
 */
const GONE = /\bTarget crashed\b|Browser has been closed|browser has disconnected|\bBrowser closed\b/i;

export function isBrowserCrash(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return GONE.test(msg);
}

/** First line of a crash error, for a report. */
export const crashReason = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.replace(/^[\w.]+: /, "").trim();

/** What reports say after the pool dropped a crashed browser. */
export const AFTER_CRASH = "uitest closed it, and the next call starts a new one";
