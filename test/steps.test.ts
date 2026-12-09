import { resolve } from "node:path";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { browserPool } from "../src/browser/pool.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import { stepSchema } from "../src/config/schema.js";
import type { Step } from "../src/config/types.js";
import { flowFromConfig, FlowSetupError, motionNote, runFlow } from "../src/steps/flow.js";
import { stepLog } from "../src/steps/log.js";
import { formatFlowReport } from "../src/steps/report.js";
import { urlMatches } from "../src/steps/runner.js";
import { stepErrors } from "../src/tools/steps.js";

const FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "static");
let project: ResolvedProject;

beforeAll(async () => {
  process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
  project = await resolveProject({ cwd: FIXTURE });
});

afterAll(async () => {
  await browserPool.closeAll();
  appManager.stopAllSync();
});

/** Run steps (or a config flow) and return the report without the one-off "started the app" line. */
async function run(stepsOrFlow: Step[] | string, extra: { role?: string; timeout?: number } = {}) {
  const flow: { steps: Step[]; name?: string; role?: string; motion?: boolean; relogin?: boolean } =
    typeof stepsOrFlow === "string" ? { name: stepsOrFlow, ...flowFromConfig(project, stepsOrFlow) } : { steps: stepsOrFlow };
  const result = await runFlow(project, { ...flow, role: extra.role ?? flow.role ?? "guest", timeout: extra.timeout ?? 1500 });
  const report = formatFlowReport(result, project.root)
    .split("\n")
    .filter((l) => !l.startsWith("(started the app"))
    .join("\n");
  return { result, report };
}

