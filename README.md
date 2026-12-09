# uitest

[![npm](https://img.shields.io/npm/v/uitest-mcp)](https://www.npmjs.com/package/uitest-mcp)
[![CI](https://github.com/NullsCollection/uitest/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/NullsCollection/uitest/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-Compatible-blue)](https://modelcontextprotocol.io)

> **Let your AI build and test your UI without opening a browser.** uitest is an MCP server: it starts your app,
> logs in, checks pages and clicks through flows, then sends back a short text report instead of the whole page.
> That's **about 30× fewer tokens than Playwright MCP**. No test scripts to write.

> 🆕 **0.1.0:** the first public release. See the [changelog](CHANGELOG.md).

It works with Next.js (App Router and Pages Router), Vite and plain static HTML, and with any MCP client:
Claude Code, Cursor, VS Code and others.

```
/about · OK · desktop 938ms, mobile 971ms · 200 "About · Static fixture"
```

## How it works

```mermaid
flowchart TB
    you(["You: 'check the dashboard page'"])
    claude["Your AI client<br/>(Claude Code, Cursor, …)"]
    you --> claude
    claude -->|"1. calls a tool (MCP over stdio)"| tools

    subgraph server["uitest MCP server"]
        tools["<b>11 tools</b><br/>project_info · init_project<br/>start_app · stop_app<br/>login_as · check_page<br/>run_steps · run_flow<br/>save_as_test<br/>visual_diff · approve_baseline"]
        config["<b>Config loader</b><br/>finds and checks the config"]
        apps["<b>App manager</b><br/>starts, reuses and stops the dev server"]
        login["<b>Login</b><br/>logs in as a role, saves the session"]
        runner["<b>Checks and step runner</b><br/>errors, requests, a11y, layout, steps"]
        pool["<b>Browser pool</b><br/>one session per role + viewport"]
        tools -->|"2"| config
        tools -->|"3"| apps
        tools -->|"4"| login
        tools -->|"5"| runner
        login --> pool
        runner --> pool
    end

    subgraph project["Your project"]
        file["uitest.config.ts"]
        dev["Dev server<br/>next, vite or built-in static"]
        state[".uitest/<br/>saved logins, screenshots, traces"]
    end

    chromium["Chromium (Playwright)"]

    config -.->|reads| file
    apps -->|runs| dev
    pool -->|drives| chromium
    chromium -->|loads pages from| dev
    login -.->|saves| state
    runner -.->|"saves on failure"| state
    runner -->|"6. short text report"| claude
```

What happens on one call, like `check_page("/dashboard")`:

1. **The AI calls a tool.** Your client runs uitest as a local process and talks to it over stdin/stdout.
2. **uitest finds your config.** It walks up from the folder your client started it in until it finds
   `uitest.config.ts`. The config is read fresh on every call, so edits apply right away.
3. **The app gets started if needed.** A server that's already running gets reused. uitest only
   ever stops servers it started itself.
4. **It logs in if needed.** Your role's login steps run once and the session gets saved. If that
   session expires later, uitest logs in again once and retries. To test what a user with a dead
   session sees, pass `relogin: false` to `run_steps` / `run_flow` (or set it on a flow).
5. **The real work runs.** Chromium loads the page at desktop and mobile size, with animations off,
   and waits for the network, fonts and images to settle. Then it runs the checks or your steps.
6. **The AI gets a short report.** One line if all is fine. If not, the problems grouped by type,
   plus a screenshot and a trace saved in `.uitest/`.

## Setup

You need Node 22+.

**Claude Code:**

```sh
claude mcp add -s user uitest -- npx -y uitest-mcp
```

**Other clients** (Cursor, VS Code, Claude Desktop, …) take the same command in their MCP config file. Most of them
use this shape. Your client's docs say where the file goes:

```json
{
  "mcpServers": {
    "uitest": { "command": "npx", "args": ["-y", "uitest-mcp"] }
  }
}
```

uitest works in the folder your client starts it in. Claude Code starts it in your project. If `project_info`
shows another folder, tell the AI where your app is: every tool takes a `project` argument (a folder path).

Then open your app's folder and say something like "set up uitest here". That runs `init_project`, which:

- detects your stack and scans your routes
- asks if this is a **personal** or **work** project
- writes a starter `uitest.config.ts`
- installs Chromium if it's missing (a few hundred MB). It installs in the background, so a slow download keeps
  going even if the call times out. Until it's done, the other tools say "still installing".

| Mode | Config | `.uitest/` |
|---|---|---|
| Personal | committed | in `.gitignore` |
| Work (`local: true`) | in `.git/uitest/` | in `.git/uitest/` |

Work mode is for repos you don't own. Everything stays in the git folder, so git, ESLint, Prettier and `tsc`
never see it. A fresh clone won't have it. If a project was set up with an older version, run `init_project`
in work mode again and it moves the config and saved logins over.

## Tools

You don't call these yourself. Just ask the AI ("check the homepage", "try the signup flow").

| Tool | What it does |
|---|---|
| `init_project` | Sets up uitest in a project |
| `project_info` | Shows which app uitest is pointed at, and its config |
| `start_app` | Starts the dev server, or reuses a running one |
| `stop_app` | Stops the dev server uitest started |
| `check_page` | Loads a route and reports what's wrong |
| `run_steps` | Runs a one-off list of steps in the browser |
| `run_flow` | Runs a named flow from the config |
| `login_as` | Logs in as a role and saves the session |
| `save_as_test` | Turns what just ran into a plain Playwright test |
| `visual_diff` | Compares how a page looks with its saved baseline |
| `approve_baseline` | Saves how a page looks now as its new baseline |

`check_page`, `run_steps`, `run_flow` and `visual_diff` start the app and log in by themselves, so you rarely
need `start_app` or `login_as`.

### `check_page`

Looks for:

- console errors and uncaught errors
- hydration errors
- failed requests
- Next.js and Vite error overlays
- serious and critical accessibility issues (axe)
- sideways scroll and off-screen elements
- errors in the dev server log
- redirects to a login or error page, which means the page you asked for never got checked

It runs desktop (1280×800) and mobile (390×844) by default. `tablet` is also built in.

**Storage:** some apps pick a theme or a feature switch from `localStorage` or `sessionStorage` when they
load. Pass `storage: { local: { theme: "dark" } }`, or put `storage` on the route in the config, and it's
set before the page loads and put back after the check. `null` removes a key.

**Steady screenshots:** a page that shows the time, random data or a live feed looks different on every
load. `stable` in the config pins that down, for every route or for one:

```ts
stable: { clock: "2026-01-15T10:00:00Z", seed: 7, mask: [".live-ticker"] }
```

- `clock` freezes `Date` at that time. Timers still run, so the app keeps working.
- `seed` makes `Math.random` give the same numbers on every load.
- `mask` paints over areas that can't be made steady (CSS selectors), in screenshots only.

It only applies to `check_page`. Steps and logins keep the real clock. uitest also waits until no font is
still loading, and tells you when a font failed to load.

```
/bugs · 9 problems · desktop 855ms, mobile 852ms · 200 "Bugs · Static fixture"
uncaught errors:
  - Planted uncaught error
console errors:
  - Planted console error
failed requests:
  - 404 GET /missing.png
  - failed GET http://127.0.0.1:59999/unreachable (net::ERR_CONNECTION_REFUSED)
a11y (serious/critical):
  - critical button-name: Buttons must have discernible text (1× e.g. button)
  - critical image-alt: Images must have alternative text (1× e.g. img:nth-child(3))
  - serious color-contrast: Elements must meet minimum color contrast ratio thresholds (1× e.g. p)
layout:
  - [desktop] scrolls sideways: content is 1616px wide in a 1280px viewport. Widest: div.wide (right edge 1616px)
  - [mobile] scrolls sideways: content is 1616px wide in a 390px viewport. Widest: div.wide (right edge 1616px)
note: a11y: "details" lists every element (with colors and ratios for contrast)
screenshots: .uitest/screenshots/bugs-desktop.png, .uitest/screenshots/bugs-mobile.png
traces: .uitest/traces/...-desktop.zip, .uitest/traces/...-mobile.zip (open with: npx playwright show-trace <file>)
```

To fix a11y problems, pass `a11y: "details"`. You get every rule, with one line per element:

```
  - serious color-contrast: Elements must meet minimum color contrast ratio thresholds (1×)
      p "Hard to read text": #c8c8c8 on #ffffff, 1.67:1, needs 4.5:1
```

### `run_steps` and `run_flow`

Steps run in the same tab across calls (one per role and viewport), so the AI can carry on where it left off.
That tab keeps its cookies too, so a guest run that logged in leaves later guest runs logged in. When a guest
tab still has cookies or localStorage from earlier calls, the report names them. Pass `fresh: true` (also on
`check_page`) to start from a clean tab. On a failure you get the exact step, the reason, and what's on the page instead.

```
steps · FAILED at step 3 of 4 (s3) · 2.2s
  ✓ s1 goto /form
  ✓ s2 fill label "Email" with "ada@example.com"
  ✗ s3 click button "Create acount"
    → no element matches button "Create acount" (waited 2s). Buttons on the page: "Create account", "Delete account", "Covered", "Cancel"
  (1 more step not run)
now on /form "Sign up"
```

When the run stops for a reason that isn't a step (the saved login stopped working and logging in again
failed, or the browser closed), the header says `CRASHED after step N of M` with the reason below it.

**Step actions:** `goto`, `back`, `forward`, `storage`, `click`, `fill`, `select`, `press`, `scroll`,
`expect`, `wait`, and `fn` (a custom function, config only).

**Back and forward:** the browser's own buttons, for things like "Back keeps my scroll position".

**URLs:** `expect` and `wait` take a path or a full URL. `*` matches anything but `/`, `**` matches anything,
and `**/app` also matches `/app`. A trailing `/` is optional, so `/users` matches `/users/`.

**Storage:** `{ action: "storage", local: { theme: "dark" }, session: { … } }` sets keys the app reads when
it loads. Put it before the `goto`. `null` removes a key. It stays set for the session, like in a real browser.

**Motion:** animations, transitions and smooth scrolling are off by default, so runs are steady. That also
means the app takes its reduced-motion path. Pass `motion: true` (or set `motion: true` on a flow) to test
the animated path. A run with motion off says so when it has a scroll check after a click.

**Scrolling:** `scroll` takes `to: "top"`, `to: "bottom"`, a `y` value, or a `target` to bring into view.
Use a `target` with `to` or `y` to scroll inside that element. `expect` can check `inViewport` and
`scrollY`. `state: "visible"` passes for off-screen elements, so use `inViewport` for "is it on screen?".
`inViewport` still passes when something is painted over the element (an open drawer, a modal). Use
`uncovered: true` for "can a user see and tap it?": it checks the element itself is on top at its center.
If the page moves the scroll again (scroll snap), the step says where it landed.

**Finding elements:** use one of `role` (with `name`, and `level` for headings), `label`, `testId`, `text`,
`placeholder` or `css`. Stick to role, label and test id when you can. `css` is the last resort. A field
uitest doesn't know is an error, not a step that quietly runs as something else.

### `save_as_test`

When the AI has tried something and it worked, say "save that as a test". You get a plain
`@playwright/test` spec that needs nothing from uitest.

```
saved tests/e2e/sign-up.spec.ts · 1 test · 8 steps (s1–s8) · left out 1 failed
run it with the app running: npx playwright test tests/e2e/sign-up.spec.ts
```

- **What's saved:** every step and `check_page` since the last save, without the failed ones. Or pick exact step ids.
- **`check_page`** becomes checks for console errors, uncaught errors and failed requests. Accessibility and layout findings aren't copied.
- **Each role + viewport** becomes its own test. So does a run with `motion: true`, and a check with a frozen clock or a seed (the spec sets the same ones).
- **Picked steps that relied on earlier ones** get a warning: a fresh page won't have the scroll position, typed text or login those steps left.
- **Tokens typed in as plain text** (a JWT in a `goto` URL, say) stop the save. Put the value in an env var and use `{ env }`.
- **Logins** use the saved session in `.uitest/auth/`. If it expires, run `login_as` again. It isn't committed, so these specs need a login step of your own to run in CI.
- **Passwords and token URLs** stay as `process.env.NAME`. It won't save a spec that would contain one. Playwright doesn't read
  `.uitest/env`, so set the variable yourself when you run the spec.
- **Custom `fn` steps** can't be copied. The spec has a comment where to add them.
- **Where:** `tests/e2e/` in personal mode, the git folder in work mode.
- **Your project needs `@playwright/test`.** Install it first in a personal project, or `tsc` and `next build` will fail on the spec. In a work repo, `npm i --no-save @playwright/test` leaves the repo unchanged.

The spec expects the app to be running. Set `TEST_BASE_URL` to test another address.

### `visual_diff` and `approve_baseline`

`visual_diff` takes a full-page screenshot and compares it, pixel by pixel, with the page's saved baseline:

```
/ · visual · same as baseline · desktop
```

```
/pricing · visual · 1 changed · desktop
  - desktop: CHANGED · 0.42% of the page (4,301 px), around x 120–1160, y 610–648. Diff: .uitest/visual/pricing-desktop-diff.png
If the change is wanted, run approve_baseline to make it the new baseline.
```

It also sends back the changed area as an image, with the changes in magenta.

- **First run** for a page saves its baseline and says so.
- **`approve_baseline`** saves how the page looks now as the new baseline, after a change you want.
- **Steady:** it uses the page's `stable` settings (frozen clock, seed, masks), so an unchanged page compares equal.
- **Desktop by default.** Add `visual: { viewports: ["desktop", "mobile"] }` to a route (or the top level) for the phone layout too.
- **`threshold`:** the percent of pixels that may change before it counts. Default 0: any changed pixel counts.
- **Roles:** pass `role` to compare a logged-in page. Each role gets its own baseline.
- **Error and login pages** are never saved or compared.
- **Where:** `uitest/baselines/` in personal mode (commit them, so everyone compares against the same look), the git
  folder in work mode. The latest capture and diff image go in the state folder.

## Config

`init_project` writes this for you. Here's a fuller example. It's a plain object, so your project doesn't need uitest
installed, and `tsc` and `next build` stay happy:

```ts
export default {
  app: { type: "next", port: 3000, warmup: ["/", "/dashboard"] },

  routes: [
    "/",
    { path: "/dashboard", role: "admin" },
    { path: "/users/[id]", params: { id: "1" } },
    { path: "/settings", storage: { local: { theme: "dark" } } },
    { path: "/reports", stable: { clock: "2026-01-15T10:00:00Z", mask: [".live-chart"] } },
    { path: "/pricing", visual: { viewports: ["desktop", "mobile"] } },
  ],

  roles: {
    admin: {
      steps: [
        { action: "goto", url: "/login" },
        { action: "fill", target: { label: "Email" }, value: "admin@example.com" },
        { action: "fill", target: { label: "Password" }, value: { env: "ADMIN_PASSWORD" } },
        { action: "click", target: { role: "button", name: "Sign in" } },
      ],
      home: "/dashboard",
    },
  },

  flows: {
    "open-dashboard": {
      role: "admin",
      steps: [
        { action: "goto", url: "/dashboard" },
        { action: "expect", target: { role: "heading", name: "Dashboard" } },
      ],
    },
  },
};
```

Good to know:

- **Passwords:** use `{ env: "NAME" }`, never the real value. Put `NAME=...` in `.uitest/env` or `.uitest/.env` (work mode: the `env` file
  next to the config in the git folder). It's git-ignored and read on every call, so no restart. uitest also reads the
  project's `.env.local` and `.env`, but only when git ignores them. A real env var wins over all of these.
  Reports show `$NAME`, not the value.
- **Login links:** if your app logs in by URL, use `{ action: "goto", url: { env: "LOGIN_URL" } }` and set
  `loginPath` on the role to where it lands when logged out. The URL and its token never show up in reports.
- **Roles:** `guest` (logged out) always exists. It's used when a route or flow doesn't set a role.
- **Sites behind a password popup:** add `basicAuth: { username, password }` at the top level.
- **Monorepos:** add `apps: { web: "apps/web" }` to a root config, and give each app its own config.
  Then pick one with the `project` argument (an app name or a folder path).
- **Other options:** `viewports`, `browser` (Chromium is the default; Firefox and WebKit need
  installing first) and `watch` (a visible, slowed-down browser).

## Privacy

- **It runs on your machine.** uitest sends nothing anywhere by itself: no telemetry, no account. The only downloads
  are the npm package and Chromium (from Playwright's servers).
- **The AI sees the results.** Reports, and screenshots when you ask for them, go to your AI client, which sends them
  to its model. A screenshot shows whatever is on the page, real data included if you test against it.
- **Secrets:** values from `{ env: "NAME" }` show up as `$NAME` in reports, never the value. Text you type straight
  into a step isn't treated as a secret.
- **`.uitest/` stays on your machine.** `auth/` holds live logged-in sessions, and traces record what was typed and
  every URL. Don't commit or share them. `init_project` adds `.uitest/` to `.gitignore` (work mode keeps it in the git folder).
- **Configs run as code.** `uitest.config.ts` and `fn` steps are run, like any JS config file. Only use configs you trust.
- **Your dev server** gets your environment, minus the variables that tell tools an AI agent is running (so Next.js
  doesn't write agent files into your app).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for running it from source, the commands and the code layout.

## Status

0.1.0, the first public release. It's been used day to day on Windows, and CI runs the tests on Linux, macOS and Windows.

## License

MIT. See [LICENSE](LICENSE).
