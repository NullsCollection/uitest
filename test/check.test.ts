import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { initProject } from "../src/init/init.js";
import { tempTree } from "./helpers.js";
import { appManager } from "../src/app/manager.js";
import { roleOf } from "../src/auth/roles.js";
import { browserPool } from "../src/browser/pool.js";
import { projectSession } from "../src/browser/project-session.js";
import { stableFor } from "../src/browser/stable.js";
import { resolveViewport } from "../src/browser/viewports.js";
import { formatReport } from "../src/check/report.js";
import { shortUrl } from "../src/check/collect.js";
import { bounceKind } from "../src/check/problems.js";
import { checkPage, resolveRoute, type CheckResult } from "../src/check/run.js";
import { serverLogProblems } from "../src/check/server-log.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import type { LogLine } from "../src/app/logs.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");

afterAll(async () => {
  await browserPool.closeAll();
  appManager.stopAllSync();
});

const projects = new Map<string, ResolvedProject>();
async function check(fixture: string, route: string, viewports?: string[]) {
  let project = projects.get(fixture);
  if (!project) projects.set(fixture, (project = await resolveProject({ cwd: join(FIXTURES, fixture) })));
  const result = await checkPage(project, { route, viewports });
  const report = formatReport(result, project.root);
  // Drop the one-off "started the app" line so assertions don't depend on test order.
  return report
    .split("\n")
    .filter((l) => !l.startsWith("(started the app"))
    .join("\n");
}

