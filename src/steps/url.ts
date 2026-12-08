// URL patterns for `expect` / `wait` steps. One matcher for the runner and the saved spec, so they never disagree.

const ANY_HOST = String.raw`https?:\/\/[^/]+`;
/** Only used to resolve a relative pattern when the spec's host isn't known; its origin is cut off again. */
const PLACEHOLDER_BASE = "http://uitest.invalid";

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\/]/g, "\\$&");

// Glob → regex source. `*` = anything but `/`. `**` = anything. `**` + `/` at the start or after a `/` = zero or more
// folders, like Playwright, so `**/app` matches `/app`. Other characters match themselves. Slashes come out escaped
// (`\/`), so the result works in a regex literal too.
function globSource(glob: string): string {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c !== "*") re += escape(c);
    else if (glob[i + 1] !== "*") re += "[^/]*";
    else if ((i === 0 || glob[i - 1] === "/") && glob[i + 2] === "/") {
      re += String.raw`(?:.*\/)?`;
      i += 2;
    } else {
      re += ".*";
      i++;
    }
  }
  return re;
}

// Regex source for a uitest URL pattern (exact or with `*`), tested on the full URL.
// - Starts with `*`: tested as it is (`**/app` matches `/app` on any host).
// - Relative: resolved against `baseURL`. Without one (a saved spec, whose host can change), it matches on any http(s) host.
// - A trailing `/` on the path is optional on both sides, so `/x` matches `/x/` (Next `trailingSlash`) and `/x/` matches `/x`.
export function urlPatternSource(pattern: string, baseURL?: string): string {
  let prefix = "";
  let glob = pattern;
  if (!pattern.startsWith("*") && !/^[a-z][a-z\d+.-]*:/i.test(pattern)) {
    const resolved = new URL(pattern, baseURL ?? PLACEHOLDER_BASE);
    if (baseURL) glob = resolved.href;
    else {
      prefix = ANY_HOST;
      glob = resolved.href.slice(resolved.origin.length);
    }
  }
  // Path, then query / hash. The path's trailing slash becomes optional.
  const cut = glob.search(/[?#]/);
  let path = cut < 0 ? glob : glob.slice(0, cut);
  const rest = cut < 0 ? "" : glob.slice(cut);
  if (path.endsWith("/") && !path.endsWith("*/")) path = path.slice(0, -1);
  return `^${prefix}${globSource(path)}\\/?${globSource(rest)}$`;
}

/** Does `actual` (a full URL) match the step's `url`? Strings go through `urlPatternSource`; a RegExp is tested as it is. */
export function urlMatches(actual: string, expected: string | RegExp, baseURL: string): boolean {
  if (expected instanceof RegExp) return expected.test(actual);
  return new RegExp(urlPatternSource(expected, baseURL)).test(actual);
}

/** Same-origin URLs as a path (`/welcome?x=1`), others in full. */
export function shortUrl(url: string, baseURL: string): string {
  try {
    const u = new URL(url);
    return u.origin === new URL(baseURL).origin ? u.pathname + u.search + u.hash : url;
  } catch {
    return url;
  }
}
