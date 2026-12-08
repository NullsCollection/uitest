import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { forgetLogin } from "../src/auth/state.js";
import { browserPool } from "../src/browser/pool.js";
import { checkPage } from "../src/check/run.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import type { Step } from "../src/config/types.js";
import { initProject } from "../src/init/init.js";
import { locatorCode, stepCode } from "../src/save/generate.js";
import { saveAsTest } from "../src/save/save.js";
import { flowFromConfig, runFlow } from "../src/steps/flow.js";
import { stepLog } from "../src/steps/log.js";
import { urlMatches } from "../src/steps/url.js";

const REPO = resolve(import.meta.dirname, "..");
const FIXTURE = join(REPO, "fixtures", "static");
const SPECS = join(FIXTURE, "tests");
const WORK = join(REPO, "test", ".tmp-work");
const CLI = join(REPO, "node_modules", "@playwright", "test", "cli.js");
let project: ResolvedProject;

beforeAll(async () => {
  process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
  process.env.UITEST_FIXTURE_LINK = "/magic?token=correct-token-1234";
  project = await resolveProject({ cwd: FIXTURE });
});

beforeEach(() => {
  stepLog.clear();
  rmSync(SPECS, { recursive: true, force: true });
});

afterAll(async () => {
  for (const r of ["admin", "magic"]) forgetLogin(FIXTURE, r);
  rmSync(SPECS, { recursive: true, force: true });
  rmSync(WORK, { recursive: true, force: true });
  await browserPool.closeAll();
  appManager.stopAllSync();
});

type Run = { role?: string; viewport?: string };
const steps = (list: Step[], o: Run = {}, p = project) => runFlow(p, { steps: list, role: o.role ?? "guest", timeout: 1500, ...(o.viewport ? { viewport: o.viewport } : {}) });
const flow = (name: string, o: Run = {}) => {
  const f = flowFromConfig(project, name);
  return runFlow(project, { name, steps: f.steps, role: o.role ?? f.role ?? "guest", timeout: 1500 });
};
const specFile = (name: string) => join(SPECS, "e2e", `${name}.spec.ts`);

/**
 * Run a saved spec with the real Playwright CLI, the way a user would.
 * Async on purpose: the static server lives in this process, so a sync spawn would stop it answering.
 */
function playwright(file: string, cwd = FIXTURE, ...extra: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, "test", file, "--reporter=line", ...extra], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (status) => done({ status, out }));
  });
}

