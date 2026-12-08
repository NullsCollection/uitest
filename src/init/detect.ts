import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppType } from "../config/types.js";
import { findStaticRoot, type StaticRoot } from "./static-root.js";

export interface DetectedApp {
  type: AppType;
  /** "Next.js (App Router)", "Vite", "static HTML", … */
  label: string;
  /** Next: `app/` and/or `pages/` folders (absolute). */
  nextDirs: { router: "app" | "pages"; dir: string }[];
  /** Port from the dev script (`-p 3001`, `--port 3001`), if there is one. */
  port?: number;
  /** Static: folder with the HTML, relative to the app ("." or "public"). */
  staticDir?: string;
  /** Static: pages load files from above `staticDir`, so a parent folder gets served instead. */
  staticRoot?: StaticRoot;
}

export type Detection = { ok: true; app: DetectedApp } | { ok: false; why: string };

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  workspaces?: unknown;
}

function readPackage(dir: string): PackageJson | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  } catch {
    return undefined;
  }
}

const hasHtml = (dir: string) => {
  try {
    return readdirSync(dir).some((f) => f.toLowerCase().endsWith(".html"));
  } catch {
    return false;
  }
};

/** Which kind of app lives in `dir`: Next (App/Pages Router), Vite, or a folder of static HTML. */
export function detectApp(dir: string): Detection {
  const pkg = readPackage(dir);
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const dev = pkg?.scripts?.dev ?? "";
  const port = Number(/(?:--port|-p)[\s=]+(\d{2,5})\b/.exec(dev)?.[1]) || undefined;

  if (deps.next) {
    const nextDirs: DetectedApp["nextDirs"] = [];
    for (const router of ["app", "pages"] as const) {
      for (const base of [router, join("src", router)]) {
        const d = join(dir, base);
        if (existsSync(d)) nextDirs.push({ router, dir: d });
      }
    }
    const routers = [...new Set(nextDirs.map((d) => (d.router === "app" ? "App Router" : "Pages Router")))];
    const label = `Next.js${routers.length ? ` (${routers.join(" + ")})` : ""}`;
    return { ok: true, app: { type: "next", label, nextDirs, ...(port ? { port } : {}) } };
  }

  const viteConfig = ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"].some((f) => existsSync(join(dir, f)));
  if (deps.vite || viteConfig) return { ok: true, app: { type: "vite", label: "Vite", nextDirs: [], ...(port ? { port } : {}) } };

  // Plain HTML: in this folder, or in public/ when there's no build tool.
  for (const staticDir of [".", "public"]) {
    if (hasHtml(join(dir, staticDir))) {
      const staticRoot = findStaticRoot(dir, staticDir);
      return { ok: true, app: { type: "static", label: "static HTML", nextDirs: [], staticDir, ...(staticRoot ? { staticRoot } : {}) } };
    }
  }

  const workspace = pkg?.workspaces !== undefined || existsSync(join(dir, "pnpm-workspace.yaml")) || existsSync(join(dir, "turbo.json"));
  if (workspace) {
    return { ok: false, why: 'this looks like a monorepo root. Run init_project for one app: project: "apps/web" (its folder)' };
  }
  return { ok: false, why: "no next or vite in package.json and no .html files here. Pass project: the app's folder" };
}