describe("static fixture", () => {
  it("clean page: one line, OK", async () => {
    const report = await check("static", "/");
    expect(report).toMatch(/^\/ · OK · desktop [\d.]+m?s, mobile [\d.]+m?s · 200 "Static fixture"$/);
  });

  it("a route's storage is set before the page loads, then put back", async () => {
    const report = await check("static", "/themed");
    expect(report).toMatch(/^\/themed · OK · .* · 200 "Themed \(dark\)"\n\(set for this check: localStorage theme\)$/);

    // The call's storage wins over the route's, key by key, and can add sessionStorage.
    const project = await resolveProject({ cwd: join(FIXTURES, "static") });
    const call = await checkPage(project, { route: "/themed", viewports: ["desktop"], storage: { local: { theme: "sepia" }, session: { force_event: "xmas" } } });
    expect(call.results[0]!.title).toBe("Themed (sepia)");
    expect(formatReport(call, project.root)).toContain("(set for this check: localStorage theme, sessionStorage force_event)");

    // null removes the route's key for one check.
    const off = await checkPage(project, { route: "/themed", viewports: ["desktop"], storage: { local: { theme: null } } });
    expect(off.results[0]!.title).toBe("Themed (light)");
  });

  it("animated page is clean too", async () => {
    expect(await check("static", "/animated")).toMatch(/^\/animated · OK ·/);
  });

  it("every planted bug shows up, in under 30 lines", async () => {
    const report = await check("static", "/bugs");
    expect(report.split("\n").length).toBeLessThan(30);
    expect(report).toContain("· 9 problems ·");
    expect(report).toContain("uncaught errors:\n  - Planted uncaught error");
    expect(report).toContain("console errors:\n  - Planted console error");
    expect(report).toContain("  - 404 GET /missing.png");
    expect(report).toContain("  - failed GET http://127.0.0.1:59999/unreachable (net::ERR_CONNECTION_REFUSED)");
    expect(report).toMatch(/critical button-name/);
    expect(report).toMatch(/critical image-alt/);
    expect(report).toMatch(/serious color-contrast/);
    expect(report).toMatch(/\[desktop\] scrolls sideways: .* 1280px viewport\. Widest: div\.wide/);
    expect(report).toMatch(/\[mobile\] scrolls sideways: .* 390px viewport\. Widest: div\.wide/);
    expect(report).toMatch(/screenshots: \.uitest\/screenshots\/bugs-desktop\.png, \.uitest\/screenshots\/bugs-mobile\.png/);
    expect(report).toMatch(/traces: \.uitest\/traces\/.*-check_bugs-desktop\.zip/);
  });

  it('a11y: "details" lists every element, with colors and ratio for contrast', async () => {
    const short = await check("static", "/bugs");
    expect(short).toContain(`note: a11y: "details" lists every element (with colors and ratios for contrast)`);

    const project = await resolveProject({ cwd: join(FIXTURES, "static") });
    const report = formatReport(await checkPage(project, { route: "/bugs", a11y: "details" }), project.root);
    expect(report).toMatch(/\n {2}- serious color-contrast: .* \(1×\)\n {6}p(\.faint)? "Hard to read text": #c8c8c8 on #ffffff, 1\.\d+:1, needs 4\.5:1\n/);
    expect(report).toMatch(/\n {2}- critical button-name: .* \(1×\)\n {6}button: /);
    expect(report).toMatch(/\n {2}- critical image-alt: .* \(1×\)\n {6}img\S*: Element does not have an alt attribute/);
    expect(report).not.toContain("e.g.");
    expect(report).not.toContain('a11y: "details" lists');
  });

  it("mobile-only overflow is tagged [mobile]", async () => {
    const report = await check("static", "/mobile-overflow");
    expect(report).toContain('[mobile] scrolls sideways: content is 616px wide in a 390px viewport. Widest: div#hero "600px wide"');
    expect(report).not.toContain("[desktop]");
    expect(report).toContain("· 1 problem ·");
  });

  it("finds content too wide for an app shell's main, not a wide table in its own scroller", async () => {
    const report = await check("static", "/inner-overflow");
    // At 390px the 256px sidebar leaves main 134px; the 400px heading sticks out.
    expect(report).toMatch(/\[mobile\] scrolls sideways inside main: content is \d+px wide in a 134px box, so part of it is cut off/);
    expect(report).not.toContain("[desktop]");
    expect(report).not.toContain("table-scroll");
    expect(report).toContain("· 1 problem ·");
  });

  it("finds a stranded element, not carousel slides or screen-reader text", async () => {
    const report = await check("static", "/offscreen", ["desktop"]);
    expect(report).toContain('off-screen to the right, can\'t be reached: p#lost "Nobody can see this"');
    expect(report).not.toMatch(/slide|sr-only|Screen reader/);
  });

  it("a 404 route says so and skips a11y/layout of the error page", async () => {
    const report = await check("static", "/nope", ["desktop"]);
    expect(report).toContain("page:\n  - responded 404");
    expect(report).not.toContain("a11y");
  });

  it("can run a single viewport, or tablet", async () => {
    expect(await check("static", "/", ["tablet"])).toMatch(/^\/ · OK · tablet /);
  });

  it("a page that reloads itself during the checks isn't an a11y problem: they run again", async () => {
    const report = await check("static", "/reloads.html", ["desktop"]);
    expect(report).toMatch(/^\/reloads\.html · OK · desktop /);
    expect(report).toContain("note: the page reloaded by itself during the a11y and layout checks, so they ran again");
  });

  it("a browser that can't open new tabs (axe needs one) isn't an a11y problem: checked again in a new browser", async () => {
    const project = await resolveProject({ cwd: join(FIXTURES, "static") });
    const { app } = await checkPage(project, { route: "/", viewports: ["desktop"] }); // its tab is open now
    const session = await projectSession(project, app, { role: roleOf(project, "guest"), viewport: resolveViewport(project.config, "desktop") });
    // Seen after a long session: the page still loaded in the open tab, but every new tab failed.
    session.context.newPage = () => Promise.reject(new Error("browserContext.newPage: Target crashed"));

    const report = await check("static", "/", ["desktop"]);
    expect(report).toMatch(/^\/ · OK · desktop /);
    expect(report).toContain("note: the browser crashed during the check (Target crashed), so uitest started a new one and checked again");
    expect(report).not.toContain("a11y");
  });
});

describe("failed request lines", () => {
  const origin = "http://localhost:5173";
  it("drop Vite's live-reload stamp, so a re-fetch is the same failure", () => {
    expect(shortUrl(`${origin}/src/broken.js?t=1796789452491`, origin)).toBe("/src/broken.js");
    expect(shortUrl(`${origin}/src/a.js?import&t=1796789452491`, origin)).toBe("/src/a.js?import");
    expect(shortUrl(`${origin}/x?t=1796789452491&v=2`, origin)).toBe("/x?v=2");
    expect(shortUrl(`${origin}/x?a=1&t=1796789452491&b=2`, origin)).toBe("/x?a=1&b=2");
  });

  it("keep a t that isn't a stamp, and other sites' URLs whole", () => {
    expect(shortUrl(`${origin}/search?t=shoes`, origin)).toBe("/search?t=shoes");
    expect(shortUrl(`${origin}/page?t=12`, origin)).toBe("/page?t=12");
    expect(shortUrl("https://cdn.example.com/x.js?t=1796789452491", origin)).toBe("https://cdn.example.com/x.js?t=1796789452491");
  });
});

describe("vite fixture", () => {
  it("clean page", async () => {
    expect(await check("vite", "/")).toMatch(/^\/ · OK ·/);
  });

  it("broken import: overlay on both viewports, 500s, dev log merged in", async () => {
    const report = await check("vite", "/broken.html");
    expect(report).toMatch(
      /error overlay:\n  - Vite: \[plugin:vite:import-analysis\] Failed to resolve import "this-package-does-not-exist" from "src\/broken\.js"\..*\[\+ dev server log\]/,
    );
    expect(report).not.toMatch(/\[mobile\]|\[desktop\]/); // seen on both
    expect(report).toContain("  - 500 GET /api/fail");
    expect(report).not.toContain("dev server log:"); // folded into the overlay line
  });
});

describe("next fixture", () => {
  it("clean page", async () => {
    expect(await check("next", "/")).toMatch(/^\/ · OK ·.*"Next fixture"$/);
  });

  it("render crash: 500, the error, overlay and server log folded into one line", async () => {
    const report = await check("next", "/crash");
    expect(report).toContain("page:\n  - responded 500");
    expect(report).toContain("uncaught errors:\n  - Planted render crash [in Next.js overlay] [+ dev server log]");
    expect(report).not.toContain("a11y");
  });

  it("hydration mismatch gets its own category", async () => {
    const report = await check("next", "/hydration");
    expect(report).toContain("hydration errors:\n  - Hydration failed because the server rendered text didn't match the client.");
    expect(report).not.toContain("uncaught errors");
  });

  it("client console error, deduped per viewport", async () => {
    const report = await check("next", "/client-error");
    expect(report).toContain("console errors:\n  - Planted client console error [in Next.js overlay]");
    expect(report).toContain("· 1 problem ·");
  });
});

describe("routes", () => {
  const project = {
    name: "x",
    root: "/x",
    configPath: "/x/uitest.config.ts",
    config: { routes: [{ path: "/users/[id]", params: { id: "7" }, role: "admin" }, "/blog/[slug]"] },
  } as ResolvedProject;

  it("fills dynamic segments from config params and picks up the route's role", () => {
    expect(resolveRoute(project, "/users/[id]")).toEqual({ path: "/users/7", role: "admin" });
    expect(resolveRoute(project, "about")).toEqual({ path: "/about", role: undefined });
  });

  it("explains a missing param", () => {
    expect(() => resolveRoute(project, "/blog/[slug]")).toThrow(
      'route /blog/[slug] needs a value for [slug]. Add `params: { slug: "..." }` to it in the config, or pass a real path like /blog/1',
    );
  });

  it("rejects full URLs", () => {
    expect(() => resolveRoute(project, "http://localhost:3000/x")).toThrow(/pass a path/);
    expect(() => resolveRoute(project, "file:///C:/app/pages/event.html?id=e3")).toThrow(/pass a path.*run_steps/);
    expect(() => resolveRoute(project, "C:/app/pages/event.html")).toThrow(/pass a path/);
  });
});

describe("dev server log filter", () => {
  const lines = (...t: [LogLine["stream"], string][]) => t.map(([stream, text]) => ({ t: 0, stream, text }));

  it("keeps error headlines, drops stacks, code frames, request logs and [browser] echoes", () => {
    const got = serverLogProblems(
      lines(
        ["out", " GET / 200 in 20ms"],
        ["err", "⨯ Error: Database is down"],
        ["err", "    at query (lib/db.ts:3:9)"],
        ["err", "> 3 |   throw new Error('x')"],
        ["out", " GET /crash 500 in 44ms"],
        ["err", "[browser] Uncaught Error: Hydration failed because..."],
        ["err", "- A server/client branch `if (typeof window !== 'undefined')`."],
        ["err", "It can also happen if the client has a browser extension"],
        ["out", "9:31:02 PM [vite] Internal server error: Failed to resolve import"],
        ["out", "⚠ Fast Refresh had to perform a full reload"],
      ),
    ).map((p) => p.text);
    expect(got).toEqual(["Error: Database is down", "[vite] Internal server error: Failed to resolve import"]);
  });
});

describe("redirects", () => {
  it("a bounce to an error page counts as a problem, tagged by viewport, with a hint", async () => {
    const report = await check("static", "/lobby");
    expect(report.split("\n")[0]).toContain("· 1 problem ·");
    expect(report).toContain("page:\n  - [desktop] redirected to /session_error (an error page), so /lobby never got checked");
    expect(report).toContain("note: only desktop got redirected. Logins are per viewport");
    expect(report).not.toMatch(/^redirected to/m);
  });

  it("the viewport that stayed is clean", async () => {
    expect(await check("static", "/lobby", ["mobile"])).toMatch(/^\/lobby · OK ·/);
  });

  it("no a11y or layout results from a page nobody asked for", async () => {
    const report = await check("static", "/lobby", ["desktop"]);
    expect(report).toContain("· 1 problem ·");
    expect(report).not.toContain("[desktop]");
    expect(report).not.toContain("note: only");
  });

  it("a normal redirect isn't a problem", async () => {
    const report = await check("static", "/moved");
    expect(report).toMatch(/^\/moved · OK ·/);
    expect(report).toContain("\nredirected to /about");
  });

  it("a normal redirect on one viewport gets a tag", () => {
    const vp = (name: string, finalPath?: string) => ({ viewport: { name }, ms: 1, problems: [], notes: [], ...(finalPath ? { finalPath } : {}) });
    const result = { path: "/a", role: "guest", results: [vp("desktop", "/b"), vp("mobile")], serverProblems: [] };
    expect(formatReport(result as unknown as CheckResult, "/")).toContain("\n[desktop] redirected to /b");
  });
});

describe("bounceKind", () => {
  it("spots login and error pages", () => {
    expect(bounceKind("/login", "/", false)).toBe("login");
    expect(bounceKind("/auth/sign-in", "/", false)).toBe("login");
    expect(bounceKind("/enter", "/", true)).toBe("login");
    expect(bounceKind("/session_error", "/", false)).toBe("error");
    expect(bounceKind("/sessionError", "/", false)).toBe("error");
    expect(bounceKind("/not-found", "/", false)).toBe("error");
    expect(bounceKind("/403", "/", false)).toBe("error");
  });

  it("leaves normal redirects alone", () => {
    expect(bounceKind("/en", "/", false)).toBeUndefined();
    expect(bounceKind("/mirror", "/", false)).toBeUndefined();
    expect(bounceKind("/products/4040", "/p", false)).toBeUndefined();
  });

  it("doesn't count it when that kind of page was asked for", () => {
    expect(bounceKind("/error/1", "/error", false)).toBeUndefined();
    expect(bounceKind("/login/start", "/login", false)).toBeUndefined();
  });
});

describe("stable: the same page, the same pixels", () => {
  const staticProject = () => resolveProject({ cwd: join(FIXTURES, "static") });
  const shot = async (project: ResolvedProject, route: string) => {
    const result = await checkPage(project, { route, viewports: ["desktop"], screenshot: true, a11y: false });
    return { result, png: result.results[0]!.screenshot! };
  };

  it("a page with the time and random data on it differs load to load", async () => {
    // Same file, asked for by a path that isn't a route in the config, so no `stable` applies.
    const project = await staticProject();
    const a = await shot(project, "/dynamic.html");
    const b = await shot(project, "/dynamic.html");
    expect(a.png.equals(b.png)).toBe(false);
  });

  it("with a frozen clock, a seed and a mask it screenshots identically 10 times in a row", async () => {
    const project = await staticProject();
    const shots: Buffer[] = [];
    for (let i = 0; i < 10; i++) {
      const { result, png } = await shot(project, "/dynamic");
      expect(result.results[0]!.problems).toEqual([]);
      expect(result.results[0]!.notes).toEqual([]);
      shots.push(png);
    }
    for (const png of shots.slice(1)) expect(png.equals(shots[0]!)).toBe(true);
  });

  it("the page really sees the frozen time and the seeded numbers, and the report says so", async () => {
    const project = await staticProject();
    const result = await checkPage(project, { route: "/dynamic", viewports: ["desktop"] });
    expect(formatReport(result, project.root)).toContain("(stable: clock 2026-01-15T10:00:00Z · seed 7 · 1 mask)");

    const session = await projectSession(project, result.app, {
      role: roleOf(project, "guest"),
      viewport: resolveViewport(project.config, "desktop"),
      stable: { clock: "2026-01-15T10:00:00Z", seed: 7 },
    });
    const page = await session.page();
    const read = () => page.evaluate(() => ({ now: document.querySelector('[data-testid="now"]')!.textContent, lucky: document.querySelector('[data-testid="lucky"]')!.textContent }));
    const first = await read();
    expect(first.now).toBe("2026-01-15T10:00:00.000Z");
    await page.reload();
    expect(await read()).toEqual(first); // same numbers on every load
    // Timers still run, so the page isn't stuck: the ticker keeps moving.
    const tick = () => page.evaluate(() => document.querySelector(".ticker")!.textContent);
    const before = await tick();
    await page.waitForTimeout(100);
    expect(await tick()).not.toBe(before);
  });

  it("steps keep the real clock: stable is for check_page only", async () => {
    const project = await staticProject();
    const { runFlow } = await import("../src/steps/flow.js");
    const r = await runFlow(project, { steps: [{ action: "goto", url: "/dynamic" }, { action: "expect", target: { testId: "now" }, text: "2026-01-15" }], role: "guest", timeout: 500 });
    expect(r.failed).toBeDefined();
  });

  it("a route's stable goes on top of the config's: clock and seed replace, masks add up", () => {
    const config = { stable: { clock: "2026-01-01T00:00:00Z", seed: 1, mask: [".ad"] } };
    expect(stableFor(config, { path: "/x" })).toEqual({ clock: "2026-01-01T00:00:00Z", seed: 1, mask: [".ad"] });
    expect(stableFor(config, { path: "/x", stable: { seed: 2, mask: [".map", ".ad"] } })).toEqual({ clock: "2026-01-01T00:00:00Z", seed: 2, mask: [".ad", ".map"] });
    expect(stableFor({}, { path: "/x" })).toBeUndefined();
    expect(stableFor({}, undefined)).toBeUndefined();
  });

  it("a mask that matches nothing, a bad selector and a font that didn't load each get a note", async () => {
    const html =
      '<!doctype html><html lang="en"><head><title>Fonts</title><style>@font-face { font-family: Ghost; src: url("/missing.woff2"); } h1 { font-family: Ghost, serif; }</style></head>' +
      "<body><main><h1>Ghost text</h1></main></body></html>";
    const dir = tempTree({
      "index.html": html,
      "uitest.config.ts": 'export default { app: { type: "static", port: 4392 }, stable: { mask: [".nope", "h1", "p["] } };',
    });
    const project = await resolveProject({ cwd: dir });
    const result = await checkPage(project, { route: "/", viewports: ["desktop"], screenshot: true });
    const report = formatReport(result, project.root);
    await appManager.stop(project.root).catch(() => {});
    expect(report).toContain('note: mask ".nope" matches nothing on this page');
    expect(report).toContain(`note: mask "p[" isn't a selector the browser understands`);
    expect(report).not.toContain('mask "h1"');
    expect(report).toContain(`note: font "Ghost" didn't load, so that text uses a fallback font and can look different between runs`);
    expect(result.results[0]!.screenshot).toBeDefined();
  });

  it("a clock that isn't a date is a config error", async () => {
    const dir = tempTree({ "index.html": "<h1>x</h1>", "uitest.config.ts": 'export default { app: { type: "static" }, routes: [{ path: "/", stable: { clock: "next tuesday" } }] };' });
    await expect(resolveProject({ cwd: dir })).rejects.toThrow('routes[0].stable.clock: not a date. Use an ISO date like "2026-01-15T10:00:00Z"');
  });
});

describe("static pages that load files from above their folder", () => {
  it("init serves the parent, so check_page finds the files (no false 404s)", async () => {
    const html = (img: string) =>
      `<!doctype html><html lang="en"><title>x</title><body><main><h1>x</h1><img src="${img}" alt="logo" width="10" height="10"></main></body></html>`;
    const repo = tempTree({
      "public/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      "prototype/ui/index.html": html("../../public/logo.svg"),
      "prototype/ui/pages/a.html": html("../../../public/logo.svg"),
    });
    const dir = join(repo, "prototype", "ui");
    const r = await initProject({ dir, mode: "personal", installBrowser: false }, dir);
    expect(r.lines.join("\n")).toContain("note: the pages load files from above their folder (../../public/logo.svg), so it serves ../.. and routes start with /prototype/ui");

    const project = await resolveProject({ cwd: dir });
    expect(project.config.routes).toEqual(["/prototype/ui/", "/prototype/ui/pages/a"]);
    const reports = [];
    for (const route of ["/prototype/ui/", "/prototype/ui/pages/a"]) reports.push(formatReport(await checkPage(project, { route, viewports: ["desktop"] }), project.root));
    await appManager.stop(project.root).catch(() => {});
    for (const report of reports) expect(report).toMatch(/· OK/);
  });
});

describe("work mode end to end", () => {
  it("runs from the git folder, saves there, and leaves the project untouched", async () => {
    const dir = tempTree({ "index.html": '<!doctype html><html lang="en"><title>x</title><body><main><h1>x</h1><script>console.error("planted")</script></main></body></html>' });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    await initProject({ dir, mode: "work", installBrowser: false }, dir);

    const project = await resolveProject({ cwd: dir });
    const result = await checkPage(project, { route: "/", viewports: ["desktop"] });
    const report = formatReport(result, project.root);
    await appManager.stop(project.root).catch(() => {});

    expect(report).toContain("planted");
    expect(report).toContain("screenshots: .git/uitest/screenshots/home-desktop.png");
    expect(existsSync(join(dir, ".git", "uitest", "screenshots", "home-desktop.png"))).toBe(true);
    expect(existsSync(join(dir, ".uitest"))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
  });
});
