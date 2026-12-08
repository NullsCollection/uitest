import type { Step, StorageValues, Target, Value } from "../config/types.js";
import { seedScript, type StableContext } from "../browser/stable.js";
import type { PageCheck } from "../steps/log.js";
import { urlPatternSource } from "../steps/url.js";
import { COVERED_BY_SPEC } from "../steps/covered.js";

/** Tests in one spec share a role and viewport, because a test has one browser context. */
export interface SpecGroup {
  /** The test's name. */
  name: string;
  /** Says which role and viewport, when a spec has several groups. */
  title: string;
  /** Lines for this group's `test.use`, without the call around them. */
  use: string[];
  /** Lines to run before anything else in the test (a frozen clock, a seed). */
  setup?: string[];
  /** Open this first, when the steps carried on from a page they didn't open themselves. */
  start?: string;
  steps: (Step | PageCheck)[];
}

export interface SpecInput {
  baseURL: string;
  /** Extra lines for the spec-wide `test.use`. */
  use: string[];
  /** Comment lines for the top of the file. */
  header: string[];
  groups: SpecGroup[];
}

const str = (s: string) => JSON.stringify(s);
const envRef = (name: string) => (/^[A-Za-z_]\w*$/.test(name) ? `process.env.${name}!` : `process.env[${str(name)}]!`);
const textOrRegex = (v: string | RegExp) => (v instanceof RegExp ? String(v) : str(v));

export const valueCode = (v: Value) => (typeof v === "string" ? str(v) : envRef(v.env));

/** The same locator `locate()` builds for uitest itself, as source code. */
export function locatorCode(t: Target): string {
  const exact = t.exact ? ", { exact: true }" : "";
  let code: string;
  if (t.role !== undefined) {
    const opts = [t.name !== undefined ? `name: ${textOrRegex(t.name)}` : "", t.level !== undefined ? `level: ${t.level}` : "", t.exact ? "exact: true" : ""].filter(Boolean);
    code = `page.getByRole(${str(t.role)}${opts.length ? `, { ${opts.join(", ")} }` : ""})`;
  } else if (t.label !== undefined) code = `page.getByLabel(${str(t.label)}${exact})`;
  else if (t.testId !== undefined) code = `page.getByTestId(${str(t.testId)})`;
  else if (t.text !== undefined) code = `page.getByText(${str(t.text)}${exact})`;
  else if (t.placeholder !== undefined) code = `page.getByPlaceholder(${str(t.placeholder)}${exact})`;
  else code = `page.locator(${str(t.css ?? "")})`;
  return t.nth !== undefined ? `${code}.nth(${t.nth})` : code;
}

/**
 * A step's URL as a regex literal, from the same matcher the runner uses (wildcards, optional trailing slash), so the
 * spec passes exactly when the run did. No baseURL: a path matches on any host, since the spec's baseURL can change.
 */
const urlCode = (u: string | RegExp) => (u instanceof RegExp ? String(u) : `/${urlPatternSource(u)}/`);

const scrollTop = (to: "top" | "bottom" | number, height: string) => (to === "top" ? "0" : to === "bottom" ? height : String(to));

function scrollCode(s: Extract<Step, { action: "scroll" }>): string {
  const goal = s.to ?? s.y;
  if (goal === undefined) return `await ${locatorCode(s.target!)}.scrollIntoViewIfNeeded();`;
  if (s.target) {
    return `await ${locatorCode(s.target)}.evaluate((el) => el.scrollTo({ top: ${scrollTop(goal, "el.scrollHeight")}, behavior: "instant" }));`;
  }
  return `await page.evaluate(() => window.scrollTo({ top: ${scrollTop(goal, "document.documentElement.scrollHeight")}, behavior: "instant" }));`;
}

