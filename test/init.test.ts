import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { withoutAgentEnv } from "../src/app/manager.js";
import { resolveProject } from "../src/config/load.js";
import { stateDir } from "../src/config/paths.js";
import { detectApp } from "../src/init/detect.js";
import { initProject } from "../src/init/init.js";
import { leakLine } from "../src/init/git.js";
import { findLoginPage, scanRoutes } from "../src/init/routes.js";
import { cfg, tempTree } from "./helpers.js";

const pkg = (deps: Record<string, string>, dev = "") => JSON.stringify({ dependencies: deps, scripts: { dev } });
const page = "export default function Page() { return null }";

function routesOf(files: Record<string, string>, sub = "."): { label: string; routes: string[] } {
  const root = join(tempTree(files), sub);
  const d = detectApp(root);
  if (!d.ok) throw new Error(d.why);
  return { label: d.app.label, routes: scanRoutes(root, d.app).routes };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const init = (dir: string, opts: Parameters<typeof initProject>[0] = {}) => initProject({ installBrowser: false, ...opts, dir }, dir);

describe("detect the stack and scan routes", () => {
  it("Next App Router: groups, dynamic, optional catch-all; skips private, slots, intercepts, route handlers", () => {
    const { label, routes } = routesOf({
      "package.json": pkg({ next: "16.0.0" }, "next dev -p 3005"),
      "app/page.tsx": page,
      "app/(marketing)/about/page.tsx": page,
      "app/users/[id]/page.tsx": page,
      "app/docs/[[...slug]]/page.mdx": "# docs",
      "app/login/page.jsx": page,
      "app/_components/x/page.tsx": page,
      "app/@modal/(.)photo/page.tsx": page,
      "app/(.)intercepted/page.tsx": page,
      "app/api/hello/route.ts": "export function GET() {}",
      "app/layout.tsx": page,
    });
    expect(label).toBe("Next.js (App Router)");
    expect(routes).toEqual(["/", "/about", "/docs", "/login", "/users/[id]"]);
    expect(findLoginPage(routes)).toBe("/login");
  });

  it("Next Pages Router under src/: index, nested, dynamic; skips _app, api, 404, tests", () => {
    const { label, routes } = routesOf({
      "package.json": pkg({ next: "14.2.0" }),
      "src/pages/index.tsx": page,
      "src/pages/about.tsx": page,
      "src/pages/_app.tsx": page,
      "src/pages/404.tsx": page,
      "src/pages/api/users.ts": page,
      "src/pages/posts/index.js": page,
      "src/pages/posts/[slug].tsx": page,
      "src/pages/posts/[slug].test.tsx": page,
      "src/pages/types.d.ts": "",
    });
    expect(label).toBe("Next.js (Pages Router)");
    expect(routes).toEqual(["/", "/about", "/posts", "/posts/[slug]"]);
  });

  it("Vite: links and router paths from the source, :params become [params], assets dropped", () => {
    const { label, routes } = routesOf({
      "package.json": JSON.stringify({ devDependencies: { vite: "8.0.0" } }),
      "index.html": '<a href="/pricing">Pricing</a><link href="/favicon.svg"><script src="/src/main.tsx"></script>',
      "src/App.tsx": [
        '<Link to="/about">About</Link>',
        "<Link to={\"/contact\"}>Contact</Link>",
        '<a href="/blog/?page=2#top">Blog</a>',
        '<a href="//cdn.example.com/x.js">cdn</a>',
        '<a href="https://example.com/out">out</a>',
        '{ path: "/users/:id", element: <User /> }',
        '<Route path="/sign-in" element={<Login />} />',
        'navigate("/dashboard")',
        '<Route path="*" element={<NotFound />} />',
      ].join("\n"),
    });
    expect(label).toBe("Vite");
    expect(routes).toEqual(["/", "/about", "/blog", "/contact", "/dashboard", "/pricing", "/sign-in", "/users/[id]"]);
  });

  it("static HTML: every .html file is a route", () => {
    const { label, routes } = routesOf({
      "index.html": "<h1>hi</h1>",
      "about.html": "",
      "docs/index.html": "",
      "docs/setup.html": "",
      "style.css": "",
      "node_modules/x/readme.html": "",
    });
    expect(label).toBe("static HTML");
    expect(routes).toEqual(["/", "/about", "/docs", "/docs/setup"]);
  });

  it("a monorepo root or an empty folder says what to do", () => {
    const mono = detectApp(tempTree({ "package.json": JSON.stringify({ workspaces: ["apps/*"] }) }));
    expect(mono).toEqual({ ok: false, why: expect.stringContaining('monorepo root. Run init_project for one app: project: "apps/web"') });
    expect(detectApp(tempTree({ "readme.md": "" }))).toMatchObject({ ok: false, why: expect.stringContaining("no next or vite") });
  });
});

describe("init_project", () => {
  const nextApp = () =>
    tempTree({
      "package.json": pkg({ next: "16.0.0" }, "next dev --port 3005"),
      "app/page.tsx": page,
      "app/users/[id]/page.tsx": page,
      "app/login/page.tsx": page,
    });

  it("without a mode it asks, and writes nothing", async () => {
    const dir = nextApp();
    const r = await init(dir);
    expect(r.done).toBe(false);
    expect(r.lines[0]).toBe(`init: ${dir.split(/[\\/]/).pop()} · found Next.js (App Router) · 3 routes (1 need sample values). Nothing written yet.`);
    expect(r.lines.join("\n")).toContain('"work": someone else\'s repo. Nothing gets committed');
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(false);
  });

  it("personal mode: a config that loads, .uitest/ in .gitignore", async () => {
    const dir = nextApp();
    git(dir, "init", "-q");
    const r = await init(dir, { mode: "personal" });
    const text = r.lines.join("\n");
    expect(r.done).toBe(true);
    expect(text).toContain("wrote uitest.config.ts · 3 routes");
    expect(text).toContain("need sample values (params) before check_page can open them: /users/[id]");
    expect(text).toContain("git: added .uitest/ to .gitignore");
    expect(text).toContain("login page at /login: fill in the commented roles example to use login_as, and put the login's env vars in .uitest/env");
    expect(text).toMatch(/chromium: (installed|missing)/);

    const project = await resolveProject({ cwd: dir });
    expect(project.config.app).toEqual({ type: "next", port: 3005 });
    expect(project.config.local).toBeUndefined();
    expect(project.config.routes).toEqual(["/", "/login", "/users/[id]"]);
    const src = readFileSync(join(dir, "uitest.config.ts"), "utf8");
    expect(src).toContain('{ path: "/users/[id]", params: { id: "..." } }');
    expect(src).toContain('//       { action: "goto", url: "/login" },');
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".uitest/");

    // Again: refuses to overwrite. With overwrite: .gitignore isn't duplicated.
    expect((await init(dir, { mode: "personal" })).lines[0]).toMatch(/uitest\.config\.ts already exists, so nothing was changed/);
    expect((await init(dir, { mode: "personal", overwrite: true })).lines.join("\n")).toContain("git: .uitest/ is already git-ignored");
    expect(readFileSync(join(dir, ".gitignore"), "utf8").match(/\.uitest\//g)).toHaveLength(1);
  });

  const workRepo = () => {
    const repo = tempTree({ "README.md": "work repo", "apps/web/package.json": pkg({ next: "16.0.0" }), "apps/web/app/page.tsx": page });
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    return { repo, dir: join(repo, "apps", "web") };
  };

  it("work mode: config in the git folder, nothing in the project, and it all still works", async () => {
    const { repo, dir } = workRepo();
    const r = await init(dir, { mode: "work" });
    const text = r.lines.join("\n");
    expect(text).toContain("init: web · Next.js (App Router) · work mode");
    expect(text).toContain("wrote .git/uitest/apps/web/config.ts · 1 route");
    expect(text).toContain("git: clean (no uitest files show up)");

    const home = join(repo, ".git", "uitest", "apps", "web");
    expect(existsSync(join(home, "config.ts"))).toBe(true);
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(false);

    const project = await resolveProject({ cwd: dir });
    expect(project.config.local).toBe(true);
    expect(project.root).toBe(dir); // the app's folder, not the git folder
    expect(project.name).toBe("web");
    expect(stateDir(project.root)).toBe(home);

    expect(git(repo, "status", "--porcelain")).toBe(""); // nothing to hide, not even in .git/info/exclude
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).not.toContain("uitest");
    expect(existsSync(join(repo, ".gitignore"))).toBe(false);
  });

  it("work mode finds the config from a folder inside the app, and in a linked worktree", async () => {
    const { repo, dir } = workRepo();
    await init(dir, { mode: "work" });
    expect((await resolveProject({ cwd: join(dir, "app") })).root).toBe(dir);

    const linked = join(tempTree({ "x.txt": "" }), "linked");
    git(repo, "worktree", "add", "-q", linked);
    expect((await resolveProject({ cwd: join(linked, "apps", "web") })).config.local).toBe(true);
    git(repo, "worktree", "remove", "--force", linked);
  });

  it("a personal project keeps its files in the app folder", async () => {
    const dir = nextApp();
    git(dir, "init", "-q");
    await init(dir, { mode: "personal" });
    const project = await resolveProject({ cwd: dir });
    expect(project.root).toBe(dir);
    expect(stateDir(project.root)).toBe(join(dir, ".uitest"));
  });

  it("work mode without a git repo keeps the config in the folder", async () => {
    const dir = nextApp();
    const r = await init(dir, { mode: "work" });
    expect(r.lines.join("\n")).toContain("git: not a repo, so the config stays in this folder");
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(true);
  });

  it("an older work setup moves over, edits and saved logins included", async () => {
    const { repo, dir } = workRepo();
    writeFileSync(join(repo, ".git", "info", "exclude"), "/apps/web/uitest.config.ts\n/apps/web/.uitest/\n");
    const edited = 'export default { local: true, app: { type: "next", port: 3999 }, routes: ["/mine"] };\n';
    writeFileSync(join(dir, "uitest.config.ts"), edited);
    mkdirSync(join(dir, ".uitest", "auth"), { recursive: true });
    writeFileSync(join(dir, ".uitest", "auth", "admin.json"), "{}");

    expect((await init(dir)).lines[0]).toContain('or mode: "work" to move it into the git folder');

    const r = await init(dir, { mode: "work" });
    expect(r.done).toBe(true);
    expect(r.lines[0]).toContain("moved uitest.config.ts and saved files to .git/uitest/apps/web/config.ts");

    const home = join(repo, ".git", "uitest", "apps", "web");
    expect(readFileSync(join(home, "config.ts"), "utf8")).toBe(edited);
    expect(existsSync(join(home, "auth", "admin.json"))).toBe(true);
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(false);
    expect(existsSync(join(dir, ".uitest"))).toBe(false);
    expect((await resolveProject({ cwd: dir })).config.app?.port).toBe(3999);
  });

  it("a committed config isn't moved: that would show up as a deleted file", async () => {
    const dir = nextApp();
    git(dir, "init", "-q");
    writeFileSync(join(dir, "uitest.config.ts"), "export default {}");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "oops");
    const r = await init(dir, { mode: "work" });
    expect(r.isError).toBe(true);
    expect(r.lines[0]).toContain("uitest.config.ts is committed, so it wasn't moved");
    expect(r.lines[0]).toContain("git rm -r --cached uitest.config.ts");
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(true);
  });

  it("work mode with overwrite still warns about a committed config", async () => {
    const dir = nextApp();
    git(dir, "init", "-q");
    writeFileSync(join(dir, "uitest.config.ts"), "export default {}");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "oops");
    const r = await init(dir, { mode: "work", overwrite: true });
    expect(r.lines.join("\n")).toContain(
      "git: WARNING already committed: uitest.config.ts. Untrack with: git rm -r --cached uitest.config.ts",
    );
  });

  it("work mode with overwrite clears the old setup from the app folder, keeping saved logins", async () => {
    const { repo, dir } = workRepo();
    writeFileSync(join(dir, "uitest.config.ts"), 'export default { app: { type: "next", port: 3999 } };\n');
    mkdirSync(join(dir, ".uitest", "auth"), { recursive: true });
    mkdirSync(join(dir, ".uitest", "traces"), { recursive: true });
    writeFileSync(join(dir, ".uitest", "auth", "admin.json"), "{}");

    const r = await init(dir, { mode: "work", overwrite: true });
    const out = r.lines.join("\n");
    expect(out).toContain("replaced .git/uitest/apps/web/config.ts");
    expect(out).toContain("cleared the old setup from the app folder (uitest.config.ts and .uitest/); saved logins moved to the git folder");
    expect(out).toContain("git: clean (no uitest files show up)");

    // Nothing dead left behind that looks live, and the config is the new one, not the old one moved.
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(false);
    expect(existsSync(join(dir, ".uitest"))).toBe(false);
    const home = join(repo, ".git", "uitest", "apps", "web");
    expect(existsSync(join(home, "auth", "admin.json"))).toBe(true);
    const project = await resolveProject({ cwd: dir });
    expect(project.config.local).toBe(true);
    expect(project.config.app?.port).not.toBe(3999);
  });

  it("work mode with overwrite also clears a dead config an earlier overwrite left behind", async () => {
    const { dir } = workRepo();
    await init(dir, { mode: "work" });
    writeFileSync(join(dir, "uitest.config.ts"), "export default {};\n"); // dead: the git folder one wins
    const r = await init(dir, { mode: "work", overwrite: true });
    expect(r.lines.join("\n")).toContain("cleared the old setup from the app folder (uitest.config.ts)");
    expect(existsSync(join(dir, "uitest.config.ts"))).toBe(false);
  });

  it("going from work to personal with overwrite doesn't leave the old config winning", async () => {
    const dir = nextApp();
    git(dir, "init", "-q");
    await init(dir, { mode: "work" });
    await init(dir, { mode: "personal", overwrite: true });
    const project = await resolveProject({ cwd: dir });
    expect(project.config.local).toBeUndefined();
    expect(project.configPath).toBe(join(dir, "uitest.config.ts"));
  });

  it("the leak check sees uitest files that aren't excluded", () => {
    const dir = tempTree({ "uitest.config.ts": "export default {}", ".uitest/auth/admin.json": "{}" });
    git(dir, "init", "-q");
    expect(leakLine(dir)).toBe("git: WARNING shows up in git status: .uitest/auth/admin.json, uitest.config.ts. Run init_project again (mode \"work\") to move it into the git folder");
  });

  it("static pages that load files from above get the shared parent as dir", async () => {
    const repo = tempTree({
      "public/images/logo.svg": "<svg/>",
      "prototype/ui/index.html": '<img src="../../public/images/logo.svg">',
      "prototype/ui/pages/a.html": '<link rel="stylesheet" href="../assets/x.css"><img src="../../../public/images/logo.svg">',
      "prototype/ui/assets/x.css": "body { background: url('../../../public/images/logo.svg') }",
    });
    const dir = join(repo, "prototype", "ui");
    await init(dir, { mode: "personal" });
    expect(readFileSync(join(dir, "uitest.config.ts"), "utf8")).toMatch(/dir: "\.\.\/\.\." \/\* the pages load files from up here \((\.\.\/)+public\/images\/logo\.svg\) \*\//);
    const project = await resolveProject({ cwd: dir });
    expect(project.config.app).toEqual({ type: "static", port: 4173, dir: "../.." });
    expect(project.config.routes).toEqual(["/prototype/ui/", "/prototype/ui/pages/a"]);
  });

  it("refs that stay inside, or point at files that don't exist, change nothing", () => {
    const { routes } = routesOf({
      "site/index.html": '<img src="./a.png"><img src="../missing.png"><a href="https://x.test/../y">x</a>',
      "site/docs/index.html": '<img src="../a.png">',
      "site/a.png": "",
    }, "site");
    expect(routes).toEqual(["/", "/docs"]);
  });

  it("static app in public/ gets dir: public", async () => {
    const dir = tempTree({ "public/index.html": "<h1>x</h1>", "public/about.html": "" });
    await init(dir, { mode: "personal" });
    const project = await resolveProject({ cwd: dir });
    expect(project.config.app).toEqual({ type: "static", port: 4173, dir: "public" });
    expect(project.config.routes).toEqual(["/", "/about"]);
  });
});