describe("a saved spec runs on its own", () => {
  it("a flow becomes a spec that passes with npx playwright test", async () => {
    await flow("signup");
    const r = saveAsTest(project, { name: "Sign up" });
    expect(r.ok).toBe(true);
    expect(r.lines[0]).toMatch(/^saved tests\/e2e\/sign-up\.spec\.ts · 1 test · 8 steps \(s\d+–s\d+\)$/);
    expect(r.lines[1]).toBe("run it with the app running: npx playwright test tests/e2e/sign-up.spec.ts");

    const spec = readFileSync(specFile("sign-up"), "utf8");
    expect(spec).toContain('import { test, expect } from "@playwright/test";');
    expect(spec).not.toMatch(/from "uitest"/);
    expect(spec).toContain('test("Sign up", async ({ page }) => {');
    expect(spec).toContain('await page.goto("/form");');
    expect(spec).toContain('await page.getByLabel("Password").fill(process.env.UITEST_FIXTURE_PASSWORD!);');
    expect(spec).toContain("Reads these env vars: UITEST_FIXTURE_PASSWORD");
    expect(spec).not.toContain("correct-horse");

    const run = await playwright("tests/e2e/sign-up.spec.ts");
    expect(run.out).toContain("1 passed");
    expect(run.status).toBe(0);
  });

  it("failed steps are left out, and the rest still passes", async () => {
    await steps([{ action: "goto", url: "/about" }, { action: "expect", target: { role: "heading", name: "Nope" } }]);
    await steps([{ action: "goto", url: "/about" }, { action: "expect", target: { role: "heading", name: "About" } }]);
    const r = saveAsTest(project, { name: "about" });
    expect(r.lines[0]).toContain("· 3 steps");
    expect(r.lines[0]).toContain("· left out 1 failed");
    expect(readFileSync(specFile("about"), "utf8")).not.toContain("Nope");
    expect((await playwright("tests/e2e/about.spec.ts")).status).toBe(0);
  });

  it("uncovered checks become a spec with the same coveredBy, and pass the same way", async () => {
    const list: Step[] = [
      { action: "goto", url: "/form" },
      { action: "expect", target: { role: "button", name: "Create account" }, uncovered: true },
      { action: "expect", target: { role: "button", name: "Covered" }, uncovered: false },
    ];
    expect((await steps(list)).failed).toBeUndefined();
    expect(saveAsTest(project, { name: "covered" }).ok).toBe(true);
    const spec = readFileSync(specFile("covered"), "utf8");
    expect(spec).toContain("function coveredBy(el: Element): string | null {");
    expect(spec).toContain('await expect.poll(() => page.getByRole("button", { name: "Create account" }).evaluate(coveredBy)).toBeNull();');
    expect(spec).toContain('await expect.poll(() => page.getByRole("button", { name: "Covered" }).evaluate(coveredBy)).not.toBeNull();');
    const run = await playwright("tests/e2e/covered.spec.ts");
    expect(run.out).toContain("1 passed");
    expect(run.status).toBe(0);
  });

  it("check_page becomes real checks, and they catch a broken page", async () => {
    await checkPage(project, { route: "/about", viewports: ["desktop"] });
    expect(saveAsTest(project, { name: "checks" }).ok).toBe(true);
    const spec = readFileSync(specFile("checks"), "utf8");
    expect(spec).toContain("const problems = watchPage(page);");
    expect(spec).toContain("expect(problems).toEqual([]);");
    expect((await playwright("tests/e2e/checks.spec.ts")).status).toBe(0);

    // Point the same spec at the page with planted bugs: it has to fail.
    writeFileSync(specFile("broken"), spec.replace('page.goto("/about")', 'page.goto("/bugs")'));
    const run = await playwright("tests/e2e/broken.spec.ts");
    expect(run.status).toBe(1);
    expect(run.out).toContain("Planted console error");
  });

  it("a check that found errors stays out, one with only a layout finding stays in", async () => {
    await checkPage(project, { route: "/bugs", viewports: ["desktop"] });
    expect(saveAsTest(project, { name: "bugs" }).lines[0]).toContain("the only step since the last save failed");

    // A layout finding isn't something a spec checks, so it doesn't keep the check out.
    const result = await checkPage(project, { route: "/mobile-overflow", viewports: ["mobile"] });
    expect(result.results[0]!.problems.map((p) => p.category)).toContain("layout");
    expect(saveAsTest(project, { name: "layout" }).ok).toBe(true);
  });

  it("each role and viewport gets its own test, logged in from the saved state", async () => {
    await flow("dashboard");
    await steps([{ action: "goto", url: "/about" }], { viewport: "mobile" });
    const r = saveAsTest(project, { name: "mixed" });
    expect(r.lines[0]).toContain("· 2 tests ·");
    const spec = readFileSync(specFile("mixed"), "utf8");
    expect(spec).toContain('test.describe("mixed as admin (desktop)"');
    expect(spec).toContain('test.describe("mixed (mobile)"');
    expect(spec.match(/test\("mixed", async/g)).toHaveLength(2); // the describe says which, so the title doesn't repeat it
    expect(spec).toContain('storageState: ".uitest/auth/admin.json"');
    expect(spec).toContain("isMobile: true,");
    const run = await playwright("tests/e2e/mixed.spec.ts");
    expect(run.out).toContain("2 passed");
  });

  it("scroll steps and scroll checks work in the spec too", async () => {
    await steps([
      { action: "goto", url: "/long" },
      { action: "scroll", to: "bottom" },
      { action: "expect", target: { role: "heading", name: "Bottom of the page" }, inViewport: true },
      { action: "expect", target: { role: "heading", name: "Long page" }, inViewport: false },
      { action: "scroll", y: 500 },
      { action: "expect", scrollY: 500 },
      { action: "scroll", target: { testId: "box" } },
      { action: "scroll", target: { testId: "box" }, y: 200 },
      { action: "expect", target: { testId: "box" }, scrollY: 200 },
      { action: "scroll", to: "top" },
      { action: "expect", scrollY: 0 },
    ]);
    saveAsTest(project, { name: "scroll" });
    const run = await playwright("tests/e2e/scroll.spec.ts");
    expect(run.out).toContain("1 passed");
  });

  it("back, forward, storage and heading level work in the spec too", async () => {
    await steps([
      { action: "storage", local: { theme: "dark" }, session: { force_event: "xmas" } },
      { action: "goto", url: "/themed" },
      { action: "expect", target: { testId: "theme" }, text: "dark" },
      { action: "expect", target: { testId: "event" }, text: "xmas" },
      { action: "goto", url: "/long" },
      { action: "expect", target: { role: "heading", level: 2 }, text: "Bottom of the page" },
      { action: "back" },
      { action: "expect", url: "/themed" },
      { action: "forward" },
      { action: "expect", url: "/long" },
      { action: "storage", local: { theme: null }, session: { force_event: null } },
    ]);
    expect(saveAsTest(project, { name: "new steps" }).ok).toBe(true);
    const spec = readFileSync(specFile("new-steps"), "utf8");
    expect(spec).toContain("await page.goBack();");
    expect(spec).toContain("await page.goForward();");
    expect(spec).toContain('page.getByRole("heading", { level: 2 })');
    expect(spec).toContain('await setStorage(page, {"local":{"theme":"dark"},"session":{"force_event":"xmas"}});');
    const run = await playwright("tests/e2e/new-steps.spec.ts");
    expect(run.out).toContain("1 passed");
  });

  it("a check with storage sets it in the spec, and the check leaves nothing behind", async () => {
    const dark = await checkPage(project, { route: "/themed", viewports: ["desktop"], storage: { local: { theme: "dark" } } });
    expect(dark.results[0]!.problems).toEqual([]);
    // Put back after the check: the same tab is light again.
    await steps([{ action: "goto", url: "/themed" }, { action: "expect", target: { testId: "theme" }, text: "light" }]);
    expect(saveAsTest(project, { name: "themed" }).ok).toBe(true);
    const spec = readFileSync(specFile("themed"), "utf8");
    expect(spec).toContain('const before = await setStorage(page, {"local":{"theme":"dark"},"session":{}});');
    expect(spec).toContain("await setStorage(page, before);");
    expect((await playwright("tests/e2e/themed.spec.ts")).status).toBe(0);
  });

  it("a check with a frozen clock and a seed keeps them in the spec, as its own test", async () => {
    await checkPage(project, { route: "/dynamic", viewports: ["desktop"] });
    await steps([{ action: "goto", url: "/about" }]);
    const r = saveAsTest(project, { name: "steady" });
    expect(r.lines[0]).toContain("· 2 tests ·");
    const spec = readFileSync(specFile("steady"), "utf8");
    expect(spec).toContain('test.describe("steady (desktop, stable)"');
    expect(spec).toContain('await page.clock.setFixedTime(new Date("2026-01-15T10:00:00Z")); // the config\'s stable.clock');
    expect(spec).toContain("// Math.random from the config's stable.seed");

    // Prove the spec's page really is frozen and seeded: add a check on what the page shows.
    const pinned = spec.replace("expect(problems).toEqual([]);", 'expect(problems).toEqual([]);\n    await expect(page.getByTestId("now")).toHaveText("2026-01-15T10:00:00.000Z");');
    expect(pinned).not.toBe(spec);
    writeFileSync(specFile("steady"), pinned);
    const run = await playwright("tests/e2e/steady.spec.ts");
    expect(run.out).toContain("2 passed");
  });

  it("a run with motion on is saved with motion on", async () => {
    const list: Step[] = [
      { action: "goto", url: "/themed" },
      { action: "expect", target: { testId: "motion" }, text: "full" },
    ];
    await runFlow(project, { steps: list, role: "guest", timeout: 1500, motion: true });
    await steps([{ action: "goto", url: "/themed" }, { action: "expect", target: { testId: "motion" }, text: "reduced" }]);
    const r = saveAsTest(project, { name: "moving" });
    expect(r.lines[0]).toContain("· 2 tests ·");
    const spec = readFileSync(specFile("moving"), "utf8");
    expect(spec).toContain('test.describe("moving (desktop, motion)"');
    expect(spec).toContain('contextOptions: { reducedMotion: "no-preference" }, // ran with motion: true');
    expect(spec).toContain('contextOptions: { reducedMotion: "reduce" },');
    const run = await playwright("tests/e2e/moving.spec.ts");
    expect(run.out).toContain("2 passed");
  });

  it("a URL from an env var stays an env ref, and the token never reaches the file", async () => {
    await steps([{ action: "goto", url: { env: "UITEST_FIXTURE_LINK" } }, { action: "expect", target: { role: "heading", name: "Magic link" } }]);
    expect(saveAsTest(project, { name: "magic" }).ok).toBe(true);
    const spec = readFileSync(specFile("magic"), "utf8");
    expect(spec).toContain("await page.goto(process.env.UITEST_FIXTURE_LINK!);");
    expect(spec).not.toContain("correct-token-1234");
    expect((await playwright("tests/e2e/magic.spec.ts")).status).toBe(0);
  });
});

describe("what gets saved", () => {
  const goAbout: Step = { action: "goto", url: "/about" };
  const seeAbout: Step = { action: "expect", target: { role: "heading", name: "About" } };

  it("the next save starts after the last one", async () => {
    await steps([goAbout]);
    expect(saveAsTest(project, { name: "first" }).ok).toBe(true);
    expect(saveAsTest(project, { name: "second" }).lines[0]).toContain("nothing to save: no steps since the last save");
    await steps([goAbout, seeAbout]);
    expect(saveAsTest(project, { name: "second" }).lines[0]).toContain("· 2 steps");
  });

  it("picks exact steps by id", async () => {
    const { ran } = await steps([goAbout, seeAbout, { action: "expect", target: { role: "heading", name: "About" }, text: "About" }]);
    const ids = ran.map((r) => r.entry.id);
    const r = saveAsTest(project, { name: "picked", steps: [ids[0]!, ids[2]!] });
    expect(r.lines[0]).toContain("· 2 steps");
    expect(readFileSync(specFile("picked"), "utf8")).toContain("toContainText");
    expect(readFileSync(specFile("picked"), "utf8")).not.toContain("toBeVisible");
  });

  it("refuses unknown or failed ids", async () => {
    const { ran } = await steps([goAbout, { action: "expect", target: { role: "heading", name: "Nope" } }]);
    expect(() => saveAsTest(project, { name: "x", steps: ["s999999"] })).toThrow("no step s999999");
    expect(() => saveAsTest(project, { name: "x", steps: [ran[1]!.entry.id] })).toThrow("failed, so a test made from it would fail too");
  });

  it("steps that carried on from an earlier page open it first", async () => {
    const first = await steps([goAbout]);
    await steps([seeAbout]);
    const id = first.ran[0]!.entry.id;
    const later = stepLog.forProject(project.root).find((e) => e.id !== id)!.id;
    const r = saveAsTest(project, { name: "carry", steps: [later] });
    expect(r.lines.join("\n")).toContain("carried on from /about, so the test opens that first");
    expect(readFileSync(specFile("carry"), "utf8")).toContain('await page.goto("/about");');
    expect((await playwright("tests/e2e/carry.spec.ts")).status).toBe(0);
  });

  it("warns when the picked steps relied on steps that aren't in the test", async () => {
    const { ran } = await steps([
      { action: "goto", url: "/long" },
      { action: "scroll", y: 646 },
      { action: "expect", target: { role: "heading", name: "Long page" }, inViewport: false },
      { action: "expect", scrollY: 646 },
    ]);
    const [, scroll, , check] = ran.map((r) => r.entry.id);
    const r = saveAsTest(project, { name: "relied", steps: [check!] });
    const out = r.lines.join("\n");
    expect(out).toContain(`note: WARNING: ${scroll} scroll to y 646 ran on that page first and isn't in the test.`);
    expect(out).toContain("A fresh page won't have what it did (scroll position, typed text, a login), so the test may fail. Add it to steps");
    // Steps that only look aren't listed: leaving them out changes nothing.
    expect(out).not.toContain("in viewport");

    // With the scroll picked too there's nothing to warn about.
    const full = saveAsTest(project, { name: "relied-full", steps: [scroll!, check!] });
    expect(full.lines.join("\n")).not.toContain("WARNING");
    expect((await playwright("tests/e2e/relied-full.spec.ts")).status).toBe(0);
  });

  it("won't write a token typed into a plain goto URL", async () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const { ran } = await steps([{ action: "goto", url: `/about?t=${jwt}` }, { action: "expect", target: { role: "heading", name: "About" } }]);
    const r = saveAsTest(project, { name: "jwt" });
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toContain(`not saved: ${ran[0]!.entry.id} holds what looks like a login token (a JWT starting eyJhbG…)`);
    expect(r.lines[0]).toContain('{ env: "NAME" }');
    expect(r.lines.join("\n")).not.toContain(jwt.slice(0, 20));
    expect(existsSync(specFile("jwt"))).toBe(false);
    // Nor as the page a later step carried on from.
    expect(() => saveAsTest(project, { name: "jwt", steps: [ran[1]!.entry.id] })).toThrow("URL looks like it holds a token");
  });

  it("never opens a page whose URL holds a secret", async () => {
    await steps([{ action: "goto", url: { env: "UITEST_FIXTURE_LINK" } }]);
    await steps([{ action: "expect", target: { role: "heading", name: "Magic link" } }]);
    const later = stepLog.forProject(project.root).at(-1)!.id;
    expect(() => saveAsTest(project, { name: "secret", steps: [later] })).toThrow("URL holds a secret");
  });

  it("won't write a secret typed in as plain text", async () => {
    await steps([{ action: "goto", url: "/form" }, { action: "fill", target: { label: "Password" }, value: "correct-horse" }]);
    const r = saveAsTest(project, { name: "leak" });
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toContain("would contain the value of an env var");
    expect(existsSync(specFile("leak"))).toBe(false);
  });

  it("custom fn steps leave a comment and a note", async () => {
    await flow("with-fn");
    const r = saveAsTest(project, { name: "custom" });
    expect(r.lines.join("\n")).toContain("custom fn step can't be copied");
    expect(readFileSync(specFile("custom"), "utf8")).toContain("add it by hand");
  });

  it("won't replace a spec unless told", async () => {
    await steps([goAbout]);
    saveAsTest(project, { name: "same" });
    await steps([goAbout]);
    expect(saveAsTest(project, { name: "same" }).lines[0]).toContain("already exists, so nothing was changed");
    expect(saveAsTest(project, { name: "same", overwrite: true }).ok).toBe(true);
  });

  it("nothing logged says so", () => {
    expect(saveAsTest(project, { name: "empty" }).lines[0]).toContain("nothing to save");
  });
});

