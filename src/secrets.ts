/**
 * Values read from env vars. They must never reach the AI or a log, but they can come back in places we don't
 * control: a token in a URL shows up in "now on", in network errors, in the app's own console messages. So
 * everything leaving the server goes through `maskSecrets`, instead of each report having to remember to.
 */
const known = new Map<string, string>(); // text to hide → env var name

/** Shorter values would hide ordinary words and paths in reports. */
const MIN_LENGTH = 4;

const add = (text: string, name: string) => {
  if (text.length >= MIN_LENGTH) known.set(text, name);
};

/** Also hide the forms a value takes once it's in a URL: encoded, without the host, or just the token at the end. */
export function rememberSecret(name: string, value: string | undefined): void {
  if (!value) return;
  add(value, name);
  add(encodeURIComponent(value), name);
  add(encodeURI(value), name);
  if (!value.startsWith("/") && !/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return;
  try {
    const url = new URL(value, "http://x");
    add(url.pathname + url.search + url.hash, name);
    add(url.pathname + url.search, name);
    add(url.pathname, name);
    const last = url.pathname.split("/").filter(Boolean).at(-1);
    if (last && last.length >= 8) add(last, name);
    for (const v of url.searchParams.values()) if (v.length >= 8) add(v, name);
  } catch {
    // Not a URL after all.
  }
}

/** Remember every `{ env: "NAME" }` in a config, so a saved login's URL is hidden even in a fresh server process. */
export function rememberConfigSecrets(value: unknown, get: (name: string) => string | undefined = (n) => process.env[n]): void {
  if (Array.isArray(value)) {
    for (const v of value) rememberConfigSecrets(v, get);
  } else if (value && typeof value === "object" && !(value instanceof RegExp)) {
    const keys = Object.keys(value);
    const env = (value as { env?: unknown }).env;
    if (keys.length === 1 && typeof env === "string") rememberSecret(env, get(env));
    else for (const k of keys) rememberConfigSecrets((value as Record<string, unknown>)[k], get);
  }
}

/** Replace every known secret with `$NAME`. Longest first, so a whole URL wins over the token inside it. */
export function maskSecrets(text: string): string {
  const longestFirst = [...known.keys()].sort((a, b) => b.length - a.length);
  return longestFirst.reduce((out, secret) => out.split(secret).join(`$${known.get(secret)}`), text);
}

const JWT = /eyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{6,}/;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const SECRET_PARAM = /[?&#]([\w.-]*(?:token|secret|password|passwd|apikey|api_key|signature|session|jwt|auth)[\w.-]*)=([^&#\s"'`]{12,})/i;

/**
 * Text that looks like a login token, typed as a plain value where `maskSecrets` can't know it: a JWT, a long
 * random-looking run in a URL, or a `?token=…` style value. Returns a short, safe-to-show hint of the first one.
 * Ids that aren't secret (UUIDs, slugs made of words) don't count.
 */
export function findToken(text: string): string | undefined {
  const hint = (kind: string, token: string) => `${kind} starting ${token.slice(0, 6)}…`;
  const jwt = JWT.exec(text)?.[0];
  if (jwt) return hint("a JWT", jwt);
  const param = SECRET_PARAM.exec(text);
  if (param) return `the ${param[1]} value in a URL`;
  for (const run of text.match(/[\w-]{32,}/g) ?? []) {
    if (UUID.test(run)) continue;
    const hex = /^[\da-f]+$/i.test(run);
    const mixed = /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run);
    // Words joined by - or _ are a slug or a name, not a token.
    const wordy = run.split(/[-_]/).length >= 4 && !hex;
    if ((hex || mixed) && !wordy) return hint("a long token", run);
  }
  return undefined;
}

/** For tests. */
export function forgetSecrets(): void {
  known.clear();
}
