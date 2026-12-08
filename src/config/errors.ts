import type { z } from "zod";

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** `["roles", "admin", "steps", 2, "target"]` → `roles.admin.steps[2].target` */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) {
    if (typeof key === "number") out += `[${key}]`;
    else if (typeof key === "string" && /^[A-Za-z_$][\w$]*$/.test(key)) out += out ? `.${key}` : key;
    else out += `[${JSON.stringify(String(key))}]`;
  }
  return out;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (v instanceof RegExp) return "a regex";
  if (typeof v === "string") return `"${v}"`;
  return typeof v === "object" ? "an object" : typeof v;
}

/** Turn one zod issue into `path: message` lines, phrased for a human. */
function formatIssue(issue: z.core.$ZodIssue): string[] {
  let path = [...issue.path];
  let message = issue.message;

  switch (issue.code) {
    case "invalid_type": {
      if (issue.input === undefined && path.length > 0) {
        // Missing required key: say "steps[2]: missing target" rather than "steps[2].target: expected object".
        const key = path.pop()!;
        message = `missing ${String(key)}`;
      } else {
        message = `expected ${issue.expected}, got ${describe(issue.input)}`;
      }
      break;
    }
    case "unrecognized_keys":
      message = `unknown key${issue.keys.length > 1 ? "s" : ""} ${issue.keys.map((k) => `"${k}"`).join(", ")}`;
      break;
    case "invalid_value":
      message = `expected one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")}, got ${describe(issue.input)}`;
      break;
    case "invalid_union": {
      // Discriminated union with a bad `action`.
      if ("note" in issue && issue.note === "No matching discriminator") {
        const input = issue.input as Record<string, unknown> | undefined;
        const action = input && typeof input === "object" ? input[issue.discriminator ?? "action"] : undefined;
        message =
          action === undefined
            ? "missing action (goto, back, forward, storage, click, fill, select, press, scroll, expect, wait, fn)"
            : `unknown action ${describe(action)} (expected goto, back, forward, storage, click, fill, select, press, scroll, expect, wait, fn)`;
        if (path.at(-1) === "action") path.pop();
        break;
      }
      const branches = issue.errors.filter((errs) => errs.length > 0);
      // Every branch is just a top-level type mismatch: "expected string or object, got number".
      const typeOnly = branches.every((b) => b.length === 1 && b[0]!.code === "invalid_type" && b[0]!.path.length === 0);
      if (typeOnly && issue.input !== undefined) {
        const expected = [...new Set(branches.map((b) => (b[0] as z.core.$ZodIssueInvalidType).expected))];
        message = `expected ${expected.join(" or ")}, got ${describe(issue.input)}`;
        break;
      }
      // Otherwise (e.g. a flow as a list or { steps }): report the branch that got furthest.
      const best = branches.sort((a, b) => deepest(b) - deepest(a))[0];
      if (best) return best.flatMap((e) => formatIssue({ ...e, path: [...path, ...e.path] } as z.core.$ZodIssue));
      break;
    }
    case "invalid_format":
      message = message.replace(/^Invalid string: /, "");
      break;
    default:
      break;
  }

  const where = formatPath(path);
  return [where ? `${where}: ${message}` : message];
}

function deepest(errs: z.core.$ZodIssue[]): number {
  return Math.max(...errs.map((e) => e.path.length + (e.code === "invalid_type" ? 0 : 1)));
}

/** One line: the first few issues joined, plus a count of the rest. */
export function formatZodError(error: z.ZodError, max = 3): string {
  const lines = error.issues.flatMap(formatIssue);
  const shown = lines.slice(0, max).join("; ");
  const rest = lines.length - max;
  return rest > 0 ? `${shown} (+${rest} more)` : shown;
}
