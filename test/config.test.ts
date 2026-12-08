import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config/errors.js";
import { resolveProject } from "../src/config/load.js";
import { summarizeProject } from "../src/config/summary.js";
import { cfg, tempTree } from "./helpers.js";

const basic = cfg(`{ app: { type: "vite" }, routes: ["/", "/about"] }`);

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("finding the config", () => {
  it("finds it in the working folder", async () => {
    const root = tempTree({ "uitest.config.ts": basic });
    const p = await resolveProject({ cwd: root });
    expect(p.root).toBe(root);
    expect(p.config.app?.type).toBe("vite");
  });

  it("walks up from a nested folder", async () => {
    const root = tempTree({ "uitest.config.ts": basic, "src/components/x.ts": "" });
    const p = await resolveProject({ cwd: join(root, "src", "components") });
    expect(p.configPath).toBe(join(root, "uitest.config.ts"));
  });

  it("reports when there is no config", async () => {
    const root = tempTree({ "package.json": "{}" });
    expect(await errorOf(resolveProject({ cwd: root }))).toMatch(/no uitest\.config\.ts in .* or any parent folder/);
  });

  it("works without defineConfig (plain object)", async () => {
    const root = tempTree({ "uitest.config.ts": `export default { app: { type: "static", dir: "public" } };` });
    const p = await resolveProject({ cwd: root });
    expect(p.config.app?.dir).toBe("public");
  });

  it("picks up edits without restarting (no module cache)", async () => {
    const root = tempTree({ "uitest.config.ts": basic });
    await resolveProject({ cwd: root });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "uitest.config.ts"), cfg(`{ app: { type: "next" } }`));
    expect((await resolveProject({ cwd: root })).config.app?.type).toBe("next");
  });
});

describe("monorepos", () => {
  const mono = () =>
    tempTree({
      "uitest.config.ts": cfg(`{ apps: { web: "apps/web", admin: "apps/admin" } }`),
      "apps/web/uitest.config.ts": cfg(`{ app: { type: "next" } }`),
      "apps/web/src/page.tsx": "",
      "apps/admin/uitest.config.ts": cfg(`{ app: { type: "vite" } }`),
    });

  it("picks an app by name", async () => {
    const root = mono();
    const p = await resolveProject({ cwd: root, project: "admin" });
    expect(p.name).toBe("admin");
    expect(p.root).toBe(join(root, "apps", "admin"));
    expect(p.monorepoRoot).toBe(root);
  });

  it("picks an app by name from inside another app", async () => {
    const root = mono();
    const p = await resolveProject({ cwd: join(root, "apps", "web", "src"), project: "admin" });
    expect(p.name).toBe("admin");
  });

  it("uses the nested app config when started inside it", async () => {
    const root = mono();
    const p = await resolveProject({ cwd: join(root, "apps", "web", "src") });
    expect(p.root).toBe(join(root, "apps", "web"));
    expect(p.config.app?.type).toBe("next");
  });

  it("picks an app by path", async () => {
    const root = mono();
    const p = await resolveProject({ cwd: root, project: "./apps/web" });
    expect(p.config.app?.type).toBe("next");
  });

  it("asks for a project at the monorepo root", async () => {
    const root = mono();
    expect(await errorOf(resolveProject({ cwd: root }))).toMatch(/monorepo config\. Pass project: one of web, admin/);
  });

  it("rejects an unknown app name", async () => {
    const root = mono();
    expect(await errorOf(resolveProject({ cwd: root, project: "shop" }))).toBe(
      'project "shop": not an app name (apps: web, admin) and not a folder',
    );
  });

  it("reports an app folder without a config", async () => {
    const root = tempTree({
      "uitest.config.ts": cfg(`{ apps: { web: "apps/web" } }`),
      "apps/web/package.json": "{}",
    });
    expect(await errorOf(resolveProject({ cwd: root, project: "web" }))).toMatch(/apps\.web .*: no uitest\.config\.ts/);
  });
});

