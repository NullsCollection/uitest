import type { BrowserContext, Page } from "playwright";
import type { RouteConfig, StableConfig, UitestConfig } from "../config/types.js";

/** The part of `stable` a browser context is built with. A context can't drop these again, so they pick the session. */
export interface StableContext {
  clock?: string;
  seed?: number;
}

/** The top-level `stable` with the route's on top: `clock` and `seed` replace, `mask` adds. Undefined when nothing is set. */
export function stableFor(config: UitestConfig, route: RouteConfig | undefined): StableConfig | undefined {
  const base = config.stable;
  const own = route?.stable;
  const clock = own?.clock ?? base?.clock;
  const seed = own?.seed ?? base?.seed;
  const mask = [...new Set([...(base?.mask ?? []), ...(own?.mask ?? [])])];
  if (clock === undefined && seed === undefined && !mask.length) return undefined;
  return { ...(clock !== undefined ? { clock } : {}), ...(seed !== undefined ? { seed } : {}), ...(mask.length ? { mask } : {}) };
}

export function stableContextOf(stable: StableConfig | undefined): StableContext | undefined {
  if (stable?.clock === undefined && stable?.seed === undefined) return undefined;
  return { ...(stable.clock !== undefined ? { clock: stable.clock } : {}), ...(stable.seed !== undefined ? { seed: stable.seed } : {}) };
}

/**
 * `Math.random` from a seed (mulberry32), restarted on every page load, so each load gets the same numbers.
 * `crypto` is left alone: apps use it for ids and tokens that have to stay unique.
 */
export const seedScript = (seed: number) => `(() => {
  let a = ${seed >>> 0};
  Math.random = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();`;

/** Set a new context up with the frozen clock and the seed. Neither can be taken off again. */
export async function installStable(context: BrowserContext, stable: StableContext): Promise<void> {
  // Fixed time, not a paused clock: `Date` stands still while timers keep running, so the app still works.
  if (stable.clock !== undefined) await context.clock.setFixedTime(new Date(stable.clock));
  if (stable.seed !== undefined) await context.addInitScript({ content: seedScript(stable.seed) });
}

export interface Masks {
  /** Selectors that match something on the page. */
  selectors: string[];
  /** One line per selector that can't be used, for the report. */
  notes: string[];
}

/** Which mask selectors are on this page. One that matches nothing is worth a note: a typo hides nothing. */
export async function findMasks(page: Page, selectors: string[]): Promise<Masks> {
  const out: Masks = { selectors: [], notes: [] };
  for (const selector of selectors) {
    try {
      if ((await page.locator(selector).count()) > 0) out.selectors.push(selector);
      else out.notes.push(`mask "${selector}" matches nothing on this page`);
    } catch {
      out.notes.push(`mask "${selector}" isn't a selector the browser understands`);
    }
  }
  return out;
}

/**
 * CSS for the screenshot only. Painting over a masked element's box isn't enough: text can bleed a pixel outside
 * its box (antialiasing), and a shadow or an outline goes further. Hiding what's inside leaves nothing to bleed.
 * The box keeps its size, so the layout doesn't move.
 */
export function maskStyle(selectors: string[]): string {
  const hide = "visibility: hidden !important; box-shadow: none !important; outline: none !important; text-shadow: none !important;";
  return selectors.map((s) => `${s}, ${s} * { ${hide} }`).join("\n");
}

/** `clock 2026-01-15T10:00:00Z · seed 7 · 2 masks`. */
export function describeStable(stable: StableConfig): string {
  const n = stable.mask?.length ?? 0;
  return [
    ...(stable.clock !== undefined ? [`clock ${stable.clock}`] : []),
    ...(stable.seed !== undefined ? [`seed ${stable.seed}`] : []),
    ...(n ? [`${n} mask${n === 1 ? "" : "s"}`] : []),
  ].join(" · ");
}
