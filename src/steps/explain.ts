import type { Page } from "playwright";
import type { Target } from "../config/types.js";
import { isBrowserCrash } from "../browser/crash.js";
import { oneLine } from "../check/problems.js";
import { describeTarget, locate } from "./describe.js";

const MAX_CANDIDATES = 6;

/** Turn a Playwright action error into one plain sentence about the target. */
export async function explainActionError(page: Page, target: Target | undefined, err: Error, timeoutMs: number): Promise<string> {
  const msg = err.message ?? String(err);
  // A dead tab has no elements: "no element matches" would send someone hunting for a typo.
  if (!target || isBrowserCrash(err)) return cleanError(msg);
  const desc = describeTarget(target);
  const { nth, ...anyMatch } = target;
  const count = await locate(page, anyMatch).count().catch(() => -1);
  const waited = /Timeout \d+ms exceeded/.test(msg) ? ` (waited ${fmtSec(timeoutMs)})` : "";

  if (count === 0) return `no element matches ${desc}${waited}.${await candidates(page, target)}`;
  if (nth !== undefined && count <= nth) {
    return `only ${count} element${count === 1 ? "" : "s"} match ${describeTarget(anyMatch)}, so nth=${nth} doesn't exist`;
  }
  if (/strict mode violation/.test(msg)) {
    const texts = await locate(page, anyMatch)
      .evaluateAll((els) => els.slice(0, 4).map((e) => ((e as HTMLElement).innerText || e.getAttribute("aria-label") || e.tagName).replace(/\s+/g, " ").trim().slice(0, 30)))
      .catch(() => [] as string[]);
    const list = texts.length ? `: ${texts.map((t) => `"${t}"`).join(", ")}${count > texts.length ? ", …" : ""}` : "";
    return `${count} elements match ${desc}${list}. Use a more exact name, exact: true, or nth`;
  }

  const covering = /(<[a-z][^>]*>)[^\n]*intercepts pointer events/i.exec(msg)?.[1];
  if (covering) return `${desc} is covered by ${covering.slice(0, 80)}${waited}`;
  if (/did not find some options/i.test(msg)) {
    const options = await locate(page, target)
      .evaluate((el) => (el instanceof HTMLSelectElement ? [...el.options].map((o) => `${o.value}${o.label !== o.value ? ` (${o.label})` : ""}`) : []))
      .catch(() => [] as string[]);
    return `that option isn't in ${desc}${options.length ? `. Options: ${options.slice(0, 8).join(", ")}` : ""}`;
  }
  if (/not an <input>, <textarea>|not an <input>|is not an input/i.test(msg)) return `${desc} isn't a text field`;
  if (/not a <select>/i.test(msg)) return `${desc} isn't a dropdown (<select>)`;
  if (/element is not enabled|element is disabled/i.test(msg)) return `${desc} is disabled${waited}`;
  if (/element is not editable|readonly/i.test(msg)) return `${desc} is read-only${waited}`;
  if (/element is not visible/i.test(msg)) return `${desc} is hidden${waited}`;
  if (/element is not stable/i.test(msg)) return `${desc} kept moving${waited}`;
  if (/outside of the viewport/i.test(msg)) return `${desc} is outside the page and can't be scrolled to${waited}`;
  return cleanError(msg);
}

/** First line of a Playwright error, minus the `locator.click: ` prefix and call log. */
export function cleanError(msg: string): string {
  return oneLine(msg.replace(/^[\w.]+: /, "").replace(/\nCall log:[\s\S]*/, ""));
}

const fmtSec = (ms: number) => `${Math.round(ms / 100) / 10}s`;

/** What's on the page that the target might have meant, best guesses first. */
export async function candidates(page: Page, t: Target): Promise<string> {
  try {
    let label: string;
    let names: string[];
    const wanted = typeof t.name === "string" ? t.name : (t.label ?? t.testId ?? t.placeholder ?? t.text);
    if (t.role !== undefined) {
      names = await roleNames(page, t.role);
      label = `${t.role}s`;
      if (!names.length) return ` There are no ${label} on the page.`;
    } else if (t.label !== undefined) {
      label = "fields";
      names = await page.evaluate(() =>
        [...document.querySelectorAll("input:not([type=hidden]), select, textarea, [role=textbox], [role=combobox], [role=checkbox]")]
          .map((el) => {
            const labels = (el as HTMLInputElement).labels;
            // The label's own words, without the text of controls nested inside it (a <select>'s options).
            let fromLabel = "";
            if (labels?.length) {
              const copy = labels[0]!.cloneNode(true) as HTMLElement;
              copy.querySelectorAll("input, select, textarea, button").forEach((c) => c.remove());
              fromLabel = copy.textContent ?? "";
            }
            const ref = el.getAttribute("aria-labelledby");
            const fromRef = ref ? (document.getElementById(ref.split(/\s+/)[0] ?? "")?.innerText ?? "") : "";
            return (fromLabel || el.getAttribute("aria-label") || fromRef || "").replace(/\s+/g, " ").trim();
          })
          .filter(Boolean),
      );
      if (!names.length) {
        const placeholders = await placeholdersOn(page);
        return placeholders.length
          ? ` No labelled fields; placeholders: ${list(rank(placeholders, wanted))} (use placeholder: "…")`
          : " There are no labelled fields on the page.";
      }
    } else if (t.testId !== undefined) {
      label = "test ids";
      names = await page.evaluate(() => [...document.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid") ?? ""));
    } else if (t.placeholder !== undefined) {
      label = "placeholders";
      names = await placeholdersOn(page);
    } else {
      return "";
    }
    names = [...new Set(names)];
    if (!names.length) return "";
    return ` ${label[0]?.toUpperCase()}${label.slice(1)} on the page: ${list(rank(names, wanted))}`;
  } catch {
    return "";
  }
}

function placeholdersOn(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll("[placeholder]")].map((el) => el.getAttribute("placeholder") ?? "").filter(Boolean));
}

/** Accessible names of every element with this role, from Playwright's aria snapshot. */
async function roleNames(page: Page, role: string): Promise<string[]> {
  const snap = await page.locator("body").ariaSnapshot({ timeout: 2000 });
  const re = new RegExp(String.raw`^\s*- ${role.replace(/[^\w-]/g, "")}(?: "((?:[^"\\]|\\.)*)")?`, "gm");
  const out: string[] = [];
  for (const m of snap.matchAll(re)) out.push(m[1] ? m[1].replace(/\\"/g, '"') : "(no name)");
  return out;
}

function list(names: string[]): string {
  const shown = names.slice(0, MAX_CANDIDATES).map((n) => (n === "(no name)" ? n : `"${n.slice(0, 40)}"`));
  return shown.join(", ") + (names.length > MAX_CANDIDATES ? `, +${names.length - MAX_CANDIDATES} more` : "");
}

/** Closest to what was asked for first (letter-pair overlap), so typos surface the right guess. */
function rank(names: string[], wanted?: string): string[] {
  if (!wanted) return names;
  const pairs = (s: string) => {
    const t = s.toLowerCase().replace(/\s+/g, " ");
    const out = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const w = pairs(wanted);
  const score = (n: string) => {
    const p = pairs(n);
    let common = 0;
    for (const x of p) if (w.has(x)) common++;
    return (2 * common) / (p.size + w.size || 1);
  };
  return [...names].sort((a, b) => score(b) - score(a));
}
