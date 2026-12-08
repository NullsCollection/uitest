import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { LoginError } from "../src/auth/login.js";
import { authStatePath, forgetLogin } from "../src/auth/state.js";
import { roleOf } from "../src/auth/roles.js";
import { browserPool } from "../src/browser/pool.js";
import { carriedOver } from "../src/browser/project-session.js";
import { resolveViewport } from "../src/browser/viewports.js";
import type { Step } from "../src/config/types.js";
import { formatReport } from "../src/check/report.js";
import { checkPage } from "../src/check/run.js";
import { summarizeProject } from "../src/config/summary.js";
import { ConfigError } from "../src/config/errors.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import { flowFromConfig, runFlow } from "../src/steps/flow.js";
import { stepLog } from "../src/steps/log.js";
import { formatFlowReport } from "../src/steps/report.js";
import { loginAs } from "../src/tools/login.js";
import { cfg, tempTree } from "./helpers.js";

const FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "static");
let project: ResolvedProject;

const text = async (p: Promise<{ content: { type: string; text?: string }[] }>) => (await p).content[0]!.text!;
const login = (role: string, extra: { force?: boolean } = {}) => text(loginAs(project, { role, timeout: 2000, ...extra }));
const noStartLine = (s: string) =>
  s
    .split("\n")
    .filter((l) => !l.startsWith("(started the app"))
    .join("\n");

/** Make the saved login (and the open sessions) look expired, like a server that dropped the session. */
async function expireAdmin() {
  const path = authStatePath(project.root, "admin");
  const state = JSON.parse(readFileSync(path, "utf8")) as { origins: { localStorage: { name: string; value: string }[] }[] };
  for (const o of state.origins) {
    for (const item of o.localStorage) if (item.name === "session") item.value = JSON.stringify({ user: "ada@example.com", expires: 0 });
  }
  writeFileSync(path, JSON.stringify(state));
  await browserPool.closeSessions({ root: project.root, role: "admin" });
}

beforeAll(async () => {
  process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
  project = await resolveProject({ cwd: FIXTURE });
});

beforeEach(async () => {
  for (const r of ["admin", "intruder"]) forgetLogin(project.root, r);
  await browserPool.closeSessions({ root: project.root });
});

afterAll(async () => {
  for (const r of ["admin", "intruder"]) forgetLogin(project.root, r);
  await browserPool.closeAll();
  appManager.stopAllSync();
});

describe("a guest tab carries on between calls (a guest flow left every later guest call logged in)", () => {
  const signIn: Step[] = [
    { action: "goto", url: "/login" },
    { action: "fill", target: { label: "Email" }, value: "ada@example.com" },
    { action: "fill", target: { label: "Password" }, value: "correct-horse" },
    { action: "click", target: { role: "button", name: "Sign in" } },
    { action: "expect", url: "/dashboard" },
  ];
  const steps = (list: Step[], extra: { fresh?: boolean } = {}) =>
    runFlow(project, { steps: list, role: "guest", timeout: 2000, ...extra }).then((r) => noStartLine(formatFlowReport(r, project.root)));
  const line = "(guest tab still has localStorage session from earlier calls. Pass fresh: true to start clean)";

  it("run_steps says what the tab still has, and fresh: true starts clean", async () => {
    const first = await steps(signIn);
    expect(first).toMatch(/^steps · OK · 5 steps/);
    expect(first).not.toContain("tab still has"); // a new tab has nothing yet

    const lines = (await steps([{ action: "goto", url: "/dashboard" }, { action: "expect", url: "/dashboard" }])).split("\n");
    expect(lines[0]).toMatch(/^steps · OK · 2 steps/);
    expect(lines[1]).toBe(line);

    const clean = await steps([{ action: "goto", url: "/dashboard" }, { action: "expect", url: "/login?next=%2Fdashboard" }], { fresh: true });
    expect(clean).toMatch(/^steps · OK · 2 steps/);
    expect(clean).not.toContain("tab still has");
  });

  it("check_page says it too, per viewport when they differ", async () => {
    await steps(signIn); // desktop only
    const report = noStartLine(formatReport(await checkPage(project, { route: "/dashboard", a11y: false }), project.root));
    expect(report).toContain(`([desktop] ${line.slice(1)}`);
    expect(report).toContain("redirected to /login");

    const clean = noStartLine(formatReport(await checkPage(project, { route: "/dashboard", a11y: false, fresh: true }), project.root));
    expect(clean).not.toContain("tab still has");
  });

  it("lists cookies by name (never values), and never for a logged-in role", async () => {
    const app = (await runFlow(project, { steps: [{ action: "goto", url: "/" }], role: "guest" })).app;
    const session = await browserPool.scratchSession({ root: project.root, baseURL: app.url, viewport: resolveViewport(project.config, "desktop") });
    try {
      await session.context.addCookies([
        { name: "app_session", value: "secret-value-123", url: app.url },
        { name: "other_site", value: "x", url: "https://example.com" },
      ]);
      const what = await carriedOver(session, roleOf(project, "guest"), app.url);
      expect(what).toBe("cookies app_session");
      expect(await carriedOver(session, roleOf(project, "admin"), app.url)).toBeUndefined();
    } finally {
      await session.context.close();
    }
  });
});

