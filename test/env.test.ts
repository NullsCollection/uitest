import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { browserPool } from "../src/browser/pool.js";
import { resolveProject } from "../src/config/load.js";
import { envFor, parseEnvFile } from "../src/env.js";
import { maskSecrets } from "../src/secrets.js";
import { FlowSetupError, runFlow } from "../src/steps/flow.js";
import { formatFlowReport } from "../src/steps/report.js";
import { tempTree } from "./helpers.js";

afterAll(async () => {
  await browserPool.closeAll();
  appManager.stopAllSync();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("parseEnvFile", () => {
  it("reads KEY=value lines like a .env", () => {
    const m = parseEnvFile(
      ['# comment', 'A=plain', 'export B="quoted # not a comment"', "C='single'", "D=value # trailing comment", "", "bad line", 'E="two\\nlines"'].join("\r\n"),
    );
    expect(Object.fromEntries(m)).toEqual({ A: "plain", B: "quoted # not a comment", C: "single", D: "value", E: "two\nlines" });
  });
});

describe("envFor", () => {
  it("env var > .uitest/env > .env.local > .env, and never reads a file git would commit", () => {
    const dir = tempTree({
      ".gitignore": ".uitest/\n.env.local\n",
      ".uitest/env": "UITEST_T_A=uitest\nUITEST_T_B=uitest\n",
      ".env.local": "UITEST_T_B=local\nUITEST_T_C=local\n",
      ".env": "UITEST_T_D=committed\n",
    });
    git(dir, "init", "-q");
    git(dir, "add", ".gitignore", ".env");
    git(dir, "commit", "-q", "-m", "x");
    process.env.UITEST_T_A = "real";
    try {
      const env = envFor(dir);
      expect(env.get("UITEST_T_A")).toBe("real");
      expect(env.get("UITEST_T_B")).toBe("uitest");
      expect(env.get("UITEST_T_C")).toBe("local");
      expect(env.get("UITEST_T_D")).toBeUndefined();
      expect(env.sources()).toBe("looked in env vars, .uitest/env, .env.local; skipped .env: git would commit it");
    } finally {
      delete process.env.UITEST_T_A;
    }
  });

  it("reads .uitest/.env too (the natural guess), after .uitest/env", () => {
    const dir = tempTree({
      ".gitignore": ".uitest/\n",
      ".uitest/.env": "UITEST_T_G=dotted\nUITEST_T_H=dotted\n",
      ".uitest/env": "UITEST_T_H=plain\n",
    });
    git(dir, "init", "-q");
    const env = envFor(dir);
    expect(env.get("UITEST_T_G")).toBe("dotted");
    expect(env.get("UITEST_T_H")).toBe("plain");
    expect(env.sources()).toBe("looked in env vars, .uitest/env, .uitest/.env");
  });

  it("an untracked .env that isn't git-ignored is skipped too (git add . would commit it)", () => {
    const dir = tempTree({ ".env": "UITEST_T_E=x\n" });
    git(dir, "init", "-q");
    expect(envFor(dir).get("UITEST_T_E")).toBeUndefined();
  });

  it("outside a git repo nothing can be committed, so .env is read", () => {
    const dir = tempTree({ ".env": "UITEST_T_F=x\n" });
    expect(envFor(dir).get("UITEST_T_F")).toBe("x");
  });
});

describe("steps read the project's env files", () => {
  it("a fill takes the value from .uitest/env, an edit applies on the next call, and it's masked", async () => {
    const dir = tempTree({
      "index.html":
        '<!doctype html><html lang="en"><title>x</title><main><label for="p">Password</label><input id="p" oninput="document.getElementById(\'o\').textContent = this.value"><p id="o"></p></main></html>',
      "uitest.config.ts": 'export default { app: { type: "static", port: 4987 } };',
    });
    const project = await resolveProject({ cwd: dir });
    const steps = (expected: string) => [
      { action: "goto" as const, url: "/" },
      { action: "fill" as const, target: { label: "Password" }, value: { env: "UITEST_T_PW" } },
      { action: "expect" as const, target: { css: "#o" }, text: expected },
    ];

    // Not set anywhere: the error says where to put it.
    await expect(runFlow(project, { steps: steps("x"), role: "guest" })).rejects.toThrow(FlowSetupError);
    await expect(runFlow(project, { steps: steps("x"), role: "guest" })).rejects.toThrow(
      "env var UITEST_T_PW isn't set (step 2: fill label \"Password\" with $UITEST_T_PW). Add UITEST_T_PW=... to .uitest/env (read on every call, never committed), or to a git-ignored .env.local / .env (looked in env vars)",
    );

    mkdirSync(join(dir, ".uitest"), { recursive: true });
    writeFileSync(join(dir, ".uitest", "env"), "UITEST_T_PW=first-secret-value\n");
    const first = await runFlow(project, { steps: steps("first-secret-value"), role: "guest", timeout: 3000 });
    expect(formatFlowReport(first, project.root)).toMatch(/· OK · 3 steps/);
    expect(maskSecrets("typed first-secret-value")).toBe("typed $UITEST_T_PW");

    writeFileSync(join(dir, ".uitest", "env"), "UITEST_T_PW=second-secret-value\n");
    const second = await runFlow(project, { steps: steps("second-secret-value"), role: "guest", timeout: 3000 });
    expect(formatFlowReport(second, project.root)).toMatch(/· OK · 3 steps/);
    await appManager.stop(project.root).catch(() => {});
  });
});
