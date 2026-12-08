import type { LogLine } from "../app/logs.js";
import { oneLine, type Problem } from "./problems.js";

const ERRORISH = /⨯|✗|✘|\berror\b|\bfailed\b|exception|unhandled/i;
/** Request log lines ("GET /x 500 in 40ms") — the network check already covers those. */
const REQUEST_LOG = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s/;
/** Stack frames, code frames, diff lines and other continuation lines. */
const CONTINUATION = /^(\s|at\s|\d+\s*\||>\s*\d|\||[+\-<{}]|\.\.\.|digest:)/;

/**
 * Error headlines a dev server printed while the page loaded. Skips multi-line detail, request logs,
 * and Next's `[browser]` echoes (the browser checks already caught those).
 */
export function serverLogProblems(lines: LogLine[], max = 5): Problem[] {
  const out: string[] = [];
  let inBrowserEcho = false;
  for (const { text } of lines) {
    const t = text.trimEnd();
    if (!t) continue;
    if (CONTINUATION.test(t)) continue; // detail of the previous headline
    if (t.startsWith("[browser]")) {
      inBrowserEcho = true;
      continue;
    }
    // A new non-indented line after a [browser] echo might still be part of its message (e.g. a
    // bullet list). Treat lines without an error marker as echo continuation.
    if (inBrowserEcho && !/^(⨯|✗|✘|\d{1,2}:\d{2})/.test(t)) continue;
    inBrowserEcho = false;
    const line = t.replace(/^\d{1,2}:\d{2}:\d{2}\s*(AM|PM)?\s*/, ""); // vite timestamps
    if (REQUEST_LOG.test(line) || !ERRORISH.test(line)) continue;
    const msg = oneLine(line.replace(/^(⨯|✗|✘)\s*/, ""));
    if (!out.includes(msg)) out.push(msg);
  }
  const problems = out.slice(0, max).map((text): Problem => ({ category: "server", text }));
  if (out.length > max) problems.push({ category: "server", text: `+${out.length - max} more` });
  return problems;
}
