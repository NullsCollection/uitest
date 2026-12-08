import type { Page, Locator } from "playwright";
import type { Step, StorageValues, Target, Value } from "../config/types.js";

type AriaRole = Parameters<Page["getByRole"]>[0];

/** Playwright locator for a target. Mirrors what a generated spec would use. */
export function locate(page: Page, t: Target): Locator {
  const exact = t.exact;
  let loc: Locator;
  if (t.role !== undefined) {
    loc = page.getByRole(t.role as AriaRole, { ...(t.name !== undefined ? { name: t.name } : {}), ...(t.level !== undefined ? { level: t.level } : {}), exact });
  }
  else if (t.label !== undefined) loc = page.getByLabel(t.label, { exact });
  else if (t.testId !== undefined) loc = page.getByTestId(t.testId);
  else if (t.text !== undefined) loc = page.getByText(t.text, { exact });
  else if (t.placeholder !== undefined) loc = page.getByPlaceholder(t.placeholder, { exact });
  else if (t.css !== undefined) loc = page.locator(t.css);
  else throw new Error("target needs one of role, label, testId, text, placeholder, css");
  return t.nth !== undefined ? loc.nth(t.nth) : loc;
}

const q = (s: string | RegExp, max = 60) => {
  if (s instanceof RegExp) return String(s);
  const cut = s.length > max ? `${s.slice(0, max - 1)}…` : s;
  return `"${cut}"`;
};

/** `button "Save"`, `label "Email"`, `testId "plan"` … */
export function describeTarget(t: Target): string {
  let s: string;
  if (t.role !== undefined) {
    const role = t.level !== undefined ? `${t.role} (level ${t.level})` : t.role;
    s = t.name !== undefined ? `${role} ${q(t.name)}` : role;
  }
  else if (t.label !== undefined) s = `label ${q(t.label)}`;
  else if (t.testId !== undefined) s = `testId ${q(t.testId)}`;
  else if (t.text !== undefined) s = `text ${q(t.text)}`;
  else if (t.placeholder !== undefined) s = `placeholder ${q(t.placeholder)}`;
  else s = `css ${q(t.css ?? "")}`;
  if (t.exact) s += " (exact)";
  if (t.nth !== undefined) s += ` [nth=${t.nth}]`;
  return s;
}

/** Env values show as `$NAME`, never their contents. */
export function describeValue(v: Value): string {
  return typeof v === "string" ? q(v, 40) : `$${v.env}`;
}

function describeUrl(u: string | RegExp): string {
  return u instanceof RegExp ? String(u) : u;
}

/** `localStorage theme, sessionStorage a, b`. Keys only: values can be long, and can be tokens. */
export function describeStorage(s: StorageValues): string {
  const part = (name: string, keys: Record<string, string | null> | undefined) => {
    const names = Object.keys(keys ?? {});
    return names.length ? [`${name} ${names.join(", ")}`] : [];
  };
  return [...part("localStorage", s.local), ...part("sessionStorage", s.session)].join(", ");
}

/** One line per step, e.g. `click button "Save"`. */
export function describeStep(step: Step): string {
  switch (step.action) {
    case "goto":
      return `goto ${typeof step.url === "string" ? step.url : `$${step.url.env}`}`;
    case "back":
      return "back";
    case "forward":
      return "forward";
    case "storage":
      return `storage ${describeStorage(step)}`;
    case "click":
      return `click ${describeTarget(step.target)}`;
    case "fill":
      return `fill ${describeTarget(step.target)} with ${describeValue(step.value)}`;
    case "select":
      return `select ${[step.value].flat().map((v) => q(v, 30)).join(", ")} in ${describeTarget(step.target)}`;
    case "press":
      return `press ${step.key}${step.target ? ` in ${describeTarget(step.target)}` : ""}`;
    case "scroll": {
      const goal = step.to ?? (step.y !== undefined ? `y ${step.y}` : undefined);
      if (!step.target) return `scroll to ${goal}`;
      return goal ? `scroll ${describeTarget(step.target)} to ${goal}` : `scroll to ${describeTarget(step.target)}`;
    }
    case "expect": {
      const parts: string[] = [];
      if (step.target) {
        let s = describeTarget(step.target);
        if (step.count !== undefined) s = `${step.count}× ${s}`;
        if (step.state) s += ` ${step.state}`;
        if (step.text !== undefined) s += ` contains ${q(step.text, 40)}`;
        if (step.inViewport !== undefined) s += step.inViewport ? " in viewport" : " off-screen";
        if (step.uncovered !== undefined) s += step.uncovered ? " uncovered" : " covered";
        const plain =
          !step.state && step.text === undefined && step.count === undefined && step.inViewport === undefined && step.uncovered === undefined && step.scrollY === undefined;
        if (plain) s += " visible";
        parts.push(s);
      }
      if (step.scrollY !== undefined) parts.push(`scrollY ${step.scrollY}`);
      if (step.url !== undefined) parts.push(`url ${describeUrl(step.url)}`);
      if (step.title !== undefined) parts.push(`title ${q(step.title, 40)}`);
      return `expect ${parts.join(", ")}`;
    }
    case "wait": {
      const parts: string[] = [];
      if (step.ms !== undefined) parts.push(`${step.ms}ms`);
      if (step.target) parts.push(`for ${describeTarget(step.target)}`);
      if (step.url !== undefined) parts.push(`for url ${describeUrl(step.url)}`);
      if (step.networkIdle) parts.push("for network idle");
      return `wait ${parts.join(", ")}`;
    }
    case "fn":
      return `fn ${step.name ?? "(custom function)"}`;
  }
}
