import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";
import { oneLine, type Problem } from "./problems.js";

export interface OverlayInfo {
  framework: "Next.js" | "Vite";
  count: number;
  text: string;
}

/**
 * Next.js dev overlay (13–16) or Vite's error overlay, if it's showing an error.
 * Overlays appear a moment after the error (they're pushed over the HMR socket), so this can poll.
 */
export async function readErrorOverlay(page: Page, waitMs = 0): Promise<OverlayInfo | undefined> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const found = await readOverlayOnce(page);
    if (found || Date.now() >= deadline) return found;
    await page.waitForTimeout(150).catch(() => {});
  }
}

async function readOverlayOnce(page: Page): Promise<OverlayInfo | undefined> {
  return page
    .evaluate((): OverlayInfo | undefined => {
      const clean = (el: Element | null | undefined) => ((el as HTMLElement | null)?.innerText ?? el?.textContent ?? "").replace(/\s+/g, " ").trim();

      const next = document.querySelector("nextjs-portal")?.shadowRoot;
      if (next) {
        const badge = next.querySelector("[data-next-badge]");
        // Next 15+: the badge is always there; data-error says whether there are issues.
        // Older Next: the toast/dialog only exist when there's an error.
        const hasError = badge
          ? badge.getAttribute("data-error") === "true"
          : !!next.querySelector("[data-nextjs-dialog], [data-nextjs-toast]");
        if (hasError) {
          const label = clean(next.querySelector("[data-nextjs-error-label-group], #nextjs__container_errors_label"));
          const desc = clean(next.querySelector("#nextjs__container_errors_desc, [data-nextjs-dialog-body]"));
          const total = Number(clean(next.querySelector("[data-nextjs-dialog-header-total-count], [data-issues-count]"))) || 1;
          const fallback = clean(next.querySelector("[data-nextjs-dialog], [data-nextjs-toast]"));
          return { framework: "Next.js", count: total, text: [label, desc].filter(Boolean).join(": ") || fallback };
        }
      }

      const vite = document.querySelector("vite-error-overlay")?.shadowRoot;
      if (vite) {
        const plugin = clean(vite.querySelector(".plugin"));
        let msg = clean(vite.querySelector(".message-body, .message"));
        if (plugin && msg.startsWith(plugin)) msg = msg.slice(plugin.length).trim();
        const file = clean(vite.querySelector(".file")).replace(/:\d+:\d+$/, "");
        return { framework: "Vite", count: 1, text: [plugin, msg, file && `(in ${file})`].filter(Boolean).join(" ") };
      }
      return undefined;
    })
    .catch(() => undefined);
}

type AxeNode = Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"][number]["nodes"][number];

const MAX_RULES = 5;
/** Per rule, with details. A page with more is broken in one place, and the first ones show where. */
const MAX_DETAILS = 40;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
/** The element's own text, from axe's HTML snippet. */
const textOf = (html: string) =>
  oneLine(html.replace(/<[^>]*>/g, " ").replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ENTITIES[e]!), 40);

interface ContrastData {
  fgColor: string;
  bgColor: string;
  contrastRatio: number;
  expectedContrastRatio: string;
}
const isContrast = (d: unknown): d is ContrastData => !!d && typeof d === "object" && "contrastRatio" in d && "fgColor" in d;

/**
 * One line per failing element: selector, text, and what's wrong. Color contrast gets the numbers needed to fix it
 * (without them, fixing 14 contrast failures meant working out each ratio from the CSS): `.chip "Active": #8a94a6 on #f4f6fa, 2.9:1, needs 4.5:1`.
 */