function expectCode(s: Extract<Step, { action: "expect" }>): string[] {
  const out: string[] = [];
  if (s.url !== undefined) out.push(`await expect(page).toHaveURL(${urlCode(s.url)});`);
  if (s.title !== undefined) out.push(`await expect(page).toHaveTitle(${textOrRegex(s.title)});`);
  const offBy = (read: string, y: number) => `await expect.poll(async () => Math.abs((await ${read}) - ${y})).toBeLessThanOrEqual(1);`;
  if (!s.target) {
    if (s.scrollY !== undefined) out.push(offBy("page.evaluate(() => window.scrollY)", s.scrollY));
    return out;
  }
  const loc = locatorCode(s.target);
  if (s.count !== undefined) out.push(`await expect(${loc}).toHaveCount(${s.count});`);
  const scrollChecks = s.inViewport !== undefined || s.scrollY !== undefined;
  const state = s.state ?? (s.text === undefined && s.count === undefined && !scrollChecks ? "visible" : undefined);
  const matcher = { visible: "toBeVisible", hidden: "toBeHidden", enabled: "toBeEnabled", disabled: "toBeDisabled", checked: "toBeChecked" };
  if (state) out.push(`await expect(${loc}).${matcher[state]}();`);
  if (s.text !== undefined) out.push(`await expect(${loc}).toContainText(${str(s.text)});`);
  if (s.inViewport !== undefined) out.push(`await expect(${loc})${s.inViewport ? "" : ".not"}.toBeInViewport();`);
  if (s.uncovered !== undefined) out.push(`await expect.poll(() => ${loc}.evaluate(coveredBy))${s.uncovered ? "" : ".not"}.toBeNull();`);
  if (s.scrollY !== undefined) out.push(offBy(`${loc}.evaluate((el) => el.scrollTop)`, s.scrollY));
  return out;
}

function waitCode(s: Extract<Step, { action: "wait" }>): string[] {
  const out: string[] = [];
  if (s.ms !== undefined) out.push(`await page.waitForTimeout(${s.ms});`);
  if (s.target) out.push(`await expect(${locatorCode(s.target)}).toBeVisible();`);
  if (s.url !== undefined) out.push(`await expect(page).toHaveURL(${urlCode(s.url)});`);
  if (s.networkIdle) out.push(`await page.waitForLoadState("networkidle");`);
  return out;
}

const storageArg = (s: StorageValues) => JSON.stringify({ local: s.local ?? {}, session: s.session ?? {} });

// Mirrors src/browser/storage.ts.
const SET_STORAGE = [
  `type StorageKeys = Record<string, string | null>;`,
  ``,
  `/** Set storage the app reads when it loads (null removes a key). Returns what the keys held before. */`,
  `async function setStorage(page: Page, values: { local: StorageKeys; session: StorageKeys }) {`,
  `  if (page.url() === "about:blank") {`,
  `    // Storage belongs to the app's address, so a page there has to be open first.`,
  `    await page.route("**/__uitest_storage", (route) => route.fulfill({ contentType: "text/html", body: "" }));`,
  `    await page.goto("/__uitest_storage");`,
  `  }`,
  `  return page.evaluate(({ local, session }) => {`,
  `    const apply = (store: Storage, wanted: StorageKeys) => {`,
  `      const before: StorageKeys = {};`,
  `      for (const [key, value] of Object.entries(wanted)) {`,
  `        before[key] = store.getItem(key);`,
  `        if (value === null) store.removeItem(key);`,
  `        else store.setItem(key, value);`,
  `      }`,
  `      return before;`,
  `    };`,
  `    return { local: apply(localStorage, local), session: apply(sessionStorage, session) };`,
  `  }, values);`,
  `}`,
];

/** What `check_page` ran with from the config's `stable`: the same frozen clock and seed, as the test's first lines. */
export function stableSetup(stable: StableContext): string[] {
  return [
    ...(stable.clock !== undefined ? [`await page.clock.setFixedTime(new Date(${str(stable.clock)})); // the config's stable.clock`] : []),
    ...(stable.seed !== undefined ? [`await page.addInitScript(${str(seedScript(stable.seed).replace(/\s+/g, " "))}); // Math.random from the config's stable.seed`] : []),
  ];
}

const usesStorage =(s: Step | PageCheck) => s.action === "storage" || (s.action === "check" && !!s.storage);

