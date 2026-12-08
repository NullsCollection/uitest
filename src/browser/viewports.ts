import { devices, type BrowserContextOptions } from "playwright";
import { viewportsOf } from "../config/defaults.js";
import { ConfigError } from "../config/errors.js";
import type { UitestConfig, Viewport } from "../config/types.js";

export type Engine = "chromium" | "firefox" | "webkit";

/** Built-in viewports you can ask for by name without adding them to the config. */
export const PRESET_VIEWPORTS: Record<string, Viewport> = {
  tablet: { width: 820, height: 1180, mobile: true },
};

export interface NamedViewport extends Viewport {
  name: string;
}

/** A viewport by name: the config's (merged over defaults), then presets. */
export function resolveViewport(config: UitestConfig, name: string): NamedViewport {
  const all = { ...PRESET_VIEWPORTS, ...viewportsOf(config) };
  const vp = all[name];
  if (!vp) throw new ConfigError(`unknown viewport "${name}" (have: ${Object.keys(all).join(", ")})`);
  return { name, ...vp };
}

/** Mobile user agent that matches the engine, so sites don't see e.g. "iPhone" on Chromium. */
function mobileUserAgent(engine: Engine, width: number): string {
  const tablet = width >= 768;
  if (engine === "webkit") return devices[tablet ? "iPad Pro 11" : "iPhone 15"]!.userAgent;
  if (engine === "firefox") {
    const ua = devices["Desktop Firefox"]!.userAgent;
    const rv = /rv:([\d.]+)/.exec(ua)?.[1] ?? "120.0";
    return `Mozilla/5.0 (Android 14; ${tablet ? "Tablet" : "Mobile"}; rv:${rv}) Gecko/${rv} Firefox/${rv}`;
  }
  return devices[tablet ? "Galaxy Tab S4" : "Pixel 7"]!.userAgent;
}

/**
 * Context options for a viewport. Always 1× pixel density (screenshots stay small and comparable).
 * Mobile = touch + mobile UA + isMobile (meta viewport honoured). Firefox has no isMobile, so it gets touch + UA only.
 */
export function contextOptionsFor(vp: Viewport, engine: Engine): BrowserContextOptions {
  const base: BrowserContextOptions = {
    viewport: { width: vp.width, height: vp.height },
    screen: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    colorScheme: "light",
    locale: "en-US",
    serviceWorkers: "block", // a service worker's cache makes loads differ run to run
  };
  if (!vp.mobile) return base;
  return {
    ...base,
    hasTouch: true,
    userAgent: mobileUserAgent(engine, vp.width),
    ...(engine === "firefox" ? {} : { isMobile: true }),
  };
}
