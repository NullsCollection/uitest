import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { extname, join, relative } from "node:path";
import { dynamicSegments } from "../config/defaults.js";
import type { DetectedApp } from "./detect.js";
import { findRouters, type Source } from "./react-router.js";

export const MAX_ROUTES = 60;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", ".uitest", "coverage", ".turbo", ".vercel"]);

function list(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Route paths for the app, "/" first, then sorted. Dynamic ones use `[name]` segments.
 * `warnings`: routes we couldn't be sure about, in a form to show the user.
 */
export function scanRoutes(root: string, app: DetectedApp): { routes: string[]; warnings: string[] } {
  const found = new Set<string>();
  const warnings: string[] = [];
  if (app.type === "next") {
    for (const { router, dir } of app.nextDirs) (router === "app" ? appRouter : pagesRouter)(dir, [], found);
  } else if (app.type === "static") {
    // Served from a parent folder: routes start with where the pages sit under it.
    const prefix = app.staticRoot?.routePrefix.split("/").filter(Boolean) ?? [];
    staticFiles(join(root, app.staticDir ?? "."), prefix, found, prefix.length > 0);
  } else {
    viteLinks(root, found, warnings);
  }
  return { routes: [...found].sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b))), warnings };
}

const toPath = (segments: string[]) => `/${segments.filter(Boolean).join("/")}`;

/** `[[...slug]]` is optional: the base path works without a value, so use that. */
const optionalCatchAll = (s: string) => /^\[\[\.\.\.[^\]]+\]\]$/.test(s);

// ---------- Next App Router: app/**/page.tsx ----------

function appRouter(dir: string, segments: string[], out: Set<string>) {
  const entries = list(dir);
  if (entries.some((e) => e.isFile() && /^page\.(tsx|ts|jsx|js|mdx|md)$/.test(e.name))) out.add(toPath(segments));
  for (const e of entries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
    const n = e.name;
    if (n.startsWith("_")) continue; // private folder
    if (n.startsWith("@")) continue; // parallel route slot: renders inside its parent's URL
    if (/^\(\.{1,3}\)/.test(n)) continue; // intercepting route
    const isGroup = /^\(.+\)$/.test(n); // route group: not part of the URL
    appRouter(join(dir, n), isGroup || optionalCatchAll(n) ? segments : [...segments, n], out);
  }
}

// ---------- Next Pages Router: pages/**/*.tsx ----------

function pagesRouter(dir: string, segments: string[], out: Set<string>) {
  for (const e of list(dir)) {
    const n = e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(n) || n.startsWith("_") || (segments.length === 0 && n === "api")) continue;
      pagesRouter(join(dir, n), optionalCatchAll(n) ? segments : [...segments, n], out);
    } else if (/\.(tsx|ts|jsx|js|mdx)$/.test(n) && !n.endsWith(".d.ts")) {
      const base = n.replace(/\.(tsx|ts|jsx|js|mdx)$/, "");
      if (base.startsWith("_") || ((base === "404" || base === "500") && segments.length === 0)) continue;
      if (/\.(test|spec|stories)$/.test(base)) continue;
      out.add(toPath(base === "index" || optionalCatchAll(base) ? segments : [...segments, base]));
    }
  }
}

// ---------- static: every .html file ----------

/** `indexSlash`: index pages get a trailing `/` (`/prototype/ui/`), so their relative links resolve inside their folder. */
function staticFiles(dir: string, segments: string[], out: Set<string>, indexSlash = false) {
  for (const e of list(dir)) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) staticFiles(join(dir, e.name), [...segments, e.name], out, indexSlash);
    } else if (e.name.toLowerCase().endsWith(".html")) {
      const base = e.name.slice(0, -5);
      // The built-in server maps /about → about.html and /docs → docs/index.html.
      const index = base.toLowerCase() === "index";
      const path = toPath(index ? segments : [...segments, base]);
      out.add(index && indexSlash && path !== "/" ? `${path}/` : path);
    }
  }
}

// ---------- Vite: links and router paths in the source ----------