function nodeLine(n: AxeNode): string {
  const sel = oneLine(String(n.target.at(-1) ?? "?"), 80);
  const text = textOf(n.html ?? "");
  const where = `${sel}${text ? ` "${text}"` : ""}`;
  const contrast = [...n.any, ...n.all, ...n.none].map((c) => c.data as unknown).find(isContrast);
  if (contrast) {
    const ratio = Math.round(contrast.contrastRatio * 100) / 100;
    return `${where}: ${contrast.fgColor} on ${contrast.bgColor}, ${ratio}:1, needs ${contrast.expectedContrastRatio}`;
  }
  // "Fix any of the following:\n  Element has no title attribute\n  ..." → the first reason.
  const why = (n.failureSummary ?? "").split("\n").map((l) => l.trim()).find((l) => l && !/^Fix (any|all) of the following:?$/i.test(l));
  return why ? `${where}: ${oneLine(why, 100)}` : where;
}

/** Serious and critical axe violations. Framework overlays are excluded. `details`: every rule, with every element. */
export async function checkA11y(page: Page, opts: { details?: boolean } = {}): Promise<Problem[]> {
  const results = await new AxeBuilder({ page }).exclude("nextjs-portal").exclude("vite-error-overlay").analyze();
  const bad = results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .sort((a, b) => (a.impact === b.impact ? b.nodes.length - a.nodes.length : a.impact === "critical" ? -1 : 1));
  const max = opts.details ? bad.length : MAX_RULES;
  const problems = bad.slice(0, max).map((v): Problem => {
    const head = `${v.impact} ${v.id}: ${oneLine(v.help, 90)}`;
    if (opts.details) {
      const details = v.nodes.slice(0, MAX_DETAILS).map(nodeLine);
      if (v.nodes.length > MAX_DETAILS) details.push(`+${v.nodes.length - MAX_DETAILS} more`);
      return { category: "a11y", text: `${head} (${v.nodes.length}×)`, details };
    }
    const first = v.nodes[0]?.target?.[0];
    const where = first ? ` e.g. ${String(first).slice(0, 60)}` : "";
    return { category: "a11y", text: `${head} (${v.nodes.length}×${where})` };
  });
  if (bad.length > max) problems.push({ category: "a11y", text: `+${bad.length - max} more rules. Pass a11y: "details" to see them all` });
  return problems;
}

interface LayoutFindings {
  viewportWidth: number;
  scrollWidth: number;
  canScrollSideways: boolean;
  wide: { el: string; right: number }[];
  offscreen: { el: string; side: "left" | "right" }[];
  hasMetaViewport: boolean;
  /** Page-like regions (main, or half the screen tall) whose content is wider than they are. */
  inner: { el: string; content: number; box: number }[];
}