describe("flows from the config", () => {
  it("a passing flow is one line plus where it ended", async () => {
    const { report, result } = await run("signup");
    expect(report).toMatch(/^flow "signup" · OK · 8 steps \(s\d+–s\d+\) · [\d.]+m?s\nnow on \/welcome\?plan=pro "Welcome"$/);
    expect(result.screenshotPath).toBeUndefined();
    expect(result.tracePath).toBeUndefined();
  });

  it("a broken flow points at the exact step, with what's there instead", async () => {
    const { report, result } = await run("signup-typo");
    const id = result.failed!.entry.id;
    expect(report.split("\n")[0]).toMatch(new RegExp(`^flow "signup-typo" · FAILED at step 6 of 7 \\(${id}\\) · `));
    expect(report).toContain(`  ✗ ${id} click button "Create acount"\n    → no element matches button "Create acount" (waited 1.5s). Buttons on the page: "Create account", `);
    expect(report).toContain("  ✓ s");
    expect(report).toMatch(/✓ s\d+–s\d+ \(2 steps\)/); // early passes folded
    expect(report).toContain('fill label "Password" with $UITEST_FIXTURE_PASSWORD'); // never the secret
    expect(report).not.toContain("correct-horse");
    expect(report).toContain("(1 more step not run)");
    expect(report).toContain('now on /form "Sign up"');
    expect(report).toMatch(/screenshot: \.uitest\/screenshots\/flow-signup-typo-desktop-failed\.png/);
    expect(report).toMatch(/trace: \.uitest\/traces\/.*flow-signup-typo-desktop\.zip/);
    expect(report.split("\n").length).toBeLessThan(15);
  });

  it("fn steps run with the page", async () => {
    expect((await run("with-fn")).report).toMatch(/^flow "with-fn" · OK · 2 steps/);
  });

  it("a missing env var stops it before anything runs", async () => {
    delete process.env.UITEST_FIXTURE_PASSWORD;
    try {
      await expect(run("signup")).rejects.toThrow(FlowSetupError);
      await expect(run("signup")).rejects.toThrow(/env var UITEST_FIXTURE_PASSWORD isn't set \(step 3: fill label "Password" with \$UITEST_FIXTURE_PASSWORD\)/);
    } finally {
      process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
    }
  });

  it("unknown flow lists the real ones", () => {
    expect(() => flowFromConfig(project, "nope")).toThrow('no flow "nope". Flows: signup, signup-typo, dashboard, with-fn');
  });
});

describe("failure messages", () => {
  const onForm = (...steps: Step[]) => run([{ action: "goto", url: "/form" }, ...steps]);
  const why = async (...steps: Step[]) => (await onForm(...steps)).result.failed?.outcome.error;

  it("disabled", async () => {
    expect(await why({ action: "click", target: { role: "button", name: "Delete account" } })).toBe('button "Delete account" is disabled (waited 1.5s)');
  });

  it("covered by another element", async () => {
    expect(await why({ action: "click", target: { role: "button", name: "Covered" } })).toMatch(/^button "Covered" is covered by <span class="cover">/);
  });

  it("uncovered: says what's on top, or that it's off-screen (inViewport passed under a drawer)", async () => {
    const covered = { role: "button", name: "Covered" } as const;
    expect(await why({ action: "expect", target: covered, inViewport: true }, { action: "expect", target: covered, uncovered: true })).toBe(
      'expected button "Covered" to be uncovered, but span.cover is on top of it (waited 1.5s).',
    );
    const ok = await onForm(
      { action: "expect", target: covered, uncovered: false },
      { action: "expect", target: { role: "button", name: "Create account" }, uncovered: true },
    );
    expect(ok.report).toMatch(/· OK · 3 steps/);
    expect(await why({ action: "expect", target: { role: "button", name: "Create account" }, uncovered: false })).toBe(
      'expected button "Create account" to be covered, but nothing is on top of it (waited 1.5s).',
    );
    const offscreen = await run([
      { action: "goto", url: "/long" },
      { action: "expect", target: { role: "button", name: "Back to top", exact: true }, uncovered: true },
    ]);
    expect(offscreen.result.failed?.outcome.error).toBe('expected button "Back to top" (exact) to be uncovered, but it\'s off-screen (waited 1.5s).');
  });

  it("label typo suggests the closest field first", async () => {
    expect(await why({ action: "fill", target: { label: "Emial" }, value: "x" })).toMatch(/^no element matches label "Emial" \(waited 1\.5s\)\. Fields on the page: "Email", "Password", "Plan", "I agree to the terms"$/);
  });

  it("several matches", async () => {
    expect(await why({ action: "click", target: { role: "button" } })).toBe('4 elements match button: "Create account", "Cancel", "Delete account", "Covered". Use a more exact name, exact: true, or nth');
  });

  it("nth out of range", async () => {
    expect(await why({ action: "click", target: { role: "heading", nth: 3 } })).toBe("only 1 element match heading, so nth=3 doesn't exist");
  });

  it("bad select option lists the options", async () => {
    expect(await why({ action: "select", target: { label: "Plan" }, value: "gold" })).toBe('that option isn\'t in label "Plan". Options: free (Free), pro (Pro)');
  });

  it("expect text says what it found", async () => {
    expect(await why({ action: "expect", target: { testId: "status" }, text: "Done" })).toBe(
      'expected testId "status" to contain "Done", but it says "Fill in the form" (waited 1.5s).',
    );
  });

  it("expect url and title", async () => {
    expect(await why({ action: "expect", url: "/welcome" })).toBe("expected url /welcome, but it's /form (waited 1.5s).");
    expect(await why({ action: "expect", title: "Welcome" })).toBe('expected title "Welcome", but it\'s "Sign up" (waited 1.5s).');
  });

  it("expect a missing element lists candidates", async () => {
    expect(await why({ action: "expect", target: { role: "heading", name: "Welcome" } })).toBe(
      'expected heading "Welcome" to be visible, but no element matches it (waited 1.5s). Headings on the page: "Sign up"',
    );
  });

  it("expect state", async () => {
    expect(await why({ action: "expect", target: { role: "button", name: "Create account" }, state: "enabled" })).toBe(
      'expected button "Create account" to be enabled, but it\'s disabled (waited 1.5s).',
    );
    expect((await onForm({ action: "expect", target: { role: "button", name: "Delete account" }, state: "disabled" })).result.failed).toBeUndefined();
  });

  it("goto to a missing page passes but notes the status", async () => {
    const { report } = await run([{ action: "goto", url: "/nope" }]);
    expect(report).toMatch(/· OK · 1 step/);
    expect(report).toMatch(/s\d+ goto \/nope · responded 404/);
  });

  it("a blank tab needs a goto first", async () => {
    // `viewer` is a guest-like role no other test here uses, so its tab is fresh.
    const { result } = await run([{ action: "click", target: { text: "x" } }], { role: "viewer" });
    expect(result.failed?.outcome.error).toBe("the tab is blank. Start with a goto step");
  });
});

describe("sessions and the step log", () => {
  it("a later call continues in the same tab", async () => {
    await run([{ action: "goto", url: "/form" }]);
    const { report } = await run([{ action: "expect", target: { role: "heading", name: "Sign up" } }]);
    expect(report).toMatch(/· OK · 1 step/);
  });

  it("page errors during the steps are reported", async () => {
    const { report } = await run([{ action: "goto", url: "/bugs" }]);
    expect(report).toMatch(/· OK · 1 step \(s\d+\) · .* · \d problems seen/);
    expect(report).toContain("seen while running:\n");
    expect(report).toContain("  - uncaught errors: Planted uncaught error");
    expect(report).toContain("  - failed requests: 404 GET /missing.png");
  });

  it("every step is logged with an id, source and env refs (not secrets)", async () => {
    const before = stepLog.forProject(project.root).length;
    await run("signup");
    const logged = stepLog.forProject(project.root).slice(before);
    expect(logged.map((e) => e.source)).toEqual(Array(8).fill("flow:signup"));
    expect(new Set(logged.map((e) => e.id)).size).toBe(8);
    expect(logged.every((e) => e.ok)).toBe(true);
    expect(JSON.stringify(logged)).not.toContain("correct-horse");
    expect(logged[2]!.step).toEqual({ action: "fill", target: { label: "Password" }, value: { env: "UITEST_FIXTURE_PASSWORD" } });
    expect(logged.at(-1)!.url).toMatch(/\/welcome\?plan=pro$/);
  });
});

describe("helpers", () => {
  const base = "http://localhost:4310";
  it("urlMatches: exact, wildcards, regex", () => {
    expect(urlMatches(`${base}/welcome?plan=pro`, "/welcome?plan=pro", base)).toBe(true);
    expect(urlMatches(`${base}/welcome?plan=pro`, "/welcome", base)).toBe(false);
    expect(urlMatches(`${base}/users/42`, "/users/*", base)).toBe(true);
    expect(urlMatches(`${base}/users/42/edit`, "/users/*", base)).toBe(false);
    expect(urlMatches(`${base}/users/42/edit`, "/users/**", base)).toBe(true);
    expect(urlMatches(`${base}/a.b`, "/a*b", base)).toBe(true);
    expect(urlMatches(`${base}/x`, /\/x$/, base)).toBe(true);
  });

  // The shapes of 4 patterns that failed in real use (a Next app with trailingSlash, a static prototype).
  it("urlMatches: `**/` matches zero folders, like Playwright", () => {
    expect(urlMatches(`${base}/app`, "**/app", base)).toBe(true);
    expect(urlMatches(`${base}/app`, "**/app**", base)).toBe(true);
    expect(urlMatches(`${base}/shop/orders/403/items/`, "**/shop/orders/403/items**", base)).toBe(true);
    expect(urlMatches(`${base}/users.html?deleted=91553f93-aaaa`, "**/users.html?deleted=*", base)).toBe(true);
    expect(urlMatches(`${base}/a/b/app`, "**/app", base)).toBe(true);
    expect(urlMatches(`${base}/xapp`, "**/app", base)).toBe(false);
    expect(urlMatches(`${base}/app/more`, "**/app", base)).toBe(false);
    expect(urlMatches(`${base}/app`, "/**/app", base)).toBe(true);
  });

  it("urlMatches: a trailing slash is optional on both sides", () => {
    expect(urlMatches(`${base}/shop/orders/403/items/`, "/shop/orders/403/items*", base)).toBe(true);
    expect(urlMatches(`${base}/shop/orders/403/items/`, "/shop/orders/403/items", base)).toBe(true);
    expect(urlMatches(`${base}/x`, "/x/", base)).toBe(true);
    expect(urlMatches(`${base}/x/?a=1`, "/x?a=1", base)).toBe(true);
    expect(urlMatches(`${base}/`, "/", base)).toBe(true);
    expect(urlMatches(`${base}/x/y`, "/x", base)).toBe(false);
    expect(urlMatches(`${base}/x//`, "/x", base)).toBe(false);
  });

  it("bad step input reads like a config error, 1-based", () => {
    const r = z.array(stepSchema).safeParse([{ action: "goto", url: "/" }, { action: "click", target: {} }, { action: "jump" }], { reportInput: true });
    expect(stepErrors(r.error!)).toBe(
      "step 2 target: needs one of role, label, testId, text, placeholder, css; step 3: unknown action \"jump\" (expected goto, back, forward, storage, click, fill, select, press, scroll, expect, wait, fn)",
    );
  });
});


describe("motion", () => {
  const themed: Step = { action: "goto", url: "/themed" };
  const says = (testId: string, text: string): Step => ({ action: "expect", target: { testId }, text });
  const backToTop: Step[] = [
    { action: "goto", url: "/long" },
    { action: "scroll", to: "bottom" },
    { action: "click", target: { role: "button", name: "Back to top", exact: true } },
    { action: "expect", scrollY: 0 },
  ];

  it("is off by default: the app sees reduced motion and transitions take no time", async () => {
    const { report } = await run([themed, says("motion", "reduced"), says("fade-time", "0s")]);
    expect(report).toMatch(/· OK · 3 steps/);
    expect(report).not.toContain("note:");
  });

  it("motion: true leaves it on, and the next run is steady again", async () => {
    const on = await runFlow(project, { steps: [themed, says("motion", "full"), says("fade-time", "2s")], role: "guest", timeout: 1500, motion: true });
    const report = formatFlowReport(on, project.root);
    expect(report).toMatch(/· OK · 3 steps/);
    expect(report).toContain("note: ran with motion on");
    expect(on.ran.every((r) => r.entry.motion === true)).toBe(true);
    // Same tab, no reload needed for the switch to go back.
    expect((await run([themed, says("motion", "reduced"), says("fade-time", "0s")])).report).toMatch(/· OK · 3 steps/);
  });

  it("with motion on, the end screenshot catches a transition part-way", async () => {
    const fade: Step[] = [themed, { action: "click", target: { role: "button", name: "Fade out" } }];
    // All with motion on: the page prints the motion setting, so on vs off never look the same.
    const shot = async (steps: Step[]) =>
      (await runFlow(project, { steps, role: "guest", timeout: 1500, motion: true, screenshot: true })).screenshot!;
    const before = await shot([themed]);
    const mid = await shot(fade);
    const after = await shot([...fade, { action: "wait", ms: 2300 }]);
    expect(before.equals(after)).toBe(false);
    expect(mid.equals(before)).toBe(false);
    expect(mid.equals(after)).toBe(false);
  });

  it("with motion on, the failure screenshot keeps motion on too (a banner showed its reduced-motion layout)", async () => {
    const shot = async (steps: Step[]) => {
      const r = await runFlow(project, { steps, role: "guest", timeout: 500, motion: true, screenshot: true });
      return { failed: !!r.failed, png: r.screenshot!, path: r.screenshotPath! };
    };
    // themed.html's "Motion now:" line follows the live setting, so a shot taken after motion went back off differs.
    const passed = await shot([themed]);
    const failed = await shot([themed, { action: "expect", target: { testId: "not-there" } }]);
    expect(passed.failed).toBe(false);
    expect(failed.failed).toBe(true);
    expect(failed.path).toMatch(/-failed\.png$/);
    expect(failed.png.equals(passed.png)).toBe(true);
    // And the tab is steady again afterwards.
    expect((await run([themed, says("motion", "reduced")])).report).toMatch(/· OK · 2 steps/);
  });

  it("a real smooth scroll passes with motion on", async () => {
    const result = await runFlow(project, { steps: backToTop, role: "guest", timeout: 5000, motion: true });
    expect(formatFlowReport(result, project.root)).toMatch(/· OK · 4 steps/);
  });

  it("a scroll check after a click says it didn't test the animation", async () => {
    const { report } = await run(backToTop);
    expect(report).toMatch(/· OK · 4 steps/);
    expect(report).toContain("note: motion is off, so animations and smooth scrolling were skipped");
    expect(report).toContain("Pass motion: true to test the animated path");
  });

  it("the note only shows up when it matters", () => {
    expect(motionNote([themed], true)).toContain("ran with motion on");
    expect(motionNote([themed], false)).toBeUndefined();
    // uitest's own scroll step is instant either way, so a check after it tests nothing animated.
    expect(motionNote([themed, { action: "scroll", to: "bottom" }, { action: "expect", scrollY: 0 }], false)).toBeUndefined();
  });
});

describe("back, forward, storage and heading level", () => {
  it("back and forward move through the tab's history", async () => {
    const { report } = await run([
      { action: "goto", url: "/about" },
      { action: "goto", url: "/long" },
      { action: "back" },
      { action: "expect", url: "/about" },
      { action: "forward" },
      { action: "expect", url: "/long" },
    ]);
    expect(report).toMatch(/· OK · 6 steps/);
  });

  it("back keeps the scroll position, which is what it's for", async () => {
    const { report } = await run([
      { action: "goto", url: "/long" },
      { action: "scroll", y: 700 },
      { action: "goto", url: "/about" },
      { action: "back" },
      { action: "expect", scrollY: 700 },
    ]);
    expect(report).toMatch(/· OK · 5 steps/);
  });

  it("forward with nowhere to go says so", async () => {
    const { report } = await run([{ action: "goto", url: "/about" }, { action: "forward" }]);
    expect(report).toContain("✗");
    expect(report).toContain("nowhere to go forward to");
  });

  it("storage set before a goto is there when the app loads", async () => {
    const { report } = await run([
      { action: "storage", local: { theme: "dark" }, session: { force_event: "xmas" } },
      { action: "goto", url: "/themed" },
      { action: "expect", target: { testId: "theme" }, text: "dark" },
      { action: "expect", target: { testId: "event" }, text: "xmas" },
      { action: "storage", local: { theme: null }, session: { force_event: null } },
      { action: "goto", url: "/themed" },
      { action: "expect", target: { testId: "theme" }, text: "light" },
      { action: "expect", target: { testId: "event" }, text: "none" },
    ]);
    expect(report).toMatch(/· OK · 8 steps/);
  });

  it("storage reads well, without its values", async () => {
    const { describeStep } = await import("../src/steps/describe.js");
    expect(describeStep({ action: "storage", local: { theme: "dark", lang: "en" }, session: { force_event: "xmas" } })).toBe(
      "storage localStorage theme, lang, sessionStorage force_event",
    );
    expect(describeStep({ action: "back" })).toBe("back");
  });

  it("heading level picks one heading out of several", async () => {
    const { report } = await run([
      { action: "goto", url: "/long" },
      { action: "expect", target: { role: "heading", level: 1 }, text: "Long page" },
      { action: "expect", target: { role: "heading", level: 2 }, text: "Bottom of the page" },
    ]);
    expect(report).toMatch(/· OK · 3 steps/);
    const { describeTarget } = await import("../src/steps/describe.js");
    expect(describeTarget({ role: "heading", level: 2, name: "Bottom" })).toBe('heading (level 2) "Bottom"');
  });

  it("bad new steps read like config errors", () => {
    const parse = (step: unknown) => {
      const r = z.array(stepSchema).safeParse([step], { reportInput: true });
      return r.success ? "ok" : stepErrors(r.error);
    };
    expect(parse({ action: "storage" })).toContain("storage needs a key in local or session");
    expect(parse({ action: "storage", local: { theme: 1 } })).toContain("theme");
    expect(parse({ action: "click", target: { role: "button", level: 2 } })).toContain('`level` only works with role: "heading"');
    expect(parse({ action: "click", target: { role: "heading", colour: "red" } })).toContain('unknown key "colour"');
    expect(parse({ action: "back" })).toBe("ok");
  });

  it("a token typed into a goto URL gets a note", async () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const { report } = await run([{ action: "goto", url: `/about?t=${jwt}` }]);
    expect(report).toContain('note: step 1\'s URL looks like it holds a token. Put the URL in an env var and use goto { env: "NAME" }');
  });

  it("a scroll the page moves again says where it landed", async () => {
    const { report } = await run([
      { action: "goto", url: "/snap" },
      { action: "scroll", y: 260 },
    ]);
    expect(report).toMatch(/scroll to y 260 · landed at y \d+/);
    expect(report).not.toContain("landed at y 260");
  });
});

