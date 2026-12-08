import type { Page } from "playwright";

/** A literal value, or `{ env: "NAME" }` to read it from an env var at run time (never logged). */
export type Value = string | { env: string };

/**
 * How to find an element. Use exactly one of `role`, `label`, `testId`, `text`, `placeholder`
 * or `css`. Prefer role/label/testId — `css` is an escape hatch.
 */
export interface Target {
  /** ARIA role, e.g. "button", "link", "textbox", "heading". */
  role?: string;
  /** Accessible name, used with `role`. */
  name?: string | RegExp;
  /** Heading level 1–6, used with `role: "heading"`. */
  level?: number;
  /** Exact match for `name` / `label` / `text`. Default false (substring, case-insensitive). */
  exact?: boolean;
  label?: string;
  testId?: string;
  text?: string;
  placeholder?: string;
  css?: string;
  /** Pick the nth match (0-based) when there are several. */
  nth?: number;
}

export interface StepContext {
  page: Page;
  baseURL: string;
}

export type ExpectState = "visible" | "hidden" | "enabled" | "disabled" | "checked";

/** Keys to set before the next page loads. `null` removes a key. */
export interface StorageValues {
  /** `localStorage` keys. */
  local?: Record<string, string | null>;
  /** `sessionStorage` keys. */
  session?: Record<string, string | null>;
}

/**
 * Things that make a page look different on every load, pinned down so `check_page` screenshots come out the
 * same each time. Only `check_page` uses these: steps and logins keep the real clock, so timers and
 * session expiry behave as they do for a user.
 */
/**
 * `visual_diff` settings: compare full-page screenshots with saved baselines. Set at the top level for every route,
 * or on a route (a route's settings win, field by field). The page's `stable` settings (clock, seed, masks) apply too.
 */
export interface VisualConfig {
  /** Viewports to compare. Default ["desktop"]: add "mobile" for pages where the phone layout matters. */
  viewports?: string[];
  /** Percent of pixels that may differ before it counts as a change. Default 0: any changed pixel counts. */
  threshold?: number;
}

export interface StableConfig {
  /**
   * Freeze the page's clock here: `Date.now()` and `new Date()` always give this time (timers still run).
   * An ISO date, best with an offset: "2026-01-15T10:00:00Z". Keep it close to today if the app checks
   * a login's expiry in the browser, or the session can look expired.
   */
  clock?: string;
  /** Seed `Math.random`, so it gives the same numbers on every load. `crypto` randomness is left alone. */
  seed?: number;
  /** CSS selectors for areas that can't be made steady (a live ticker, an ad, a map). Painted over in screenshots. */
  mask?: string[];
}

export type Step =
  | {
      /** Use `{ env: "NAME" }` for a URL with a token in it. It's hidden in reports, even once it's the page's URL. */
      action: "goto";
      url: Value;
    }
  /** The browser's Back / Forward buttons. */
  | { action: "back" }
  | { action: "forward" }
  /**
   * Set `localStorage` / `sessionStorage` for the app, e.g. a theme the app reads on load. Put it before the
   * `goto` that should see it. It stays set for the rest of the session, like in a real browser.
   */
  | ({ action: "storage" } & StorageValues)
  | { action: "click"; target: Target }
  | { action: "fill"; target: Target; value: Value }
  | { action: "select"; target: Target; value: string | string[] }
  | { action: "press"; key: string; target?: Target }
  | {
      /**
       * `to` or `y` alone: scroll the page. `target` alone: bring that element into view.
       * `target` with `to` or `y`: scroll inside that element.
       */
      action: "scroll";
      to?: "top" | "bottom";
      y?: number;
      target?: Target;
    }
  | {
      action: "expect";
      target?: Target;
      state?: ExpectState;
      text?: string;
      count?: number;
      /**
       * true: at least part of the target is inside the viewport. false: none of it is. Something can still be painted
       * over it: use `uncovered` for that. Needs a target.
       */
      inViewport?: boolean;
      /**
       * true: the target itself is on top at the center of its visible part, so a user can see and tap it. false:
       * something else is (a drawer, a modal), or it's off-screen. Needs a target.
       */
      uncovered?: boolean;
      /** Scroll position in px (1px of leeway): the page's, or the target's when there is one. */
      scrollY?: number;
      /** URL or path. `*` = anything but `/`, `**` = anything (`**` then `/app` also matches `/app`). A trailing `/` is optional. */
      url?: string | RegExp;
      title?: string | RegExp;
    }
  | { action: "wait"; ms?: number; target?: Target; url?: string | RegExp; networkIdle?: boolean }
  | { action: "fn"; name?: string; run: (ctx: StepContext) => unknown | Promise<unknown> };

