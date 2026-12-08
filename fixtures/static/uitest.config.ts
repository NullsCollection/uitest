import { defineConfig } from "uitest";

const signup = [
  { action: "goto", url: "/form" },
  { action: "fill", target: { label: "Email" }, value: "ada@example.com" },
  { action: "fill", target: { label: "Password" }, value: { env: "UITEST_FIXTURE_PASSWORD" } },
  { action: "select", target: { label: "Plan" }, value: "pro" },
  { action: "click", target: { label: "I agree" } },
] as const;

// login.html accepts the password "correct-horse" (UITEST_FIXTURE_PASSWORD in the tests).
const login = (password: string | { env: string }) =>
  [
    { action: "goto", url: "/login" },
    { action: "fill", target: { label: "Email" }, value: "ada@example.com" },
    { action: "fill", target: { label: "Password" }, value: password },
    { action: "click", target: { role: "button", name: "Sign in" } },
  ] as const;

export default defineConfig({
  app: { type: "static", port: 4310 },
  // /themed picks its theme from localStorage when it loads, so the route sets it first.
  routes: [
    "/",
    "/about",
    { path: "/themed", storage: { local: { theme: "dark" } } },
    // /dynamic shows the time, random data and a live ticker. With these it screenshots the same every time.
    { path: "/dynamic", stable: { clock: "2026-01-15T10:00:00Z", seed: 7, mask: [".ticker"] } },
  ],
  roles: {
    admin: { steps: [...login({ env: "UITEST_FIXTURE_PASSWORD" })] },
    // Planted: wrong password.
    intruder: { steps: [...login("wrong")] },
    viewer: {},
    // Logs in by URL, with no form. The link holds a token, so it comes from an env var.
    magic: { steps: [{ action: "goto", url: { env: "UITEST_FIXTURE_LINK" } }], home: "/dashboard" },
  },
  flows: {
    signup: [
      ...signup,
      { action: "click", target: { role: "button", name: "Create account" } },
      { action: "expect", url: "/welcome?plan=pro" },
      { action: "expect", target: { testId: "plan" }, text: "pro" },
    ],
    // Planted typo: the button is "Create account".
    "signup-typo": [
      ...signup,
      { action: "click", target: { role: "button", name: "Create acount" } },
      { action: "expect", url: "/welcome?plan=pro" },
    ],
    dashboard: {
      role: "admin",
      steps: [
        { action: "goto", url: "/dashboard" },
        { action: "expect", target: { testId: "user" }, text: "ada@example.com" },
      ],
    },
    "with-fn": [
      { action: "goto", url: "/form" },
      {
        action: "fn",
        name: "check heading",
        run: async ({ page }) => {
          if ((await page.locator("h1").textContent()) !== "Sign up") throw new Error("wrong heading");
        },
      },
    ],
  },
});