describe("browser crash", () => {
  it("is a crash, not a failed step: nothing re-runs, and the next call gets a working browser", async () => {
    const { report, result } = await run([
      { action: "goto", url: "/form.html" },
      { action: "fn", run: async ({ page }) => void (await page.goto("chrome://crash").catch(() => {})) },
      { action: "click", target: { role: "button", name: "Create account" } },
      { action: "expect", target: { role: "heading", name: "Sign up" } },
    ]);
    expect(result.failed).toBeUndefined();
    expect(report.split("\n")[0]).toMatch(/^steps · CRASHED after step 2 of 4 · /);
    expect(report).toMatch(/✗ the browser crashed during step 3 \(click button "Create account"\): .+\. uitest closed it, and the next call starts a new one/);
    expect(report).toContain("(2 more steps not run)");
    expect(report).not.toContain("screenshot:"); // a dead tab can't be shot: no path to an old file

    const again = await run([{ action: "goto", url: "/form.html" }, { action: "expect", target: { role: "heading", name: "Sign up" } }]);
    expect(again.report.split("\n")[0]).toMatch(/^steps · OK · 2 steps/);
  });
});

describe("next fixture", () => {
  it("a failed step on a page with an error overlay folds the overlay into the error", async () => {
    const next = await resolveProject({ cwd: resolve(import.meta.dirname, "..", "fixtures", "next") });
    const result = await runFlow(next, {
      steps: [{ action: "goto", url: "/client-error" }, { action: "expect", target: { role: "heading", name: "Dashboard" } }],
      role: "guest",
      timeout: 1500,
    });
    const report = formatFlowReport(result, next.root);
    expect(report).toContain('Headings on the page: "Client error"');
    expect(report).toContain("  - console errors: Planted client console error [in Next.js overlay]");
    expect(report).not.toContain("page shows an error overlay");
  });
});