describe("work mode", () => {
  it("saves in the git folder, out of lint's reach, and still runs", async () => {
    rmSync(WORK, { recursive: true, force: true });
    mkdirSync(WORK, { recursive: true });
    writeFileSync(join(WORK, "index.html"), '<!doctype html><html lang="en"><title>Work</title><body><main><h1>Work app</h1></main></body></html>');
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: WORK, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    await initProject({ dir: WORK, mode: "work", installBrowser: false }, WORK);

    const work = await resolveProject({ cwd: WORK });
    await steps([{ action: "goto", url: "/" }, { action: "expect", target: { role: "heading", name: "Work app" } }], {}, work);
    const r = saveAsTest(work, { name: "home" });
    expect(r.lines[0]).toContain("saved .git/uitest/tests/home.spec.ts");
    expect(git("status", "--porcelain")).toBe("");

    // Run the exact command the report gave. A failure would write test-results/, so make it fail too.
    expect(r.lines[1]).toBe("run it with the app running: npx playwright test .git/uitest/tests/home.spec.ts --output=.git/uitest/test-results");
    const run = await playwright(".git/uitest/tests/home.spec.ts", WORK, "--output=.git/uitest/test-results");
    expect(run.out).toContain("1 passed");

    const spec = join(WORK, ".git", "uitest", "tests", "home.spec.ts");
    writeFileSync(spec, readFileSync(spec, "utf8").replace("Work app", "Not there"));
    expect((await playwright(".git/uitest/tests/home.spec.ts", WORK, "--output=.git/uitest/test-results")).status).toBe(1);
    expect(git("status", "--porcelain")).toBe(""); // not even test-results/
    await appManager.stop(work.root);
  });
});

