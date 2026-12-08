import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { stateDir } from "./config/paths.js";

/**
 * Where `{ env: "NAME" }` values come from, first match wins:
 * 1. a real env var (the MCP server's environment, e.g. `setx`)
 * 2. `<stateDir>/env` (or `<stateDir>/.env`): uitest's own file (`.uitest/env`, or `.git/uitest/.../env` in work mode)
 * 3. the project's `.env.local`, then `.env`
 * Files are read on every call, so an edit applies right away. A file git would commit is skipped (never read a secret from a
 * file that can leak through git). Values aren't masked here: the caller masks the ones it uses (`rememberSecret`).
 */
export interface EnvLookup {
  get(name: string): string | undefined;
  /** Where values can come from, for "isn't set" messages: files read and files skipped (and why). */
  sources(): string;
}

export const processEnv: EnvLookup = {
  get: (name) => process.env[name],
  sources: () => "env vars",
};

/** `KEY=value` lines. `export ` prefix, quotes, `#` comments (whole line, or after an unquoted value) are handled. */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) {
      value = value.slice(1, value.lastIndexOf(quote));
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out.set(m[1]!, value);
  }
  return out;
}

const IGNORE_CACHE_MS = 5000;
const ignoreCache = new Map<string, { at: number; committable: boolean }>();

/** Would git commit this file (tracked, or not ignored)? Outside a repo, or if git can't tell: no. */
function committable(file: string): boolean {
  const hit = ignoreCache.get(file);
  if (hit && Date.now() - hit.at < IGNORE_CACHE_MS) return hit.committable;
  // check-ignore: 0 = ignored, 1 = not ignored (tracked files count as not ignored), 128 = not a repo / error.
  const r = spawnSync("git", ["check-ignore", "-q", basename(file)], { cwd: dirname(file), stdio: "ignore", windowsHide: true });
  const result = r.status === 1;
  ignoreCache.set(file, { at: Date.now(), committable: result });
  return result;
}

/** The env for a project's call: real env vars, then its env files. */
export function envFor(root: string): EnvLookup {
  // `.env` in the state folder too: it's the natural guess for uitest's own file.
  const files = [join(stateDir(root), "env"), join(stateDir(root), ".env"), join(root, ".env.local"), join(root, ".env")];
  const read: { file: string; values: Map<string, string> }[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    if (committable(file)) {
      skipped.push(relative(root, file).split("\\").join("/"));
      continue;
    }
    try {
      read.push({ file, values: parseEnvFile(readFileSync(file, "utf8")) });
    } catch {
      /* unreadable: same as missing */
    }
  }
  return {
    get(name) {
      if (process.env[name] !== undefined) return process.env[name];
      for (const f of read) if (f.values.has(name)) return f.values.get(name);
      return undefined;
    },
    sources() {
      const names = ["env vars", ...read.map((f) => relative(root, f.file).split("\\").join("/"))];
      const skip = skipped.length ? `; skipped ${skipped.join(", ")}: git would commit ${skipped.length > 1 ? "them" : "it"}` : "";
      return `looked in ${names.join(", ")}${skip}`;
    },
  };
}

/** One line for "isn't set" errors: where to put it. */
export function whereToSet(root: string, env: EnvLookup, names: string[]): string {
  const file = relative(root, join(stateDir(root), "env")).split("\\").join("/");
  const lines = names.map((n) => `${n}=...`).join(" and ");
  return `Add ${lines} to ${file} (read on every call, never committed), or to a git-ignored .env.local / .env (${env.sources()})`;
}
