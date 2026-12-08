import type { AppType, RouteConfig, UitestConfig, Viewport } from "./types.js";

export const DEFAULT_VIEWPORTS: Record<string, Viewport> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844, mobile: true },
};

export const DEFAULT_PORTS: Record<AppType, number> = { next: 3000, vite: 5173, static: 4173 };

export const DEFAULT_TIMEOUT_MS = 60_000;

export function viewportsOf(config: UitestConfig): Record<string, Viewport> {
  return { ...DEFAULT_VIEWPORTS, ...config.viewports };
}

export function routesOf(config: UitestConfig): RouteConfig[] {
  return (config.routes ?? []).map((r) => (typeof r === "string" ? { path: r } : r));
}

/** `/users/[id]` and `/blog/[...slug]` style segments. */
export function dynamicSegments(path: string): string[] {
  return [...path.matchAll(/\[(?:\.\.\.)?([^\]]+)\]/g)].map((m) => m[1]!.replace(/^\[\.\.\./, ""));
}
