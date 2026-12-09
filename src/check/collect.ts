import type { ConsoleMessage, Page, Request, Response } from "playwright";
import { isHydration, oneLine, type Problem } from "./problems.js";

/** Requests that are dev tooling noise, not the app's own traffic. */
const IGNORE_URL = /\/__nextjs_|\/__vite_ping|\/_next\/webpack-hmr|\/@vite\/client/;

/**
 * Vite's live reload fetches a module again as `?t=<Date.now()>`. Same file, same failure: without this, the report
 * listed it twice, once tagged with the one viewport that happened to re-fetch.
 */
const RELOAD_STAMP = /[?&]t=\d{13}(?=&|$)/;

export function shortUrl(url: string, origin: string): string {
  try {
    const u = new URL(url);
    const s = u.origin === origin ? u.pathname + u.search.replace(RELOAD_STAMP, "").replace(/^&/, "?") : url;
    return s.length > 100 ? `${s.slice(0, 99)}…` : s;
  } catch {
    return url.slice(0, 100);
  }
}

/**
 * Listen to a page's console, uncaught errors and network while it loads.
 * Call before navigating; `stop()` detaches and returns what was seen.
 */
export function collect(page: Page, origin: string) {
  const problems: Problem[] = [];
  const add = (p: Problem) => problems.push(p);

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // The browser's own echo of a failed request; the network listener already has it.
    if (/^Failed to load resource:/.test(text)) return;
    add({ category: isHydration(text) ? "hydration" : "console", text: oneLine(text) });
  };
  const onPageError = (err: Error) => {
    const text = err.message || String(err);
    add({ category: isHydration(text) ? "hydration" : "uncaught", text: oneLine(text) });
  };
  const onResponse = (res: Response) => {
    const status = res.status();
    if (status < 400 || IGNORE_URL.test(res.url())) return;
    // The page's own document status is reported separately.
    if (res.request().isNavigationRequest() && res.request().frame() === page.mainFrame()) return;
    add({ category: "network", text: `${status} ${res.request().method()} ${shortUrl(res.url(), origin)}` });
  };
  const onRequestFailed = (req: Request) => {
    const why = req.failure()?.errorText ?? "failed";
    // Aborted = cancelled on purpose (navigation away, prefetch, media seeking). Not a bug.
    if (why.includes("ERR_ABORTED") || why === "NS_BINDING_ABORTED" || IGNORE_URL.test(req.url())) return;
    add({ category: "network", text: `failed ${req.method()} ${shortUrl(req.url(), origin)} (${why})` });
  };

  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);

  return {
    stop(): Problem[] {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
      return problems;
    },
  };
}