/** Sideways scrolling (of the page, or inside a page-like region), elements stranded off-screen, and (on mobile) a missing meta viewport. */
export async function checkLayout(page: Page, mobile: boolean): Promise<Problem[]> {
  const f = await page.evaluate((): LayoutFindings => {
    const html = document.documentElement;
    const body = document.body;
    const vw = html.clientWidth;
    const sw = Math.max(html.scrollWidth, body?.scrollWidth ?? 0);
    const clips = (el: Element) => !["visible"].includes(getComputedStyle(el).overflowX);
    const rootClips = ["hidden", "clip"].includes(getComputedStyle(html).overflowX) || (body && ["hidden", "clip"].includes(getComputedStyle(body).overflowX));
    const canScrollSideways = sw > vw + 1 && !rootClips;

    const describe = (el: Element) => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += `#${el.id}`;
      else if (el.classList.length) s += `.${[...el.classList].slice(0, 2).join(".")}`;
      const text = ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
      return text ? `${s} "${text}"` : s;
    };
    // Clipped by a scroll/overflow container (carousel, scroller)? Then it's off-screen on purpose.
    const clippedByContainer = (el: Element) => {
      for (let a = el.parentElement; a && a !== body && a !== html; a = a.parentElement) if (clips(a)) return true;
      return false;
    };

    const wide: (LayoutFindings["wide"][number] & { node: Element })[] = [];
    const off: (LayoutFindings["offscreen"][number] & { node: Element })[] = [];
    const limit = canScrollSideways ? sw : vw;

    for (const el of body ? body.querySelectorAll("*") : []) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|NEXTJS-PORTAL|VITE-ERROR-OVERLAY)$/.test(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue; // includes screen-reader-only text
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.position === "fixed") continue; // fixed = drawers/menus
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      if (clippedByContainer(el)) continue;
      const left = r.left + scrollX;
      const right = r.right + scrollX;
      if (canScrollSideways && right > vw + 1) wide.push({ el: describe(el), right: Math.round(right), node: el });
      if (right <= 0 || left >= limit) off.push({ el: describe(el), side: right <= 0 ? "left" : "right", node: el });
    }
    // Report the outermost culprit, not each of its children.
    const outermost = <T extends { node: Element }>(list: T[]) => list.filter((x) => !list.some((y) => y !== x && y.node.contains(x.node)));

    // App shells scroll inside an element (main), not the page, so the page check above never sees it go too wide.
    // Count only regions that act as the page (main, or half the screen tall), and leave out deliberate side scrollers:
    // a wide table or code block, or a scroll-snap carousel.
    const inner: (LayoutFindings["inner"][number] & { node: Element })[] = [];
    for (const el of body ? body.querySelectorAll("*") : []) {
      const style = getComputedStyle(el);
      if (style.overflowX === "visible" || style.visibility === "hidden") continue;
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      const r = el.getBoundingClientRect();
      const pageLike = el.matches('main, [role="main"]') || r.height >= innerHeight / 2;
      if (!pageLike || r.width <= 1 || style.scrollSnapType !== "none") continue;
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      // A table that scrolls inside its own wrapper doesn't make this one wide: only count those whose nearest scroller is `el`.
      const nearestScroller = (t: Element) => {
        let a = t.parentElement;
        while (a && a !== el && getComputedStyle(a).overflowX === "visible") a = a.parentElement;
        return a;
      };
      const wideOnPurpose = [...el.querySelectorAll("table, pre")].some((t) => nearestScroller(t) === el && t.getBoundingClientRect().width > el.clientWidth + 1);
      if (wideOnPurpose) continue;
      inner.push({ el: describe(el).replace(/ ".*$/, ""), content: el.scrollWidth, box: el.clientWidth, node: el });
    }

    return {
      viewportWidth: vw,
      scrollWidth: sw,
      canScrollSideways,
      wide: outermost(wide)
        .sort((a, b) => b.right - a.right)
        .slice(0, 3)
        .map(({ el, right }) => ({ el, right })),
      offscreen: outermost(off)
        .slice(0, 3)
        .map(({ el, side }) => ({ el, side })),
      hasMetaViewport: !!document.querySelector('meta[name="viewport"]'),
      inner: outermost(inner)
        .slice(0, 3)
        .map(({ el, content, box }) => ({ el, content, box })),
    };
  });

  const problems: Problem[] = [];
  if (f.canScrollSideways) {
    const culprits = f.wide.map((w) => `${w.el} (right edge ${w.right}px)`).join(", ");
    problems.push({
      category: "layout",
      text: `scrolls sideways: content is ${f.scrollWidth}px wide in a ${f.viewportWidth}px viewport${culprits ? `. Widest: ${culprits}` : ""}`,
    });
  }
  for (const i of f.inner) {
    problems.push({ category: "layout", text: `scrolls sideways inside ${i.el}: content is ${i.content}px wide in a ${i.box}px box, so part of it is cut off` });
  }
  for (const o of f.offscreen) {
    problems.push({ category: "layout", text: `off-screen to the ${o.side}, can't be reached: ${o.el}` });
  }
  if (mobile && !f.hasMetaViewport) {
    problems.push({ category: "layout", text: 'no <meta name="viewport">: phones show a zoomed-out desktop page' });
  }
  return problems;
}