describe("scrolling", () => {
  const go: Step = { action: "goto", url: "/long" };
  const top = { role: "heading", name: "Long page" };
  const bottom = { role: "heading", name: "Bottom of the page" };
  const box = { testId: "box" };

  it("visible passes off-screen, inViewport doesn't", async () => {
    expect((await run([go, { action: "expect", target: bottom, state: "visible" }])).report).toMatch(/· OK ·/);
    const { report } = await run([go, { action: "expect", target: bottom, inViewport: true }]);
    expect(report).toContain(`expected heading "Bottom of the page" to be in the viewport, but it's off-screen`);
  });

  it("scroll to bottom and back", async () => {
    const { report } = await run([
      go,
      { action: "scroll", to: "bottom" },
      { action: "expect", target: bottom, inViewport: true },
      { action: "expect", target: top, inViewport: false },
      { action: "scroll", to: "top" },
      { action: "expect", scrollY: 0 },
      { action: "expect", target: top, inViewport: true },
    ]);
    expect(report).toMatch(/· OK · 7 steps/);
    expect(report).not.toContain("didn't move");
  });

  it("scroll to a y value, and expect says what it really is", async () => {
    const steps: Step[] = [go, { action: "scroll", y: 500 }, { action: "expect", scrollY: 500 }];
    expect((await run(steps)).report).toMatch(/· OK · 3 steps/);
    const { report } = await run([...steps, { action: "expect", scrollY: 0 }]);
    expect(report).toContain("expected scrollY 0, but it's 500");
    expect(report).toContain("✗");
  });

  it("scroll to an element", async () => {
    expect((await run([go, { action: "scroll", target: bottom }, { action: "expect", target: bottom, inViewport: true }])).report).toMatch(/· OK ·/);
  });

  it("past the end of the page: says where it stopped", async () => {
    const { report } = await run([go, { action: "scroll", y: 999999 }]);
    expect(report).toMatch(/· OK ·/);
    expect(report).toMatch(/scroll to y 999999 · stopped at y \d+, the end of the page/);
  });

  it("a page too short to scroll says so (this gave a false pass before)", async () => {
    const { report } = await run([{ action: "goto", url: "/about" }, { action: "scroll", to: "bottom" }]);
    expect(report).toContain("scroll to bottom · didn't move: the page has nothing to scroll. If it scrolls inside an element, pass that as target");
  });

  it("scroll inside an element", async () => {
    const end = { text: "Box end" };
    const { report } = await run([
      go,
      { action: "scroll", target: box },
      { action: "expect", target: end, inViewport: false },
      { action: "scroll", target: box, to: "bottom" },
      { action: "expect", target: end, inViewport: true },
      { action: "scroll", target: box, y: 200 },
      { action: "expect", target: box, scrollY: 200 },
    ]);
    expect(report).toMatch(/· OK · 7 steps/);
  });

  it("an element that doesn't scroll says so", async () => {
    const { report } = await run([go, { action: "scroll", target: bottom, to: "bottom" }]);
    expect(report).toContain(`didn't move: heading "Bottom of the page" has nothing to scroll`);
  });

  it("a real back-to-top passes, even a moment later; a broken one fails", async () => {
    const steps = (name: string): Step[] => [
      go,
      { action: "scroll", to: "bottom" },
      { action: "click", target: { role: "button", name, exact: true } },
      { action: "expect", scrollY: 0 },
    ];
    expect((await run(steps("Back to top"))).report).toMatch(/· OK · 4 steps/);
    expect((await run(steps("Broken back to top"))).report).toMatch(/expected scrollY 0, but it's \d+/);
  });

  it("a missing target gets the usual help", async () => {
    const steps = (extra: object): Step[] => [go, { action: "scroll", target: { label: "Nope" }, ...extra }];
    for (const report of [(await run(steps({}))).report, (await run(steps({ to: "top" }))).report]) {
      expect(report).toContain("FAILED at step 2");
      expect(report).toContain("no element matches");
      expect(report).toContain("waited 1.5s");
    }
  });

  it("steps read well in the log", async () => {
    const { result } = await run([
      go,
      { action: "scroll", to: "bottom" },
      { action: "scroll", target: box, to: "top" },
      { action: "expect", target: bottom, inViewport: true, scrollY: 0 },
    ]);
    const { describeStep } = await import("../src/steps/describe.js");
    expect(result.ran.map((r) => describeStep(r.entry.step)).slice(1)).toEqual([
      "scroll to bottom",
      'scroll testId "box" to top',
      'expect heading "Bottom of the page" in viewport, scrollY 0',
    ]);
  });

  it("bad scroll steps read like config errors", () => {
    const parse = (step: unknown) => {
      const r = z.array(stepSchema).safeParse([step]);
      return r.success ? "ok" : stepErrors(r.error);
    };
    expect(parse({ action: "scroll" })).toContain("scroll needs to, y or target");
    expect(parse({ action: "scroll", to: "top", y: 5 })).toContain("use only one of to, y");
    expect(parse({ action: "scroll", y: -1 })).toContain("y");
    expect(parse({ action: "expect", inViewport: true })).toContain("inViewport/uncovered need a target");
    expect(parse({ action: "expect", uncovered: true })).toContain("inViewport/uncovered need a target");
    expect(parse({ action: "expect", scrollY: 0 })).toBe("ok");
  });
});
