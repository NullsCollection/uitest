import type { BrowserContext, Page, Response } from "playwright";

/**
 * Runs in every page before its own scripts: kill CSS animations/transitions, smooth scrolling and the
 * blinking caret, as early as possible (the style is re-added if the page replaces <head>).
 *
 * The rules sit in a reduced-motion media query, and contexts are made with `reducedMotion: "reduce"`, so
 * they're on by default. `setMotion(page, true)` flips that one switch and they stop applying, on the page
 * that's open and on later ones, with nothing to remove.
 */
const NO_MOTION_SCRIPT = `(() => {
  const css = '@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0s!important;' +
    'animation-delay:0s!important;animation-iteration-count:1!important;transition-duration:0s!important;' +
    'transition-delay:0s!important;scroll-behavior:auto!important;caret-color:transparent!important}}';
  const add = () => {
    if (document.getElementById('__uitest_no_motion')) return;
    const root = document.head || document.documentElement;
    if (!root) return;
    const s = document.createElement('style');
    s.id = '__uitest_no_motion';
    s.textContent = css;
    root.appendChild(s);
  };
  add();
  new MutationObserver(add).observe(document, { childList: true, subtree: true });
})();`;

export async function installDeterminism(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: NO_MOTION_SCRIPT });
}

/**
 * Motion on: the app sees a user who hasn't asked for reduced motion, and animations, transitions and smooth
 * scrolling really run. Off (the default) puts the steady setup back.
 */
export async function setMotion(page: Page, on: boolean): Promise<void> {
  await page.emulateMedia({ reducedMotion: on ? "no-preference" : "reduce" });
}

export interface SettleOptions {
  /** Max wait for network idle. It's a soft wait: pages that poll never go idle. Default 10s. */
  networkIdleMs?: number;
  /** Max wait for fonts and images. Default 5s. */
  assetsMs?: number;
}

/**
 * Wait until the page has stopped changing: network idle, fonts loaded, images decoded,
 * any remaining animations finished. Returns notes for anything that didn't settle in time.
 */
export async function settle(page: Page, opts: SettleOptions = {}): Promise<string[]> {
  const notes: string[] = [];
  const networkIdleMs = opts.networkIdleMs ?? 10_000;
  const assetsMs = opts.assetsMs ?? 5_000;

  try {
    await page.waitForLoadState("networkidle", { timeout: networkIdleMs });
  } catch {
    notes.push(`network didn't go idle within ${networkIdleMs / 1000}s (polling or a long request?)`);
  }

  const { result: assets, failedFonts } = await page
    .evaluate(async (timeout) => {
      const timer = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeout));
      const frame = () =>
        new Promise<void>((r) => {
          const t = setTimeout(r, 100);
          requestAnimationFrame(() => {
            clearTimeout(t);
            r();
          });
        });
      // `fonts.ready` only covers the loads it knows about. Text that shows up a moment later (or a font swapped in
      // by script) starts a new one, and a screenshot in between has the fallback font. So wait until two frames
      // pass with nothing loading.
      const fontsQuiet = async () => {
        if (!document.fonts) return "ok" as const;
        for (;;) {
          await document.fonts.ready;
          await frame();
          await frame();
          if (document.fonts.status === "loaded") return "ok" as const;
        }
      };
      const fonts = fontsQuiet();
      const images = Promise.all(
        Array.from(document.images)
          .filter((img) => img.loading !== "lazy" || img.getBoundingClientRect().top < innerHeight)
          .map((img) => (img.complete ? Promise.resolve() : img.decode().catch(() => {}))),
      ).then(() => "ok" as const);
      const result = await Promise.race([Promise.all([fonts, images]).then(() => "ok" as const), timer]);
      // Finish anything the CSS didn't catch (Web Animations API, animations started before our style).
      for (const a of document.getAnimations?.() ?? []) {
        try {
          a.finish();
        } catch {
          /* infinite animations can't finish; cancel them */
          a.cancel();
        }
      }
      // A font that failed leaves its text in the fallback font, which is what differs between runs and machines.
      const failedFonts = [...new Set([...(document.fonts ?? [])].filter((f) => f.status === "error").map((f) => f.family.replace(/^["']|["']$/g, "")))];
      return { result, failedFonts };
    }, assetsMs)
    .catch(() => ({ result: "error" as const, failedFonts: [] as string[] }));

  if (assets === "timeout") notes.push(`fonts or images still loading after ${assetsMs / 1000}s`);
  if (failedFonts.length) {
    const shown = failedFonts.slice(0, 3).map((f) => `"${f}"`).join(", ") + (failedFonts.length > 3 ? `, +${failedFonts.length - 3} more` : "");
    notes.push(`font${failedFonts.length === 1 ? "" : "s"} ${shown} didn't load, so that text uses a fallback font and can look different between runs`);
  }
  return notes;
}

export interface OpenResult {
  response: Response | null;
  /** ms from navigation start to settled. */
  ms: number;
  notes: string[];
}

/** Go to a URL (relative to the context's baseURL) and wait for it to settle. */
export async function openPage(page: Page, url: string, opts: SettleOptions & { timeoutMs?: number } = {}): Promise<OpenResult> {
  const t = Date.now();
  const response = await page.goto(url, { waitUntil: "load", timeout: opts.timeoutMs ?? 60_000 });
  const notes = await settle(page, opts);
  return { response, ms: Date.now() - t, notes };
}
