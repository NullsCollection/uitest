import { ConfigError } from "../config/errors.js";
import { envFor, processEnv, whereToSet, type EnvLookup } from "../env.js";
import { rememberSecret } from "../secrets.js";
import type { ResolvedProject } from "../config/load.js";
import type { BasicAuthConfig, Step, UitestConfig, Value } from "../config/types.js";

/** A role ready to use: guest-like (no login) or one with login steps. */
export interface Role {
  name: string;
  /** Login steps. Empty = guest-like: no login, no saved state. */
  steps: Step[];
  loginPath: string;
  home?: string;
}

export const needsLogin = (r: Role) => r.steps.length > 0;

/** `guest`, or a role from the config. Unknown names are a config error that lists the real ones. */
export function roleOf(project: ResolvedProject, name: string): Role {
  const roles = project.config.roles ?? {};
  const cfg = roles[name];
  if (!cfg) {
    if (name === "guest") return { name, steps: [], loginPath: "/login" };
    const known = ["guest", ...Object.keys(roles).filter((n) => n !== "guest")];
    throw new ConfigError(`unknown role "${name}" (roles: ${known.join(", ")})`);
  }
  const steps = cfg.steps ?? [];
  const firstGoto = steps.find((s) => s.action === "goto");
  // A URL from an env var holds a secret, so it can't be the login path. Those roles set `loginPath`.
  const fromGoto = firstGoto && typeof firstGoto.url === "string" ? pathOf(firstGoto.url) : undefined;
  return { name, steps, loginPath: cfg.loginPath ?? fromGoto ?? "/login", ...(cfg.home ? { home: cfg.home } : {}) };
}

/** `/login?next=x` or `http://host/login` → `/login` (no trailing slash). */
function pathOf(url: string): string | undefined {
  try {
    return trimSlash(new URL(url, "http://x").pathname);
  } catch {
    return undefined;
  }
}

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** True when `url` is the app's login page (path match, query ignored). */
export function isLoginPage(url: string, role: Role, baseURL: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === new URL(baseURL).origin && trimSlash(u.pathname) === trimSlash(role.loginPath);
  } catch {
    return false;
  }
}

/** True when a requested path is the login page itself (then landing there isn't a bounce). */
export function asksForLoginPage(path: string, role: Role): boolean {
  return pathOf(path) === trimSlash(role.loginPath);
}

// ---------- values and basic auth ----------

/** A literal, or the env var's value (masked in all output from now on). Undefined when the env var isn't set. */
export function readValue(v: Value, env: EnvLookup = processEnv): string | undefined {
  if (typeof v === "string") return v;
  const got = env.get(v.env);
  rememberSecret(v.env, got);
  return got;
}

export interface HttpCredentials {
  username: string;
  password: string;
  origin: string;
}

/** The config's `basicAuth` for this app origin, or undefined. Throws a ConfigError when an env var is missing. */
export function basicAuthFor(config: UitestConfig, baseURL: string, root?: string): HttpCredentials | undefined {
  const b: BasicAuthConfig | undefined = config.basicAuth;
  if (!b) return undefined;
  const env = root ? envFor(root) : processEnv;
  const missing = (["username", "password"] as const).filter((k) => readValue(b[k], env) === undefined);
  if (missing.length) {
    const vars = missing.map((k) => (b[k] as { env: string }).env);
    const names = missing.map((k, i) => `basicAuth.${k} reads env var ${vars[i]}`);
    const where = root ? whereToSet(root, env, vars) : "Set it in the MCP server's environment (where your AI client starts uitest)";
    throw new ConfigError(`${names.join(", ")}, which isn't set. ${where}`);
  }
  return { username: readValue(b.username, env)!, password: readValue(b.password, env)!, origin: new URL(baseURL).origin };
}

/** `Authorization` header value for plain HTTP requests (warmup). */
export function basicAuthHeader(c: { username: string; password: string }): string {
  return `Basic ${Buffer.from(`${c.username}:${c.password}`).toString("base64")}`;
}