const SOURCE_EXT = new Set([".html", ".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"]);
// href="/x", to="/x", to={"/x"}, path: "/x", path="/x", navigate("/x")
const LINK_RE = /\b(?:href|to|path)\s*[=:]\s*\{?\s*["'`](\/[^"'`\s]*)["'`]|\bnavigate\(\s*["'`](\/[^"'`\s]*)["'`]/g;

const pathsIn = (text: string) => [...text.matchAll(LINK_RE)].flatMap((m) => cleanLink(m[1] ?? m[2]!) ?? []);

const under = (prefix: string, path: string) => (path === "/" ? prefix || "/" : prefix + path);

function skippedNote(count: number, file: string, basename: string) {
  return `skipped ${count} route${count === 1 ? "" : "s"} in ${file}: the router's basename is ${basename}, which can't be worked out here. Add them to the config with the right prefix`;
}

/** Router paths in the source. A path only counts as written when no router basename changes it. */
function viteLinks(root: string, out: Set<string>, warnings: string[]) {
  const sources = viteSources(root);
  const shown = (file: string) => relative(root, file).split("\\").join("/");
  const routers = findRouters(sources, root);
  const based = routers.filter((r) => r.prefix !== "");

  if (!based.length) {
    out.add("/");
    for (const s of sources) for (const p of pathsIn(s.text)) out.add(p);
    return;
  }

  // One router: the whole app sits under its basename, and links are relative to it too.
  if (routers.length === 1) {
    const { prefix, raw, at } = based[0]!;
    const paths = new Set(sources.flatMap((s) => pathsIn(s.text)));
    if (prefix === undefined) {
      out.add("/");
      paths.delete("/");
      if (paths.size) warnings.push(skippedNote(paths.size, shown(at), raw!));
      return;
    }
    out.add(under(prefix, "/"));
    for (const p of paths) out.add(under(prefix, p));
    return;
  }

  // Several routers (picked at runtime): each route file belongs to its own router. A link elsewhere can't be tied
  // to a router, so a bare path that a basename router owns only stays if a plain router declares it as well.
  const owner = new Map(based.flatMap((r) => (r.routesFile ? [[r.routesFile, r] as const] : [])));
  const plainFiles = new Set(routers.flatMap((r) => (r.prefix === "" && r.routesFile ? [r.routesFile] : [])));
  const moved = new Set<string>();
  const declared = new Set<string>();
  const rest = new Set<string>();
  out.add("/");
  for (const s of sources) {
    const router = owner.get(s.file);
    const paths = pathsIn(s.text);
    if (router && router.prefix === undefined) warnings.push(skippedNote(paths.length, shown(s.file), router.raw!));
    for (const p of paths) {
      if (router) {
        moved.add(p);
        if (router.prefix !== undefined) out.add(under(router.prefix, p));
      } else {
        rest.add(p);
        if (plainFiles.has(s.file)) declared.add(p);
      }
    }
  }
  for (const p of rest) if (!moved.has(p) || declared.has(p)) out.add(p);
  for (const r of based) {
    if (!r.routesFile) warnings.push(`a router in ${shown(r.at)} has basename ${r.prefix ?? r.raw}, but its routes couldn't be found, so some routes here may need that prefix`);
  }
}

function viteSources(root: string): Source[] {
  const files = [join(root, "index.html")];
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    for (const e of list(dir)) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(join(dir, e.name), depth + 1);
      else if (e.isFile() && SOURCE_EXT.has(extname(e.name)) && !/\.(test|spec|stories)\./.test(e.name)) files.push(join(dir, e.name));
    }
  };
  walk(join(root, "src"), 0);
  return files.flatMap((file) => {
    try {
      return [{ file, text: readFileSync(file, "utf8") }];
    } catch {
      return [];
    }
  });
}

/** `/users/:id?tab=1#x` → `/users/[id]`. Assets, protocol-relative and `*` paths are dropped. */
function cleanLink(raw: string): string | undefined {
  if (raw.startsWith("//")) return undefined;
  let p = raw.split(/[?#]/)[0]!;
  if (p.includes("*") || p.includes("${")) return undefined;
  const ext = extname(p).toLowerCase();
  if (ext && ext !== ".html") return undefined; // /logo.svg, /main.tsx, …
  if (ext === ".html") p = p.slice(0, -5).replace(/\/index$/, "/");
  p = p.replace(/:([A-Za-z_]\w*)\??/g, "[$1]");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}

/** The routes that need sample values before check_page can visit them. */
export const needsParams = (routes: string[]) => routes.filter((r) => dynamicSegments(r).length > 0);

const LOGIN_RE = /^\/(?:auth\/|account\/)?(?:login|log-in|signin|sign-in)$/i;
export const findLoginPage = (routes: string[]) => routes.find((r) => LOGIN_RE.test(r));