/** The lines for one step. */
export function stepCode(step: Step | PageCheck): string[] {
  switch (step.action) {
    case "back":
      return [`await page.goBack();`];
    case "forward":
      return [`await page.goForward();`];
    case "storage":
      return [`await setStorage(page, ${storageArg(step)});`];
    case "check": {
      const check = [
        `// check_page: no console errors, uncaught errors or failed requests`,
        `problems.length = 0;`,
        `expect((await page.goto(${str(step.path)}))?.status()).toBeLessThan(400);`,
        `await page.waitForLoadState("networkidle").catch(() => {}); // pages that poll never go idle`,
        `expect(problems).toEqual([]);`,
      ];
      if (!step.storage) return check;
      // check_page puts the keys back when it's done, so the steps after it see what they saw.
      return [`{`, ...indent([`const before = await setStorage(page, ${storageArg(step.storage)});`, ...check, `await setStorage(page, before);`], "  "), `}`];
    }
    case "goto":
      return [`await page.goto(${valueCode(step.url)});`];
    case "click":
      return [`await ${locatorCode(step.target)}.click();`];
    case "fill":
      return [`await ${locatorCode(step.target)}.fill(${valueCode(step.value)});`];
    case "select":
      return [`await ${locatorCode(step.target)}.selectOption(${JSON.stringify(step.value)});`];
    case "press":
      return [step.target ? `await ${locatorCode(step.target)}.press(${str(step.key)});` : `await page.keyboard.press(${str(step.key)});`];
    case "scroll":
      return [scrollCode(step)];
    case "expect":
      return expectCode(step);
    case "wait":
      return waitCode(step);
    case "fn":
      return [`// ${step.name ?? "A custom function"} ran here. It lives in the uitest config, so add it by hand.`];
  }
}

// Mirrors src/check/collect.ts, so a spec fails on the same things check_page reports.
const WATCH_PAGE = [
  `/** Console errors, uncaught errors and failed requests, like uitest's check_page. */`,
  `function watchPage(page: Page) {`,
  `  const problems: string[] = [];`,
  String.raw`  const tooling = /\/__nextjs_|\/__vite_ping|\/_next\/webpack-hmr|\/@vite\/client/;`,
  `  page.on("console", (msg) => {`,
  `    if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource:")) problems.push(\`console: \${msg.text()}\`);`,
  `  });`,
  `  page.on("pageerror", (err) => problems.push(\`uncaught: \${err.message}\`));`,
  `  page.on("response", (res) => {`,
  `    const isThisPage = res.request().isNavigationRequest() && res.request().frame() === page.mainFrame();`,
  `    if (res.status() >= 400 && !isThisPage && !tooling.test(res.url())) problems.push(\`\${res.status()} \${res.url()}\`);`,
  `  });`,
  `  page.on("requestfailed", (req) => {`,
  `    const why = req.failure()?.errorText ?? "failed";`,
  `    if (!why.includes("ERR_ABORTED") && !tooling.test(req.url())) problems.push(\`failed \${req.url()} (\${why})\`);`,
  `  });`,
  `  return problems;`,
  `}`,
];

const indent = (lines: string[], by: string) => lines.map((l) => (l ? by + l : l));

function useCall(lines: string[]): string[] {
  return lines.length ? [`test.use({`, ...indent(lines, "  "), `});`] : [];
}

function testCode(group: SpecGroup): string[] {
  const body: string[] = [];
  if (group.steps.some((s) => s.action === "check")) body.push(`const problems = watchPage(page);`);
  if (group.setup) body.push(...group.setup);
  if (group.start) body.push(`await page.goto(${str(group.start)});`);
  for (const step of group.steps) body.push(...stepCode(step));
  return [`test(${str(group.name)}, async ({ page }) => {`, ...indent(body, "  "), `});`];
}

/** A plain `@playwright/test` spec. It imports nothing from uitest. */
export function specSource(input: SpecInput): string {
  const checks = input.groups.some((g) => g.steps.some((s) => s.action === "check"));
  const storage = input.groups.some((g) => g.steps.some(usesStorage));
  const covered = input.groups.some((g) => g.steps.some((s) => s.action === "expect" && s.uncovered !== undefined));
  const lines = [
    checks || storage ? `import { test, expect, type Page } from "@playwright/test";` : `import { test, expect } from "@playwright/test";`,
    ``,
    ...input.header.map((l) => `// ${l}`),
    ``,
    ...useCall([`baseURL: process.env.TEST_BASE_URL ?? ${str(input.baseURL)},`, ...input.use]),
    `test.setTimeout(60_000); // dev servers compile a page on its first visit`,
    ``,
  ];
  if (checks) lines.push(...WATCH_PAGE, ``);
  if (storage) lines.push(...SET_STORAGE, ``);
  if (covered) lines.push(...COVERED_BY_SPEC, ``);

  input.groups.forEach((group, i) => {
    if (i) lines.push(``);
    if (input.groups.length === 1) {
      lines.push(...useCall(group.use), ...(group.use.length ? [``] : []), ...testCode(group));
    } else {
      const inner = [...useCall(group.use), ...(group.use.length ? [``] : []), ...testCode(group)];
      lines.push(`test.describe(${str(group.title)}, () => {`, ...indent(inner, "  "), `});`);
    }
  });
  return `${lines.join("\n")}\n`;
}
