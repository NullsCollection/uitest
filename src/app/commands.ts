import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ConfigError } from "../config/errors.js";
import type { AppConfig } from "../config/types.js";

export interface LaunchSpec {
  /** Executable, or the full command line when `shell` is true. */
  command: string;
  args: string[];
  shell: boolean;
  /** Human-readable, for reports. */
  display: string;
}

/** Find `node_modules/<pkg>` walking up from `dir` (handles hoisted monorepo installs). */
function findPackageDir(pkg: string, dir: string): string | undefined {
  let d = resolve(dir);
  for (;;) {
    const candidate = join(d, "node_modules", pkg);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(d);
    if (parent === d) return undefined;
    d = parent;
  }
}

/** Absolute path of a package's JS bin file, e.g. next → node_modules/next/dist/bin/next. */
export function findBin(pkg: string, dir: string, binName = pkg): string | undefined {
  const pkgDir = findPackageDir(pkg, dir);
  if (!pkgDir) return undefined;
  const meta = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
  const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.[binName];
  if (!rel) return undefined;
  const bin = resolve(pkgDir, rel);
  return existsSync(bin) ? bin : undefined;
}

/**
 * How to start a next/vite dev server on `port`.
 * Runs the package's JS bin with this Node directly — no shell, no .cmd wrappers, one clean process tree.
 */
export function launchSpec(app: AppConfig, cwd: string, port: number): LaunchSpec {
  if (app.command) {
    return { command: app.command, args: [], shell: true, display: app.command };
  }
  if (app.type === "static") throw new Error("static apps don't spawn a process");

  const pkg = app.type; // "next" | "vite"
  const bin = findBin(pkg, cwd);
  if (!bin) {
    throw new ConfigError(`${pkg} isn't installed in ${cwd} (no node_modules/${pkg}). Run your package manager's install first.`);
  }
  const args = app.type === "next" ? ["dev", "--port", String(port)] : ["--port", String(port), "--strictPort"];
  return { command: process.execPath, args: [bin, ...args], shell: false, display: `${pkg} ${args.join(" ")}` };
}