describe("dev servers don't see the AI agent", () => {
  it("drops the env vars Next uses to decide to write AGENTS.md / CLAUDE.md", () => {
    const env = withoutAgentEnv({ CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", claude_code_x: "y", AI_AGENT: "x", CURSOR_TRACE_ID: "t", PATH: "/bin", CLAUDE_PID: "1" });
    expect(env).toEqual({ PATH: "/bin", CLAUDE_PID: "1" });
  });
});

describe("Vite routers with a basename", () => {
  const vite = { "package.json": JSON.stringify({ devDependencies: { vite: "8.0.0" } }), "index.html": "<div></div>" };
  const scan = (files: Record<string, string>) => {
    const root = tempTree({ ...vite, ...files });
    const d = detectApp(root);
    if (!d.ok) throw new Error(d.why);
    return scanRoutes(root, d.app);
  };

  // The real shape that hit this: two routers, picked at runtime, with the basename in another file.
  const twoRouters = {
    "src/App.tsx": [
      'import { createBrowserRouter } from "react-router-dom"',
      'import routes from "./routes"',
      'import devRoutes, { DEV_BASENAME, isDevPath } from "./routes/dev"',
      "const router = isDevPath(location.pathname)",
      "  ? createBrowserRouter(devRoutes, { basename: DEV_BASENAME })",
      "  : createBrowserRouter(routes)",
    ].join("\n"),
    "src/routes/index.tsx": [
      'const routes = [{ path: "/", element: <A /> }, { path: "/portfolio", element: <A /> }, { path: "/events/:id", element: <A /> }]',
      "export default routes",
    ].join("\n"),
    "src/routes/dev.tsx": [
      'const devRoutes = [{ path: "/", element: <B /> }, { path: "/portfolio", element: <B /> }, { path: "/crypto", element: <B /> }, { path: "/bet/:id", element: <B /> }]',
      'export const DEV_BASENAME = "/dev"',
      "export default devRoutes",
    ].join("\n"),
    "src/components/Nav.tsx": '<Link to="/crypto">Crypto</Link><Link to="/portfolio">Portfolio</Link>',
  };

  it("two routers: each route gets its own router's prefix, and bare links to /dev routes are dropped", () => {
    const { routes, warnings } = scan(twoRouters);
    expect(routes).toEqual(["/", "/dev", "/dev/bet/[id]", "/dev/crypto", "/dev/portfolio", "/events/[id]", "/portfolio"]);
    expect(warnings).toEqual([]);
  });

  it("one router with a literal basename: everything moves under it, links too", () => {
    const { routes, warnings } = scan({
      "src/main.tsx": 'const router = createBrowserRouter([{ path: "/", element: <A /> }, { path: "/about", element: <A /> }], { basename: "/app/" })',
      "src/Nav.tsx": '<Link to="/pricing">Pricing</Link>',
    });
    expect(routes).toEqual(["/app", "/app/about", "/app/pricing"]);
    expect(warnings).toEqual([]);
  });

  it("<BrowserRouter basename>: same", () => {
    const { routes } = scan({ "src/main.tsx": '<BrowserRouter basename="/app"><Route path="/about" element={<A />} /></BrowserRouter>' });
    expect(routes).toEqual(["/app", "/app/about"]);
  });

  it("basename from Vite's BASE_URL reads `base` in vite.config", () => {
    const source = { "src/main.tsx": '<BrowserRouter basename={import.meta.env.BASE_URL}><Route path="/about" element={<A />} /></BrowserRouter>' };
    expect(scan({ ...source, "vite.config.ts": 'export default { base: "/shop/" }' }).routes).toEqual(["/shop", "/shop/about"]);
    expect(scan(source).routes).toEqual(["/", "/about"]);
  });

  it("a basename that can't be worked out: skip those routes and say why, don't guess", () => {
    const { routes, warnings } = scan({
      "src/main.tsx": 'const router = createBrowserRouter(routes, { basename: getBase() })\nconst routes = [{ path: "/about", element: <A /> }]',
    });
    expect(routes).toEqual(["/"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("skipped 1 route in src/main.tsx");
    expect(warnings[0]).toContain("getBase");
  });

  it("a second router whose routes can't be found gets a warning, not a guess", () => {
    const { routes, warnings } = scan({
      "src/main.tsx": 'const a = createBrowserRouter(loadRoutes, { basename: "/dev" })\nconst b = createBrowserRouter(other)\nconst other = [{ path: "/x", element: <A /> }]',
    });
    expect(routes).toEqual(["/", "/x"]);
    expect(warnings[0]).toContain("basename /dev");
  });

  it("init_project shows the warning, and the next step uses a real route", async () => {
    const dir = tempTree({ ...vite, "src/main.tsx": '<BrowserRouter basename="/app"><Route path="/about" element={<A />} /></BrowserRouter>\n' });
    const r = await init(dir, { mode: "personal" });
    expect(r.lines.join("\n")).toContain('next: check_page "/app"');

    const bad = tempTree({ ...vite, "src/main.tsx": '<BrowserRouter basename={getBase()}><Route path="/about" element={<A />} /></BrowserRouter>\n' });
    expect((await init(bad)).lines.join("\n")).toContain("note: skipped 1 route");
    expect((await init(bad, { mode: "personal" })).lines.join("\n")).toContain("note: skipped 1 route");
  });
});

describe("the starter config doesn't get in the project's way", () => {
  it("passes a strict tsc with uitest not installed (it used to fail next build)", async () => {
    const dir = tempTree({ "package.json": pkg({ next: "16.0.0" }), "app/page.tsx": page, "app/login/page.tsx": page });
    await init(dir, { mode: "personal" });
    const config = readFileSync(join(dir, "uitest.config.ts"), "utf8");
    expect(config).not.toContain("from \"uitest\"");

    // Only the config: this checks the import, not the fake pages above.
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "esnext", moduleResolution: "bundler", skipLibCheck: true, types: [] }, include: ["uitest.config.ts"] }),
    );
    const tsc = resolve(import.meta.dirname, "..", "node_modules", "typescript", "bin", "tsc");
    const run = spawnSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
    expect(run.stdout + run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("still loads, and the login example is still there", async () => {
    const dir = tempTree({ "package.json": pkg({ next: "16.0.0" }), "app/page.tsx": page, "app/login/page.tsx": page });
    await init(dir, { mode: "personal" });
    const { config } = await resolveProject({ cwd: dir });
    expect(config.app?.type).toBe("next");
    expect(readFileSync(join(dir, "uitest.config.ts"), "utf8")).toContain("// roles: {");
  });

  it("a config that uses defineConfig keeps working", async () => {
    const dir = tempTree({ "uitest.config.ts": cfg('{ app: { type: "static", port: 4999 } }') });
    expect((await resolveProject({ cwd: dir })).config.app?.port).toBe(4999);
  });
});
