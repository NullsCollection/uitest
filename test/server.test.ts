import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { forgetLogin } from "../src/auth/state.js";
import { browserPool } from "../src/browser/pool.js";
import { findToken, forgetSecrets, maskSecrets, rememberConfigSecrets, rememberSecret } from "../src/secrets.js";
import { createServer } from "../src/server.js";
import { tempTree } from "./helpers.js";

async function connect() {
  const server = createServer();
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { server, client };
}

describe("finding uitest in a project with no config", () => {
  let close = async () => {};
  afterEach(() => close());

  it("tells the AI to use uitest, and to run init_project when there's no config", async () => {
    const { server, client } = await connect();
    close = () => server.close();

    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("instead of writing your own");
    expect(instructions).toContain("No uitest.config.ts yet: call init_project first");

    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === "check_page")?.description ?? "";
    expect(description).toContain("check or test a web page");
    expect(description).toContain("call init_project first");
  });

  it("check_page points to init_project when the folder has no config", async () => {
    const { server, client } = await connect();
    close = () => server.close();

    const dir = tempTree({ "index.html": "<h1>Hi</h1>" });
    const result = await client.callTool({ name: "check_page", arguments: { route: "/", project: dir } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Run init_project");
  });
});

describe("secrets in a goto URL", () => {
  const FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "static");
  const TOKEN = "correct-token-1234";
  let client: Client;
  let close = async () => {};
  const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
  const steps = (...more: object[]) => ({
    name: "run_steps",
    arguments: { project: FIXTURE, timeout: 1500, steps: [{ action: "goto", url: { env: "UITEST_FIXTURE_LINK" } }, ...more] },
  });

  beforeAll(async () => {
    process.env.UITEST_FIXTURE_LINK = `/magic?token=${TOKEN}`;
    const c = await connect();
    client = c.client;
    close = () => c.server.close();
  });

  afterAll(async () => {
    await close();
    await browserPool.closeAll();
    appManager.stopAllSync();
    delete process.env.UITEST_FIXTURE_LINK;
  });

  it("the page opens, and the report shows the name, never the value", async () => {
    const out = text(await client.callTool(steps({ action: "expect", target: { role: "heading", name: "Magic link" } })));
    expect(out).toContain("· OK · 2 steps");
    expect(out).toContain("now on $UITEST_FIXTURE_LINK");
    expect(out).not.toContain(TOKEN);
  });

  it("stays hidden in a failure, which quotes the URL", async () => {
    const out = text(await client.callTool(steps({ action: "expect", url: "/nope" })));
    expect(out).toContain("✗");
    expect(out).toContain("goto $UITEST_FIXTURE_LINK");
    expect(out).toContain("but it's $UITEST_FIXTURE_LINK");
    expect(out).not.toContain(TOKEN);
  });

  it("stays hidden next to a failed click", async () => {
    const out = text(await client.callTool(steps({ action: "click", target: { role: "link", name: "Nope" } })));
    expect(out).not.toContain(TOKEN);
  });

  it("a role can log in by URL, and the session works", async () => {
    forgetLogin(FIXTURE, "magic");
    const login = text(await client.callTool({ name: "login_as", arguments: { project: FIXTURE, role: "magic" } }));
    expect(login).not.toContain(TOKEN);

    const page = text(await client.callTool({ name: "check_page", arguments: { project: FIXTURE, route: "/dashboard", role: "magic", viewports: ["desktop"], a11y: false } }));
    expect(page).toMatch(/^\/dashboard as magic · OK ·/);
    expect(page).not.toContain(TOKEN);
    forgetLogin(FIXTURE, "magic");
  });

  it("a missing env var stops it before anything runs", async () => {
    const saved = process.env.UITEST_FIXTURE_LINK;
    delete process.env.UITEST_FIXTURE_LINK;
    const out = text(await client.callTool(steps()));
    process.env.UITEST_FIXTURE_LINK = saved;
    expect(out).toContain("UITEST_FIXTURE_LINK isn't set");
  });
});

