# Changelog

## 0.1.0 (not released yet)

The first public release.

- **11 tools:** `init_project`, `project_info`, `start_app`, `stop_app`, `check_page`, `run_steps`, `run_flow`,
  `login_as`, `save_as_test`, `visual_diff`, `approve_baseline`.
- **Apps:** Next.js (App Router and Pages Router), Vite and static HTML. Monorepos through `apps` in a root config.
- **`check_page`:** console and uncaught errors, hydration errors, failed requests, Next.js and Vite error overlays,
  accessibility (axe), sideways scroll and off-screen elements, dev server log errors, redirects to a login or error page.
  Desktop and mobile by default.
- **Steps and flows:** one locator per target (role, label, test id, text, placeholder, css), clear reasons on failure,
  `back` / `forward`, `scroll`, storage, motion on or off, `inViewport` and `uncovered` checks.
- **Logins:** roles with login steps, saved sessions, one automatic re-login when a page bounces to the login page,
  HTTP Basic Auth, apps with rotating refresh tokens. Secrets come from env vars or a git-ignored file and never show in reports.
- **`save_as_test`:** turns what ran into a plain `@playwright/test` spec that needs nothing from uitest.
- **Steady pages:** frozen clock, seeded `Math.random` and masks for pages that change on every load.
- **`visual_diff`:** pixel compare with a saved baseline per page, role and viewport.
- **Personal and work mode:** work mode keeps the config and all saved files in the git folder, so the repo never sees them.
- **Chromium** installs in the background from `init_project`, and carries on if the call times out.
- **Browser crashes:** a browser that can't open contexts or tabs any more is replaced, and the report says so.
  `check_page` checks again in the new browser; steps stop as CRASHED and are never re-run on their own.
- **Pages that reload themselves:** when a page reloads during the accessibility and layout checks, `check_page` runs them
  again instead of reporting the reload as a problem.
