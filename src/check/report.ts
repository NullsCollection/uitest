import { relative } from "node:path";
import { fmtMs } from "../app/manager.js";
import { carriedLine } from "../browser/project-session.js";
import { describeStable } from "../browser/stable.js";
import { describeStorage } from "../steps/describe.js";
import type { CheckResult } from "./run.js";
import { CATEGORY_LABELS, CATEGORY_ORDER, type Category } from "./problems.js";

const MAX_PER_CATEGORY = 5;

/** Short text report. A clean page is 1–2 lines; a bad one aims for under ~30. */
export function formatReport(r: CheckResult, root: string): string {
  const names = r.results.map((x) => x.viewport.name);
  const all = new Set(names);

  // Merge identical problems across viewports; tag the ones that only happen on some.
  // perVp: how many times the message appeared on each viewport. Shown as (×n) using the max.
  // details: each line → the viewports that had it.
  type Entry = { vps: Set<string>; perVp: Map<string, number>; details?: Map<string, Set<string>> };
  const byCategory = new Map<Category, Map<string, Entry>>();
  const add = (category: Category, text: string, vp?: string, details?: string[]) => {
    let m = byCategory.get(category);
    if (!m) byCategory.set(category, (m = new Map()));
    let e = m.get(text);
    if (!e) m.set(text, (e = { vps: new Set(), perVp: new Map() }));
    if (vp) {
      e.vps.add(vp);
      e.perVp.set(vp, (e.perVp.get(vp) ?? 0) + 1);
    }
    for (const d of details ?? []) {
      e.details ??= new Map();
      e.details.set(d, (e.details.get(d) ?? new Set()).add(vp ?? ""));
    }
  };
  for (const res of r.results) for (const p of res.problems) add(p.category, p.text, res.viewport.name, p.details);
  for (const p of r.serverProblems) add(p.category, p.text);

  const total = [...byCategory.values()].reduce((n, m) => n + m.size, 0);
  const timing = r.results.map((x) => `${x.viewport.name} ${fmtMs(x.ms)}`).join(", ");
  const first = r.results[0];
  const pageInfo = [first?.status, first?.title && `"${first.title}"`].filter(Boolean).join(" ");
  const who = r.role !== "guest" ? ` as ${r.role}` : "";
  const verdict = total === 0 ? "OK" : `${total} problem${total === 1 ? "" : "s"}`;

  const lines = [`${r.path}${who} · ${verdict} · ${timing}${pageInfo ? ` · ${pageInfo}` : ""}`];
  if (r.appNote) lines.push(`(${r.appNote})`);
  if (r.loginNote) lines.push(`(${r.loginNote})`);
  // Each viewport has its own tab, so they can differ: tag the line when it isn't all of them.
  const carried = new Map<string, string[]>();
  for (const x of r.results) if (x.carried) carried.set(x.carried, [...(carried.get(x.carried) ?? []), x.viewport.name]);
  for (const [what, vps] of carried) lines.push(`(${vps.length < all.size ? `[${vps.join(", ")}] ` : ""}${carriedLine(r.role, what)})`);
  if (r.storage) lines.push(`(set for this check: ${describeStorage(r.storage)})`);
  if (r.stable) lines.push(`(stable: ${describeStable(r.stable)})`);
  // Bounces to a login or error page are already problems. These are the harmless redirects.
  const redirected = new Map<string, string[]>();
  for (const x of r.results) {
    if (x.finalPath && !x.bounced) redirected.set(x.finalPath, [...(redirected.get(x.finalPath) ?? []), x.viewport.name]);
  }
  for (const [to, vps] of redirected) lines.push(`${vps.length < all.size ? `[${vps.join(", ")}] ` : ""}redirected to ${to}`);

  for (const category of CATEGORY_ORDER) {
    const m = byCategory.get(category);
    if (!m?.size) continue;
    lines.push(`${CATEGORY_LABELS[category]}:`);
    const entries = [...m.entries()];
    // Asked for details: show every entry, it's what the call was for.
    const max = entries.some(([, e]) => e.details) ? entries.length : MAX_PER_CATEGORY;
    for (const [text, e] of entries.slice(0, max)) {
      // Overlays show build/server errors, which don't depend on the viewport. A tab can still miss one
      // (Vite only pushes it to tabs whose HMR socket is already connected), so never tag them.
      const partial = category !== "overlay" && e.vps.size > 0 && e.vps.size < all.size ? `[${[...e.vps].join(", ")}] ` : "";
      const n = Math.max(0, ...e.perVp.values());
      const times = n > 1 ? ` (×${n})` : "";
      lines.push(`  - ${partial}${text}${times}`);
      for (const [d, vps] of e.details ?? []) {
        const some = vps.size < e.vps.size ? `[${[...vps].join(", ")}] ` : "";
        lines.push(`      ${some}${d}`);
      }
    }
    if (entries.length > max) lines.push(`  - +${entries.length - max} more`);
  }
  const a11y = [...(byCategory.get("a11y")?.values() ?? [])];
  const a11yHint = a11y.length > 0 && !a11y.some((e) => e.details);

  const notes = [...new Set(r.results.flatMap((x) => x.notes))];
  const bounced = r.results.filter((x) => x.bounced).map((x) => x.viewport.name);
  // Only a guest check can have a login from run_steps on one viewport. A role's viewports share one saved login.
  if (r.role === "guest" && bounced.length && bounced.length < r.results.length) {
    notes.push(`only ${bounced.join(", ")} got redirected. Logins are per viewport, so a login done with run_steps on one viewport doesn't carry over. Use a role, or log in on each viewport`);
  }
  if (a11yHint) notes.push(`a11y: "details" lists every element (with colors and ratios for contrast)`);
  for (const n of notes) lines.push(`note: ${n}`);

  const rel = (p: string) => relative(root, p).split("\\").join("/");
  const shots = r.results.flatMap((x) => (x.screenshotPath ? [rel(x.screenshotPath)] : []));
  if (shots.length) lines.push(`screenshots: ${shots.join(", ")}`);
  const traces = r.results.flatMap((x) => (x.tracePath ? [rel(x.tracePath)] : []));
  if (traces.length) lines.push(`traces: ${traces.join(", ")} (open with: npx playwright show-trace <file>)`);

  return lines.join("\n");
}