export type AppType = "next" | "vite" | "static";

export interface AppConfig {
  /** `next` runs `next dev`, `vite` runs `vite`, `static` serves a folder with a built-in server. */
  type: AppType;
  /** Port to run on. Defaults: next 3000, vite 5173, static 4173. */
  port?: number;
  /** Override the dev command (e.g. "pnpm dev"). The port is passed via PORT env and flags where possible. */
  command?: string;
  /** Folder to run in (next/vite) or serve (static). Relative to the config file. Default: the config's folder. */
  dir?: string;
  /** Path to poll until the app responds. Default "/". */
  readyPath?: string;
  /** How long to wait for the app to respond, in ms. Default 60000. */
  timeout?: number;
  /** Extra env vars for the dev server. */
  env?: Record<string, string>;
  /** Next.js: routes to request once after start so the first real check isn't slowed by compiling. */
  warmup?: string[];
}

export interface Viewport {
  width: number;
  height: number;
  /** Emulate a phone: touch, mobile user agent. */
  mobile?: boolean;
}

export interface RouteConfig {
  path: string;
  /** Role to log in as before visiting. */
  role?: string;
  /** Sample values for dynamic segments, e.g. `{ id: "1" }` for `/users/[id]`. */
  params?: Record<string, string>;
  /** `localStorage` / `sessionStorage` keys `check_page` sets before loading this route, then puts back. */
  storage?: StorageValues;
  /** For this route: `clock` and `seed` replace the top-level `stable` ones, `mask` adds to them. */
  stable?: StableConfig;
  /** `visual_diff` settings for this route. They win over the top-level `visual`, field by field. */
  visual?: VisualConfig;
}

export interface RoleConfig {
  /** Login steps. Leave out for a guest role (no login). Use `{ env: "NAME" }` for passwords. */
  steps?: Step[];
  /**
   * The login page. Landing here when you asked for another page means the session expired
   * (uitest logs in again once and retries). Default: the first `goto` in `steps`, else "/login".
   */
  loginPath?: string;
  /** A page only this role can see. `login_as` opens it to check a saved login still works. Default: where the login steps end. */
  home?: string;
}

/** HTTP Basic Auth for the whole app (the browser's username/password popup). Sent only to the app's own origin. */
export interface BasicAuthConfig {
  username: Value;
  password: Value;
}

export type FlowConfig =
  | Step[]
  | {
      role?: string;
      /** Leave animations and smooth scrolling on, to test them. Default false: motion is off so runs are steady. */
      motion?: boolean;
      /**
       * false: when a page bounces to the login page, don't log in again and re-run. For testing what a user with a dead
       * session sees. Default true.
       */
      relogin?: boolean;
      steps: Step[];
    };

export interface UitestConfig {
  /** Display name. Default: the folder name. */
  name?: string;
  /** Work mode: nothing gets committed. `init_project` puts this file and saved data in the git folder. */
  local?: boolean;
  app?: AppConfig;
  /** Default "chromium". Visual diffs are Chromium only. */
  browser?: "chromium" | "firefox" | "webkit";
  /** Open a visible, slowed-down browser by default (tools can override per call). Default false. */
  watch?: boolean;
  /**
   * Named viewports. Defaults: desktop 1280x800, mobile 390x844. Yours are merged on top.
   * `tablet` (820x1180, touch) is always available by name without adding it here.
   */
  viewports?: Record<string, Viewport>;
  routes?: (string | RouteConfig)[];
  /** Frozen clock, seeded random numbers and masks for every `check_page`. A route's `stable` goes on top. */
  stable?: StableConfig;
  /** `visual_diff` settings for every route. A route's `visual` goes on top. */
  visual?: VisualConfig;
  /** Named logins. `guest` (no login) always exists and can't have steps. */
  roles?: Record<string, RoleConfig>;
  /** For sites behind HTTP Basic Auth. Applies to every role, before any form login. */
  basicAuth?: BasicAuthConfig;
  flows?: Record<string, FlowConfig>;
  /** Monorepo root: app name → folder (relative to this file). Each folder has its own uitest.config.ts. */
  apps?: Record<string, string>;
}
