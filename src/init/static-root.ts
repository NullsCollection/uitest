import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", ".uitest", "coverage", ".turbo", ".vercel"]);
const MAX_FILES = 500;

// src="../x", href='../x', url(../x). Only `../` refs can leave the folder: a file inside it can't climb out with `./` or a bare name.
const REF_RE = /\b(?:src|href|poster)\s*=\s*["'](\.\.\/[^"'#?]*)|url\(\s*["']?(\.\.\/[^"')#?]*)/g;

const posix = (p: string) => p.split(sep).join("/");

function pageFiles(dir: string, out: string[]) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= MAX_FILES) return;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) pageFiles(join(dir, e.name), out);
    } else if (/\.(html|css)$/i.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
}

const inside = (folder: string, file: string) => file === folder || file.startsWith(folder + sep);

export interface StaticRoot {
  /** Folder to serve, relative to the app folder (the config's folder), with `/` ("../.."). */
  serveDir: string;
  /** Where the pages sit under it, as a URL path ("/prototype/ui"). */
  routePrefix: string;
  /** A ref that climbs out, as written in the page (for the init note). */
  example: string;
}

/**
 * Pages that load files from above their folder (`../../public/logo.svg`) 404 when only that folder is served.
 * Finds the nearest folder that holds the pages and every such file that exists. Undefined when nothing climbs out
 * (or it would mean serving a whole drive).
 */
export function findStaticRoot(appDir: string, staticDir = "."): StaticRoot | undefined {
  const pages = resolve(appDir, staticDir);
  const files: string[] = [];
  pageFiles(pages, files);
  let root = pages;
  let example: string | undefined;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(REF_RE)) {
      const ref = m[1] ?? m[2]!;
      let target: string;
      try {
        target = resolve(dirname(file), decodeURI(ref));
      } catch {
        continue; // bad %-escape
      }
      if (inside(pages, target) || !existsSync(target)) continue; // a missing file is a real 404, not ours to fix
      while (!inside(root, target)) {
        const up = dirname(root);
        if (up === root) return undefined;
        root = up;
      }
      example ??= ref;
    }
  }
  if (root === pages || !example || dirname(root) === root) return undefined;
  return { serveDir: posix(relative(resolve(appDir), root)), routePrefix: `/${posix(relative(root, pages))}`, example };
}
