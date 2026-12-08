# Contributing

Thanks for helping. Bug reports with the exact tool call and the report you got back are the most useful thing.

## Setup

You need Node 22+ and pnpm.

```sh
git clone https://github.com/NullsCollection/uitest.git
cd uitest
pnpm install
pnpm exec playwright install chromium
pnpm build
```

To try your build in a real client, point it at `dist/index.js` instead of the npm package:

```sh
claude mcp add -s user uitest -- node /path/to/uitest/dist/index.js
```

Your client runs the built `dist/`, not `src/`. After a change, run `pnpm build` and reconnect the server
(in Claude Code: `/mcp`).

## Commands

```sh
pnpm build      # compile src/ to dist/
pnpm dev        # build in watch mode
pnpm typecheck  # types only, src and tests
pnpm test       # all tests (about 4 minutes, needs Chromium)
```

Tests live in `test/`. The test apps are in `fixtures/` (static, Vite and Next.js), with planted bugs for uitest
to find. Fixture pages are also checked for accessibility by other tests, so keep their colors readable.

## Where things are

- `src/tools/` — one file per tool: its input schema, description and report. `src/tools/shared.ts` has the helpers they all use.
- `src/config/` — config loading. `types.ts` (the public types) and `schema.ts` (zod) must change together.
- `src/app/` — starting, reusing and stopping dev servers.
- `src/browser/` — the browser pool, viewports, waiting for a page to settle, the Chromium install.
- `src/check/` — `check_page`. `src/steps/` — the step runner. `src/auth/` — roles and logins.
- `src/save/` — `save_as_test`. `src/visual/` — `visual_diff`. `src/init/` — `init_project`.

## Rules

- **Never write to stdout** in server code. It's the MCP channel. Use `log()` from `src/log.ts` (stderr).
- **Reports are short text.** No raw DOM. Screenshots only on a problem or when asked.
- **Never print a secret.** Send tool text through `textResult` and logs through `log()`: both replace env values with `$NAME`.
- **Generated specs import nothing from uitest.** A new step type or `expect` option needs a line in `src/save/generate.ts`
  too, and a spec has to do the same cleanup the tool does.
- **ESM:** relative imports end in `.js` (`./server.js`), even in `.ts` files.
- **Describe bugs by what happened**, in code, comments and tests. Not by the name of the app where you saw it.
- **Browser install tests** run with `PLAYWRIGHT_BROWSERS_PATH` set to a scratch folder, never your shared Playwright cache.

## Pull requests

Keep each one to one change, with a test that fails without it. Run `pnpm typecheck` and `pnpm test` first.
