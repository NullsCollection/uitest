import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { forgetLogin } from "../src/auth/state.js";
import { browserPool } from "../src/browser/pool.js";
import { formatReport } from "../src/check/report.js";
import { checkPage } from "../src/check/run.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import { runFlow } from "../src/steps/flow.js";
import { formatFlowReport } from "../src/steps/report.js";
import { loginAs } from "../src/tools/login.js";

/**
 * An app where the access token lives in memory only, the login is a refresh cookie that rotates on every use,
 * and a reused (already rotated) cookie revokes the whole login. Every page load calls /api/refresh.
 */
const page = (body: string, script: string) =>
  `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rotating</title></head><body><main>${body}</main><script>${script}</script></body></html>`;
const LOGIN = page(
  '<h1>Sign in</h1><form><label for="e">Email</label><input id="e" type="email"><label for="p">Password</label><input id="p" type="password"><button>Sign in</button></form>',
  "document.querySelector('form').onsubmit = (e) => { e.preventDefault(); fetch('/api/login', { method: 'POST' }).then(() => { location.href = '/'; }); };",
);
const HOME = page(
  '<h1 id="s">Loading</h1>',
  "fetch('/api/refresh', { method: 'POST' }).then((r) => { if (!r.ok) location.href = '/login'; else document.getElementById('s').textContent = 'Welcome'; });",
);

const tokens = new Map<string, { used: boolean; family: string }>();
const revoked = new Set<string>();
let reuse = 0;
const issue = (family: string) => {
  const t = randomUUID();
  tokens.set(t, { used: false, family });
  return `rt=${t}; HttpOnly; Path=/; SameSite=Lax`;
};

let server: Server;
let project: ResolvedProject;
let dir: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/api/login") {
      res.writeHead(204, { "set-cookie": issue(randomUUID()) }).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/refresh") {
      const rt = /(?:^|;\s*)rt=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
      const rec = rt ? tokens.get(rt) : undefined;
      if (!rec || revoked.has(rec.family)) return void res.writeHead(401).end();
      if (rec.used) {
        reuse++;
        revoked.add(rec.family); // treat as theft: the whole login is gone
        return void res.writeHead(401).end();
      }
      rec.used = true;
      // Slow enough that two viewports loading at once both send the same old cookie.
      setTimeout(() => res.writeHead(200, { "set-cookie": issue(rec.family) }).end(), 150);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(url.pathname === "/login" ? LOGIN : HOME);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), "uitest-rotation-"));
  writeFileSync(
    join(dir, "uitest.config.ts"),
    `export default {
      app: { type: "static", port: ${port} },
      roles: { admin: { steps: [
        { action: "goto", url: "/login" },
        { action: "fill", target: { label: "Email" }, value: "a@b.test" },
        { action: "fill", target: { label: "Password" }, value: "pw" },
        { action: "click", target: { role: "button", name: "Sign in" } },
        { action: "expect", target: { role: "heading", name: "Welcome" } },
      ] } },
    };`,
  );
  project = await resolveProject({ cwd: dir });
});

beforeEach(async () => {
  forgetLogin(project.root, "admin");
  await browserPool.closeSessions({ root: project.root });
  reuse = 0;
});

afterAll(async () => {
  await browserPool.closeAll();
  appManager.stopAllSync();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const login = async () => (await loginAs(project, { role: "admin", timeout: 3000 })).content[0]!.text!;
const check = async () => formatReport(await checkPage(project, { route: "/", role: "admin", a11y: false }), project.root);

describe("a login that rotates its refresh cookie", () => {
  it("desktop and mobile share it: no reuse, no logging in again, call after call", async () => {
    expect(await login()).toMatch(/^admin · logged in/);
    for (let i = 0; i < 3; i++) {
      const report = await check();
      expect(report).toMatch(/^\/ as admin · OK/);
      expect(report).not.toContain("logged in again");
    }
    expect(reuse).toBe(0);
  });

  it("run_steps and login_as's check keep the newest cookie too", async () => {
    await login();
    const steps = await runFlow(project, { steps: [{ action: "goto", url: "/" }, { action: "expect", target: { role: "heading", name: "Welcome" } }], role: "admin" });
    expect(formatFlowReport(steps, project.root)).toMatch(/· OK · 2 steps/);
    expect(await login()).toMatch(/^admin · saved login still works/);
    expect(await check()).toMatch(/^\/ as admin · OK/);
    expect(reuse).toBe(0);
  });
});