describe("findToken: tokens typed in as plain text", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";

  it("spots a JWT, a long random run and a token query value", () => {
    expect(findToken(`/startGame/${jwt}`)).toBe("a JWT starting eyJhbG…");
    expect(findToken("/reset/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b")).toBe("a long token starting 9f86d0…");
    expect(findToken("/open/aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z")).toBe("a long token starting aB3dE5…");
    expect(findToken("/magic?access_token=abcdefgh12345678")).toBe("the access_token value in a URL");
  });

  it("never shows more than the first few characters", () => {
    expect(findToken(jwt)).not.toContain(jwt.slice(0, 12));
  });

  it("leaves ordinary paths, ids and slugs alone", () => {
    for (const ok of [
      "/users/42",
      "/welcome?plan=pro",
      "/orders/550e8400-e29b-41d4-a716-446655440000",
      "/blog/top-10-things-to-know-about-playwright-in-2026",
      "/search?q=a+fairly+long+search+phrase+here",
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
    ]) {
      expect(findToken(ok), ok).toBeUndefined();
    }
  });
});

describe("project_info status", () => {
  it("sees a server uitest didn't start, on a fresh session", async () => {
    const { createServer: http } = await import("node:http");
    const other = http((_req, res) => res.end("<title>Mine</title>"));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const port = (other.address() as { port: number }).port;
    const dir = tempTree({ "uitest.config.ts": `export default { app: { type: "static", port: ${port} } };`, "index.html": "<h1>Hi</h1>" });

    const { server, client } = await connect();
    try {
      const up = await client.callTool({ name: "project_info", arguments: { project: dir } });
      expect(JSON.stringify(up.content)).toContain(`status: running at http://localhost:${port} (external, not started by uitest)`);
      await new Promise((done) => other.close(done));
      const down = await client.callTool({ name: "project_info", arguments: { project: dir } });
      expect(JSON.stringify(down.content)).toContain("status: not running (call start_app)");
    } finally {
      other.close();
      await server.close();
    }
  });
});

describe("step input the tool doesn't know", () => {
  it("an unknown target field is an error, not a step that runs as something else", async () => {
    const { server, client } = await connect();
    try {
      const dir = tempTree({ "uitest.config.ts": 'export default { app: { type: "static", port: 4391 } };', "index.html": "<h1>Hi</h1>" });
      const steps = [{ action: "goto", url: "/" }, { action: "expect", target: { role: "heading", colour: "red" } }];
      const result = await client.callTool({ name: "run_steps", arguments: { project: dir, steps } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('bad steps: step 2 target: unknown key \\"colour\\"');
    } finally {
      await server.close();
    }
  });
});

describe("maskSecrets", () => {
  afterEach(() => forgetSecrets());

  it("hides a plain value and its encoded form", () => {
    rememberSecret("PW", "p@ss word");
    expect(maskSecrets("got p@ss word and p%40ss%20word")).toBe("got $PW and $PW");
  });

  it("hides a whole URL, what's left without the host, and the token alone", () => {
    rememberSecret("LINK", "http://localhost:5173/startGame/abc12345xyz");
    expect(maskSecrets("at http://localhost:5173/startGame/abc12345xyz")).toBe("at $LINK");
    expect(maskSecrets("now on /startGame/abc12345xyz")).toBe("now on $LINK");
    expect(maskSecrets("token=abc12345xyz")).toBe("token=$LINK");
  });

  it("hides a token moved to a query string by a redirect", () => {
    rememberSecret("LINK", "/magic?token=abc12345xyz");
    expect(maskSecrets("/home?t=abc12345xyz")).toBe("/home?t=$LINK");
  });

  it("leaves short values alone, so reports stay readable", () => {
    rememberSecret("FLAG", "on");
    rememberSecret("EMPTY", "");
    expect(maskSecrets("now on /about")).toBe("now on /about");
  });

  it("remembers env values anywhere in a config, not app env maps or other text", () => {
    process.env.UITEST_TEST_SECRET = "hidden-value";
    rememberConfigSecrets({ roles: { a: { steps: [{ action: "fill", value: { env: "UITEST_TEST_SECRET" } }] } }, app: { env: { NODE_ENV: "visible-value" } } });
    delete process.env.UITEST_TEST_SECRET;
    expect(maskSecrets("hidden-value visible-value")).toBe("$UITEST_TEST_SECRET visible-value");
  });
});