describe("generated code", () => {
  it("locators match what uitest itself uses", () => {
    expect(locatorCode({ role: "button", name: "Save", exact: true })).toBe('page.getByRole("button", { name: "Save", exact: true })');
    expect(locatorCode({ role: "link", name: /home/i })).toBe('page.getByRole("link", { name: /home/i })');
    expect(locatorCode({ label: "Email" })).toBe('page.getByLabel("Email")');
    expect(locatorCode({ testId: "plan" })).toBe('page.getByTestId("plan")');
    expect(locatorCode({ text: "Hi", exact: true })).toBe('page.getByText("Hi", { exact: true })');
    expect(locatorCode({ placeholder: "Search" })).toBe('page.getByPlaceholder("Search")');
    expect(locatorCode({ css: ".x", nth: 2 })).toBe('page.locator(".x").nth(2)');
  });

  it("wildcard URLs become a pattern that works on any host", () => {
    const [code] = stepCode({ action: "expect", url: "/users/*" });
    expect(code).toBe(String.raw`await expect(page).toHaveURL(/^https?:\/\/[^/]+\/users\/[^/]*\/?$/);`);
    const pattern = new RegExp(/toHaveURL\(\/(.*)\/\)/.exec(code!)![1]!);
    expect(pattern.test("http://localhost:3000/users/42")).toBe(true);
    expect(pattern.test("http://localhost:3000/users/42/edit")).toBe(false);
  });

  it("URLs in a spec match exactly when the run matched (same matcher: `**/`, trailing slash, exact paths)", () => {
    const literal = (url: string) => {
      const [code] = stepCode({ action: "expect", url });
      return new RegExp(/toHaveURL\(\/(.*)\/\)/.exec(code!)![1]!);
    };
    const base = "http://localhost:3000";
    const cases: [string, string, boolean][] = [
      ["/app", "**/app", true],
      ["/shop/orders/403/items/", "/shop/orders/403/items*", true],
      ["/users.html?deleted=91553f93", "**/users.html?deleted=*", true],
      ["/welcome/", "/welcome", true],
      ["/welcome?plan=pro", "/welcome", false],
      ["/x/y", "/x", false],
    ];
    for (const [path, url, want] of cases) {
      expect(literal(url).test(`${base}${path}`), `${url} on ${path}`).toBe(want);
      expect(urlMatches(`${base}${path}`, url, base), `runner: ${url} on ${path}`).toBe(want);
    }
    // A path still matches on any host (the spec's TEST_BASE_URL can differ from the app's address).
    expect(literal("/welcome").test("https://staging.example.com/welcome")).toBe(true);
  });

  it("strange text can't break out of the string", () => {
    const [code] = stepCode({ action: "fill", target: { label: 'say "hi"' }, value: "line\nbreak `${x}`" });
    expect(code).toBe(String.raw`await page.getByLabel("say \"hi\"").fill("line\nbreak ` + "`${x}`" + `");`);
  });
});
