import { existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { envFor } from "../env.js";
import { rememberConfigSecrets } from "../secrets.js";
import { ConfigError, formatZodError } from "./errors.js";
import { workConfig } from "./paths.js";
import { configSchema, type ParsedConfig } from "./schema.js";

export const CONFIG_FILES = ["uitest.config.ts", "uitest.config.mts", "uitest.config.js", "uitest.config.mjs"];

export interface ResolvedProject {
  /** App name (monorepo), config `name`, or the folder name. */
  name: string;
  /** The app's folder. Relative paths in the config resolve from here, even when the config is in the git folder. */
  root: string;
  configPath: string;
  config: ParsedConfig;
  /** Set when the app was picked from a root config's `apps` map. */
  monorepoRoot?: string;
}

/** The config for this exact folder, if any. A work-mode config in the git folder comes first: it was set up on purpose. */
export function configFileIn(dir: string): string | undefined {
  const work = workConfig(dir);
  if (work) return work;
  for (const file of CONFIG_FILES) {
    const p = join(dir, file);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Walk up from `startDir` to the filesystem root, returning the first config found and the folder it's for. */
export function findConfigFile(startDir: string): { configPath: string; root: string } | undefined {
  let dir = resolve(startDir);
  for (;;) {
    const configPath = configFileIn(dir);
    if (configPath) return { configPath, root: dir };
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// "uitest" (older configs) and "uitest-mcp" (the npm name) inside a config resolve to our own defineConfig, so projects
// don't need uitest installed. No extension: jiti picks define.ts under vitest and define.js from dist.
const DEFINE_PATH = fileURLToPath(new URL("./define", import.meta.url));

const jiti = createJiti(import.meta.url, {
  moduleCache: false, // the server is long-lived; always read the latest config
  fsCache: false,
  interopDefault: true,
  alias: { uitest: DEFINE_PATH, "uitest-mcp": DEFINE_PATH },
});

/** Load, validate and return one config file. Throws ConfigError with a one-line message. */
export async function loadConfigFile(configPath: string, cwd = process.cwd()): Promise<ParsedConfig> {
  const shown = displayPath(configPath, cwd);
  let raw: unknown;
  try {
    raw = await jiti.import(configPath, { default: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`${shown}: failed to load: ${firstLine(msg)}`);
  }
  if (typeof raw === "function") raw = await (raw as () => unknown)();
  if (raw === undefined || raw === null) {
    throw new ConfigError(`${shown}: no default export (use \`export default { ... }\`)`);
  }
  // reportInput: the formatter needs the bad value to tell "missing" from "wrong type".
  const result = configSchema.safeParse(raw, { reportInput: true });
  if (!result.success) throw new ConfigError(`${shown}: ${formatZodError(result.error)}`);
  rememberConfigSecrets(result.data);
  return result.data as ParsedConfig;
}

export interface ResolveOptions {
  cwd?: string;
  /** App name from a root `apps` map, or a folder path (absolute or relative to cwd). */
  project?: string;
}

/** Find and load the config for the current call. Throws ConfigError with a one-line message. */
export async function resolveProject(opts: ResolveOptions = {}): Promise<ResolvedProject> {
  const project = await findProject(opts);
  // Now the project folder is known: mask values that come from its env files too, not only env vars.
  const env = envFor(project.root);
  rememberConfigSecrets(project.config, (name) => env.get(name));
  return project;
}

async function findProject(opts: ResolveOptions): Promise<ResolvedProject> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const project = opts.project?.trim() || undefined;

  // 1. `project` as an app name: walk up to the first config with an `apps` map
  //    (so it works from inside another app's folder too).
  if (project && !looksLikePath(project)) {
    let appNames: string[] | undefined;
    for (let found = findConfigFile(cwd); found; found = findConfigFile(dirname(found.root))) {
      const config = await loadConfigFile(found.configPath, cwd);
      if (config.apps) {
        if (config.apps[project] !== undefined) return loadApp(found.root, config, project, cwd);
        appNames = Object.keys(config.apps);
        break;
      }
      if (found.root === dirname(found.root)) break; // filesystem root
    }
    if (!existsSync(resolve(cwd, project))) {
      const hint = appNames ? `apps: ${appNames.join(", ")}` : "no apps map found";
      throw new ConfigError(`project "${project}": not an app name (${hint}) and not a folder`);
    }
  }

  // 2. `project` as a folder, or no `project`: walk up from that folder.
  const start = project ? resolve(cwd, project) : cwd;
  if (project && !isDir(start)) throw new ConfigError(`project "${project}": no such folder (${start})`);

  const found = findConfigFile(start);
  if (!found) {
    throw new ConfigError(
      `no uitest.config.ts in ${displayPath(start, cwd) || "."} or any parent folder. Run init_project to create one.`,
    );
  }
  const { configPath, root } = found;
  const config = await loadConfigFile(configPath, cwd);

  // 3. Landed on a monorepo root config.
  if (config.apps && !config.app) {
    const names = Object.keys(config.apps);
    // Started inside one of the app folders? Use that app.
    const inside = names.find((n) => isWithin(start, resolve(root, config.apps![n]!)));
    if (inside) return loadApp(root, config, inside, cwd);
    if (names.length === 1) return loadApp(root, config, names[0]!, cwd);
    throw new ConfigError(
      `${displayPath(configPath, cwd)} is a monorepo config. Pass project: one of ${names.join(", ") || "(none listed)"}`,
    );
  }

  return { name: config.name ?? basename(root), root, configPath, config };
}

async function loadApp(monorepoRoot: string, rootConfig: ParsedConfig, app: string, cwd: string) {
  const dir = resolve(monorepoRoot, rootConfig.apps![app]!);
  const where = `apps.${app} (${displayPath(dir, cwd)})`;
  if (!isDir(dir)) throw new ConfigError(`${where}: folder not found`);
  const configPath = configFileIn(dir);
  if (!configPath) throw new ConfigError(`${where}: no uitest.config.ts in that folder`);
  const config = await loadConfigFile(configPath, cwd);
  return { name: app, root: dir, configPath, config, monorepoRoot } satisfies ResolvedProject;
}

function looksLikePath(s: string): boolean {
  return isAbsolute(s) || s.startsWith(".") || /[\\/]/.test(s);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Relative to cwd when inside it (with forward slashes), otherwise absolute. */
export function displayPath(p: string, cwd: string): string {
  const rel = relative(cwd, p);
  if (rel === "") return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return p;
  return rel.split("\\").join("/");
}

function firstLine(s: string): string {
  return s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? s;
}