describe("login_as", () => {
  it("logs in, saves the state, and reuses it the second time", async () => {
    const first = noStartLine(await login("admin"));
    expect(first).toMatch(/^admin · logged in · 4 steps · [\d.]+m?s · now on \/dashboard\nsaved \.uitest\/auth\/admin\.json \(/);
    expect(first).not.toContain("correct-horse");
    expect(existsSync(authStatePath(project.root, "admin"))).toBe(true);

    const t = Date.now();
    const second = await login("admin");
    expect(second).toMatch(/^admin · saved login still works · checked \/dashboard \([\d.]+m?s\)\nstate: \.uitest\/auth\/admin\.json \(saved just now\)$/);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it("force logs in again", async () => {
    await login("admin");
    expect(await login("admin", { force: true })).toMatch(/^admin · logged in \(forced\) · 4 steps/);
  });

  it("an expired saved login is noticed and replaced", async () => {
    await login("admin");
    await expireAdmin();
    expect(await login("admin")).toMatch(/^admin · logged in \(saved one stopped working: \/dashboard went to \/login\?next=%2Fdashboard\) · 4 steps/);
    expect(await login("admin")).toMatch(/^admin · saved login still works/);
  });

  it("changed login steps throw the saved login out", async () => {
    await login("admin");
    const meta = authStatePath(project.root, "admin").replace(/\.json$/, ".meta.json");
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), stepsHash: "old" }));
    expect(await login("admin")).toMatch(/^admin · logged in \(login steps changed since it was saved\) · 4 steps/);
  });

  it("a wrong password says so, with what the page said, and saves nothing", async () => {
    const err = await loginAs(project, { role: "intruder", timeout: 2000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginError);
    const report = (err as LoginError).report;
    expect(report).toMatch(/^login as intruder FAILED · all 4 steps ran, but it's still on \/login · /);
    expect(report).toContain('page says: "Wrong email or password"');
    expect(report).toContain('now on /login "Log in"');
    expect(report).toContain("screenshot: .uitest/screenshots/login-intruder-failed.png");
    expect(report).toMatch(/trace: \.uitest\/traces\/.*login-intruder-desktop\.zip/);
    expect(existsSync(authStatePath(project.root, "intruder"))).toBe(false);
  });

  it("a login step that fails also shows what the page said (e.g. 'Cannot reach the server')", async () => {
    const dir = tempTree({
      "uitest.config.ts": `export default {
        app: { type: "static", port: 4993, dir: "${FIXTURE.split("\\").join("/")}" },
        roles: { intruder: { steps: [
          { action: "goto", url: "/login" },
          { action: "fill", target: { label: "Email" }, value: "ada@example.com" },
          { action: "fill", target: { label: "Password" }, value: "wrong" },
          { action: "click", target: { role: "button", name: "Sign in" } },
          { action: "expect", url: "/dashboard" },
        ] } },
      };`,
    });
    const p = await resolveProject({ cwd: dir });
    const err = await loginAs(p, { role: "intruder", timeout: 1000 }).catch((e: unknown) => e);
    const report = (err as LoginError).report;
    expect(report).toMatch(/^login as intruder FAILED at step 5 of 5/);
    expect(report).toContain('  page says: "Wrong email or password"');
    await appManager.stop(p.root).catch(() => {});
  });

  it("a missing env var stops it before the browser opens", async () => {
    delete process.env.UITEST_FIXTURE_PASSWORD;
    try {
      await expect(loginAs(project, { role: "admin" })).rejects.toThrow(
        /can't log in as admin: env var UITEST_FIXTURE_PASSWORD isn't set \(login step 3: fill label "Password" with \$UITEST_FIXTURE_PASSWORD\)/,
      );
    } finally {
      process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
    }
  });

  it("guest roles need no login; unknown roles list the real ones", async () => {
    expect(await login("guest")).toBe("guest · no login needed (guest is logged out by definition)");
    expect(await login("viewer")).toBe("viewer · no login needed (viewer has no login steps, so it's a guest role)");
    await expect(loginAs(project, { role: "admn" })).rejects.toThrow(ConfigError);
    await expect(loginAs(project, { role: "admn" })).rejects.toThrow('unknown role "admn" (roles: guest, admin, intruder, viewer, magic)');
  });
});

describe("other tools use roles", () => {
  const check = async (route: string, role?: string) =>
    noStartLine(formatReport(await checkPage(project, { route, viewports: ["desktop", "mobile"], ...(role ? { role } : {}), a11y: false }), project.root));

  it("check_page logs in first when there's no saved login", async () => {
    const report = await check("/dashboard", "admin");
    expect(report).toMatch(/^\/dashboard as admin · OK · desktop [\d.]+m?s, mobile [\d.]+m?s · 200 "Dashboard"\n\(logged in as admin first, took [\d.]+m?s\)$/);
  });

  it("check_page as guest gets bounced to the login page", async () => {
    expect(await check("/dashboard")).toContain("redirected to /login");
  });

  it("check_page logs in again once when the saved login expired (both viewports, one login)", async () => {
    await login("admin");
    await expireAdmin();
    const report = await check("/dashboard", "admin");
    expect(report.split("\n")[0]).toMatch(/^\/dashboard as admin · OK · /);
    expect(report).not.toContain("redirected");
    expect(report.match(/note: saved login for admin didn't work any more \(expired or signed out\), logged in again/g)).toHaveLength(1);
  });

  it("run_flow re-runs from the last goto after logging in again, without logging steps twice", async () => {
    await login("admin");
    await expireAdmin();
    const flow = flowFromConfig(project, "dashboard");
    const before = stepLog.forProject(project.root).length;
    const result = await runFlow(project, { name: "dashboard", steps: flow.steps, role: flow.role!, timeout: 2000 });
    const report = formatFlowReport(result, project.root);
    expect(report).toMatch(/^flow "dashboard" as admin · OK · 2 steps/);
    expect(report).toMatch(/note: saved login for admin didn't work any more \(expired or signed out\), logged in again \([\d.]+m?s\) and re-ran from step 1/);
    expect(stepLog.forProject(project.root).length - before).toBe(2);
  });

  it("relogin: false leaves the bounce alone, so a dead session can be tested", async () => {
    await login("admin");
    await expireAdmin();
    const savedAt = readFileSync(authStatePath(project.root, "admin"), "utf8");
    const steps: Step[] = [
      { action: "goto", url: "/dashboard" },
      { action: "expect", url: "/login?next=%2Fdashboard" },
      { action: "expect", target: { role: "button", name: "Sign in" } },
    ];
    const report = formatFlowReport(await runFlow(project, { steps, role: "admin", timeout: 2000, relogin: false }), project.root);
    expect(report).toMatch(/^steps as admin · OK · 3 steps/);
    expect(report).toContain("note: step 1 landed on the login page (/login?next=%2Fdashboard). Didn't log in again: relogin is off");
    expect(report).not.toContain("logged in again");
    expect(readFileSync(authStatePath(project.root, "admin"), "utf8")).toBe(savedAt); // no new login saved
  });

  it("a flow can turn relogin off in the config", async () => {
    const dir = tempTree({
      "uitest.config.ts": cfg(`{ app: { type: "static", port: 4399 }, flows: { dead: { relogin: false, steps: [{ action: "goto", url: "/" }] } } }`),
    });
    const flow = flowFromConfig(await resolveProject({ cwd: dir }), "dead");
    expect(flow.relogin).toBe(false);
  });

  it("run_flow says CRASHED, never OK, when logging in again fails (e.g. a 429 on re-login)", async () => {
    await login("admin");
    await expireAdmin();
    process.env.UITEST_FIXTURE_PASSWORD = "wrong";
    try {
      const flow = flowFromConfig(project, "dashboard");
      const result = await runFlow(project, { name: "dashboard", steps: flow.steps, role: flow.role!, timeout: 1000 });
      const report = formatFlowReport(result, project.root);
      const lines = report.split("\n");
      expect(lines[0]).toMatch(/^flow "dashboard" as admin · CRASHED after step 1 of 2 · [\d.]+m?s/);
      expect(report).not.toMatch(/ · OK · /);
      expect(report).toMatch(/\n {2}✓ s\d+ goto \/dashboard\n {2}✗ the saved login for admin stopped working, and logging in again failed:\n {6}login as admin FAILED · all 4 steps ran, but it's still on \/login/);
      expect(report).toContain('      page says: "Wrong email or password"');
      expect(report).toContain("  (1 more step not run)");
      expect(report).not.toContain("note: run crashed");
      expect(report).toMatch(/\ntrace: \.uitest\/traces\/.*flow-dashboard-desktop\.zip/);
    } finally {
      process.env.UITEST_FIXTURE_PASSWORD = "correct-horse";
    }
  });

  it("run_flow as a role with no saved login logs in first", async () => {
    const flow = flowFromConfig(project, "dashboard");
    const result = await runFlow(project, { name: "dashboard", steps: flow.steps, role: "admin", timeout: 2000 });
    expect(formatFlowReport(result, project.root)).toMatch(/^flow "dashboard" as admin · OK · 2 steps .*\n(\(started the app.*\)\n)?\(logged in as admin first, took /);
  });

  it("a failed login stops check_page with the login report", async () => {
    await expect(checkPage(project, { route: "/dashboard", role: "intruder", viewports: ["desktop"] })).rejects.toThrow(
      /^login as intruder FAILED/,
    );
  });
});

describe("basicAuth", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers.authorization !== `Basic ${Buffer.from("team:open-sesame").toString("base64")}`) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="staging"', "content-type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Secret</title></head><body><main><h1>Behind basic auth</h1></main></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    appManager.stopAllSync();
    await new Promise((r) => server.close(r));
  });

  const projectWith = (extra: string) =>
    resolveProject({ cwd: tempTree({ "uitest.config.ts": cfg(`{ app: { type: "static", port: ${port} }${extra} }`) }) });

  it("without it, a 401 says to add basicAuth", async () => {
    const p = await projectWith("");
    const report = formatReport(await checkPage(p, { route: "/", viewports: ["desktop"] }), p.root);
    expect(report).toContain("responded 401 (HTTP Basic Auth: add `basicAuth: { username, password }` to the config)");
  });

  it("with it (password from an env var), the page loads", async () => {
    process.env.UITEST_BASIC_PW = "open-sesame";
    const p = await projectWith(`, basicAuth: { username: "team", password: { env: "UITEST_BASIC_PW" } }`);
    const report = formatReport(await checkPage(p, { route: "/", viewports: ["desktop", "mobile"] }), p.root);
    expect(report).toMatch(/^\/ · OK · desktop .* · 200 "Secret"/);
    expect(summarizeProject(p)).toContain("basic auth: on (user team)");
  });

  it("a missing env var is a config error", async () => {
    delete process.env.UITEST_BASIC_PW;
    const p = await projectWith(`, basicAuth: { username: "team", password: { env: "UITEST_BASIC_PW" } }`);
    await expect(checkPage(p, { route: "/", viewports: ["desktop"] })).rejects.toThrow(
      "basicAuth.password reads env var UITEST_BASIC_PW, which isn't set",
    );
  });
});
