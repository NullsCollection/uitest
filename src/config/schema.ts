import { z } from "zod";
import type { UitestConfig } from "./types.js";

const stringOrRegex = z.union([z.string(), z.instanceof(RegExp)]);

const value = z.union([z.string(), z.strictObject({ env: z.string().min(1) })]);

const TARGET_KEYS = ["role", "label", "testId", "text", "placeholder", "css"] as const;

const target = z
  .strictObject({
    role: z.string().optional(),
    name: stringOrRegex.optional(),
    level: z.number().int().min(1).max(6).optional(),
    exact: z.boolean().optional(),
    label: z.string().optional(),
    testId: z.string().optional(),
    text: z.string().optional(),
    placeholder: z.string().optional(),
    css: z.string().optional(),
    nth: z.number().int().min(0).optional(),
  })
  .superRefine((t, ctx) => {
    const used = TARGET_KEYS.filter((k) => t[k] !== undefined);
    if (used.length === 0) {
      ctx.addIssue({ code: "custom", message: `needs one of ${TARGET_KEYS.join(", ")}` });
    } else if (used.length > 1) {
      ctx.addIssue({ code: "custom", message: `use only one of ${used.join(", ")}` });
    }
    if (t.name !== undefined && t.role === undefined) {
      ctx.addIssue({ code: "custom", message: "`name` only works with `role`", path: ["name"] });
    }
    if (t.level !== undefined && t.role !== "heading") {
      ctx.addIssue({ code: "custom", message: '`level` only works with role: "heading"', path: ["level"] });
    }
  });

const storageKeys = z.record(z.string().min(1), z.union([z.string(), z.null()]));
const storageShape = { local: storageKeys.optional(), session: storageKeys.optional() };
const hasStorage = (s: { local?: object; session?: object }) => Object.keys(s.local ?? {}).length + Object.keys(s.session ?? {}).length > 0;
const storage = z.strictObject(storageShape).refine(hasStorage, { message: "storage needs a key in local or session" });

const fn = z.custom<(...args: never[]) => unknown>((v) => typeof v === "function", {
  message: "must be a function",
});

export const stepSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("goto"), url: value }),
  z.strictObject({ action: z.literal("back") }),
  z.strictObject({ action: z.literal("forward") }),
  z.strictObject({ action: z.literal("storage"), ...storageShape }).refine(hasStorage, { message: "storage needs a key in local or session" }),
  z.strictObject({ action: z.literal("click"), target }),
  z.strictObject({ action: z.literal("fill"), target, value }),
  z.strictObject({ action: z.literal("select"), target, value: z.union([z.string(), z.array(z.string())]) }),
  z.strictObject({ action: z.literal("press"), key: z.string(), target: target.optional() }),
  z
    .strictObject({
      action: z.literal("scroll"),
      to: z.enum(["top", "bottom"]).optional(),
      y: z.number().min(0).optional(),
      target: target.optional(),
    })
    .superRefine((s, ctx) => {
      if (s.to !== undefined && s.y !== undefined) {
        ctx.addIssue({ code: "custom", message: "use only one of to, y" });
      } else if (s.to === undefined && s.y === undefined && !s.target) {
        ctx.addIssue({ code: "custom", message: "scroll needs to, y or target" });
      }
    }),
  z
    .strictObject({
      action: z.literal("expect"),
      target: target.optional(),
      state: z.enum(["visible", "hidden", "enabled", "disabled", "checked"]).optional(),
      text: z.string().optional(),
      count: z.number().int().min(0).optional(),
      inViewport: z.boolean().optional(),
      uncovered: z.boolean().optional(),
      scrollY: z.number().min(0).optional(),
      url: stringOrRegex.optional(),
      title: stringOrRegex.optional(),
    })
    .superRefine((s, ctx) => {
      if (!s.target && (s.state || s.text !== undefined || s.count !== undefined || s.inViewport !== undefined || s.uncovered !== undefined)) {
        ctx.addIssue({ code: "custom", message: "state/text/count/inViewport/uncovered need a target" });
      } else if (!s.target && s.url === undefined && s.title === undefined && s.scrollY === undefined) {
        ctx.addIssue({ code: "custom", message: "expect needs a target, url, title or scrollY" });
      }
    }),
  z
    .strictObject({
      action: z.literal("wait"),
      ms: z.number().min(0).optional(),
      target: target.optional(),
      url: stringOrRegex.optional(),
      networkIdle: z.boolean().optional(),
    })
    .superRefine((s, ctx) => {
      if (s.ms === undefined && !s.target && s.url === undefined && !s.networkIdle) {
        ctx.addIssue({ code: "custom", message: "wait needs ms, target, url or networkIdle" });
      }
    }),
  z.strictObject({ action: z.literal("fn"), name: z.string().optional(), run: fn }),
]);