describe("bad configs give one-line errors that point at the field", () => {
  const bad = async (body: string) => {
    const root = tempTree({ "uitest.config.ts": cfg(body) });
    const msg = await errorOf(resolveProject({ cwd: root }));
    expect(msg).not.toContain("\n");
    return msg.replace(/^uitest\.config\.ts: /, "");
  };

  it("missing target", async () => {
    expect(
      await bad(`{ roles: { admin: { steps: [
        { action: "goto", url: "/login" },
        { action: "fill", target: { label: "Email" }, value: { env: "ADMIN_EMAIL" } },
        { action: "click" },
      ] } } }`),
    ).toBe("roles.admin.steps[2]: missing target");
  });

  it("unknown action", async () => {
    expect(await bad(`{ flows: { signup: [{ action: "clik", target: { text: "Go" } }] } }`)).toBe(
      'flows.signup[0]: unknown action "clik" (expected goto, back, forward, storage, click, fill, select, press, scroll, expect, wait, fn)',
    );
  });

  it("target with no locator", async () => {
    expect(await bad(`{ flows: { a: [{ action: "click", target: { nth: 1 } }] } }`)).toBe(
      "flows.a[0].target: needs one of role, label, testId, text, placeholder, css",
    );
  });

  it("unknown key (typo)", async () => {
    expect(await bad(`{ app: { type: "vite", prot: 3000 } }`)).toBe('app: unknown key "prot"');
  });

  it("bad enum value", async () => {
    expect(await bad(`{ app: { type: "nuxt" } }`)).toBe('app.type: expected one of "next", "vite", "static", got "nuxt"');
  });

  it("wrong type", async () => {
    expect(await bad(`{ app: { type: "vite", port: "3000" } }`)).toBe('app.port: expected number, got "3000"');
  });

  it("route pointing at an unknown role", async () => {
    expect(await bad(`{ roles: { admin: {} }, routes: [{ path: "/x", role: "admn" }] }`)).toBe(
      'routes[0].role: unknown role "admn" (roles: admin)',
    );
  });

  it("guest can't have login steps", async () => {
    expect(await bad(`{ roles: { guest: { steps: [{ action: "goto", url: "/login" }] } } }`)).toBe(
      "roles.guest.steps: `guest` means no login, so it can't have steps. Use another name",
    );
  });

  it("basicAuth needs both fields", async () => {
    expect(await bad(`{ basicAuth: { username: "team" } }`)).toBe("basicAuth: missing password");
  });

  it("route and flow roles may be guest without defining it", async () => {
    const root = tempTree({ "uitest.config.ts": cfg(`{ routes: [{ path: "/x", role: "guest" }], flows: { a: { role: "guest", steps: [] } } }`) });
    await expect(resolveProject({ cwd: root })).resolves.toBeDefined();
  });

  it("route without a leading slash", async () => {
    expect(await bad(`{ routes: ["about"] }`)).toBe('routes[0]: must start with "/"');
  });

  it("several errors in one flow step, all on one line", async () => {
    expect(
      await bad(`{ flows: { x: { steps: [{ action: "fill", target: { role: "textbox", label: "x" }, value: 1 }] } } }`),
    ).toBe("flows.x.steps[0].target: use only one of role, label; flows.x.steps[0].value: expected string or object, got number");
  });

  it("TypeScript syntax error", async () => {
    const msg = await bad(`{ app: { type: "vite" ` /* unclosed */);
    expect(msg).toMatch(/^failed to load: /);
  });
});

describe("work mode and summary", () => {
  it("reads local: true and summarizes", async () => {
    const root = tempTree({
      "uitest.config.ts": cfg(`{
        local: true,
        app: { type: "next", port: 3100 },
        routes: ["/", { path: "/users/[id]" }, { path: "/dashboard", role: "admin" }],
        roles: { admin: { steps: [{ action: "goto", url: "/login" }] }, guest: {} },
        flows: { checkout: { role: "admin", steps: [{ action: "goto", url: "/cart" }] } },
      }`),
    });
    const p = await resolveProject({ cwd: root });
    expect(p.config.local).toBe(true);
    const text = summarizeProject(p, root).join("\n");
    expect(text).toContain("mode: work");
    expect(text).toContain("app: next on port 3100");
    expect(text).toContain("needs params: /users/[id]");
    expect(text).toContain("roles: admin, guest (guest)");
    expect(text).toContain("flows: checkout (1 steps)");
    expect(text).toContain("viewports: desktop 1280x800, mobile 390x844 (mobile)");
    expect(text).toContain("visual: desktop · 0 baselines in .uitest/baselines/");
  });

  it("summarizes visual settings and counts baselines", async () => {
    const root = tempTree({
      "uitest.config.ts": cfg(`{ visual: { viewports: ["desktop", "mobile"], threshold: 0.5 }, routes: [{ path: "/x", visual: { threshold: 2 } }] }`),
      "uitest/baselines/home-desktop.png": "",
      "uitest/baselines/x-desktop.png": "",
    });
    const text = summarizeProject(await resolveProject({ cwd: root }), root).join("\n");
    expect(text).toContain("visual: desktop, mobile, threshold 0.5%, own settings on /x · 2 baselines in uitest/baselines/");
  });
});
