export type Category =
  | "page"
  | "overlay"
  | "hydration"
  | "uncaught"
  | "console"
  | "network"
  | "a11y"
  | "layout"
  | "server";

export const CATEGORY_LABELS: Record<Category, string> = {
  page: "page",
  overlay: "error overlay",
  hydration: "hydration errors",
  uncaught: "uncaught errors",
  console: "console errors",
  network: "failed requests",
  a11y: "a11y (serious/critical)",
  layout: "layout",
  server: "dev server log",
};

export const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS) as Category[];

export interface Problem {
  category: Category;
  text: string;
  /** One line per element, shown under the problem (check_page `a11y: "details"`). */
  details?: string[];
}

const HYDRATION = /hydrat|did not match|didn't match the client|server rendered (html|text)|text content does not match/i;

export function isHydration(message: string): boolean {
  return HYDRATION.test(message);
}

/** `/sessionError/auth_failed` → `session error auth failed`, so a word match works on any naming style. */
const pathWords = (path: string) =>
  path
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

const LOGIN_PAGE = /\b(log ?in|sign ?in)\b/;
const ERROR_PAGE = /\b(errors?|forbidden|unauthori[sz]ed|denied|expired|not ?found)\b|^(401|403|404|500|502|503)$/;

/**
 * Did a redirect land on a login or error page instead of the page asked for? Then that page never got checked.
 * Not a bounce when that kind of page was what was asked for. `isLogin`: it's this role's own login page.
 */
export function bounceKind(finalPath: string, requested: string, isLogin: boolean): "login" | "error" | undefined {
  const to = pathWords(finalPath);
  const from = pathWords(requested);
  if ((isLogin || LOGIN_PAGE.test(to)) && !LOGIN_PAGE.test(from)) return "login";
  if (ERROR_PAGE.test(to) && !ERROR_PAGE.test(from)) return "error";
  return undefined;
}

/** First non-empty line, trimmed and capped. Long lines are cut at the end of a sentence if possible. */
export function oneLine(s: string, max = 180): string {
  const line = s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  if (line.length <= max) return line;
  const sentence = /^.{40,}?[.!?](?=\s)/.exec(line.slice(0, max))?.[0];
  return sentence ?? `${line.slice(0, max - 1)}…`;
}

/** Text used to spot the same error reported by two sources: no "Error:"-style prefix, lowercased. */
export function errorCore(text: string): string {
  return text
    .replace(/\s*\[[^\]]*\]$/, "") // trailing tags like [in Next.js overlay]
    .replace(/^(\[[^\]]+\]\s*)+/, "") // leading [vite] (client) style tags
    .replace(/^\([^)]*\)\s*/, "")
    .replace(/^.*?\b(error|exception):\s*/i, "")
    .slice(0, 50)
    .toLowerCase();
}