const app = z.strictObject({
  type: z.enum(["next", "vite", "static"]),
  port: z.number().int().min(1).max(65535).optional(),
  command: z.string().min(1).optional(),
  dir: z.string().optional(),
  readyPath: z.string().startsWith("/").optional(),
  timeout: z.number().int().positive().optional(),
  env: z.record(z.string(), z.string()).optional(),
  warmup: z.array(z.string().startsWith("/")).optional(),
});

const viewport = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mobile: z.boolean().optional(),
});

const stable = z.strictObject({
  clock: z
    .string()
    .refine((s) => !Number.isNaN(Date.parse(s)), { message: 'not a date. Use an ISO date like "2026-01-15T10:00:00Z"' })
    .optional(),
  seed: z.number().int().optional(),
  mask: z.array(z.string().min(1)).optional(),
});

const visual = z.strictObject({
  viewports: z.array(z.string().min(1)).min(1).optional(),
  threshold: z.number().min(0).max(100).optional(),
});

const route = z.union([
  z.string().startsWith("/"),
  z.strictObject({
    path: z.string().startsWith("/"),
    role: z.string().optional(),
    params: z.record(z.string(), z.string()).optional(),
    storage: storage.optional(),
    stable: stable.optional(),
    visual: visual.optional(),
  }),
]);

const role = z.strictObject({
  steps: z.array(stepSchema).optional(),
  loginPath: z.string().startsWith("/").optional(),
  home: z.string().startsWith("/").optional(),
});

const basicAuth = z.strictObject({ username: value, password: value });

const flow = z.union([
  z.array(stepSchema),
  z.strictObject({ role: z.string().optional(), motion: z.boolean().optional(), relogin: z.boolean().optional(), steps: z.array(stepSchema) }),
]);

/** `storage` as a tool argument (check_page, and the same rules as the config's routes). */
export const storageSchema = storage;

export const configSchema = z
  .strictObject({
    name: z.string().optional(),
    local: z.boolean().optional(),
    app: app.optional(),
    browser: z.enum(["chromium", "firefox", "webkit"]).optional(),
    watch: z.boolean().optional(),
    viewports: z.record(z.string(), viewport).optional(),
    routes: z.array(route).optional(),
    stable: stable.optional(),
    visual: visual.optional(),
    roles: z.record(z.string(), role).optional(),
    basicAuth: basicAuth.optional(),
    flows: z.record(z.string(), flow).optional(),
    apps: z.record(z.string(), z.string().min(1)).optional(),
  })
  .superRefine((c, ctx) => {
    // Every role a route or flow points to must exist. `guest` always does.
    const roles = Object.keys(c.roles ?? {});
    if (c.roles?.guest?.steps?.length) {
      ctx.addIssue({ code: "custom", message: "`guest` means no login, so it can't have steps. Use another name", path: ["roles", "guest", "steps"] });
    }
    const check = (name: string | undefined, path: (string | number)[]) => {
      if (name !== undefined && name !== "guest" && !roles.includes(name)) {
        const known = roles.length ? `roles: ${roles.join(", ")}` : "no roles defined";
        ctx.addIssue({ code: "custom", message: `unknown role "${name}" (${known})`, path });
      }
    };
    c.routes?.forEach((r, i) => typeof r !== "string" && check(r.role, ["routes", i, "role"]));
    for (const [name, f] of Object.entries(c.flows ?? {})) {
      if (!Array.isArray(f)) check(f.role, ["flows", name, "role"]);
    }
  });

// Compile-time check: what the schema accepts lines up with the hand-written public types.
type SchemaInput = z.input<typeof configSchema>;
const _typesMatch: (c: UitestConfig) => SchemaInput = (c) => c;
void _typesMatch;

export type ParsedConfig = UitestConfig;
