import { relative } from "node:path";
import { fmtMs } from "../app/manager.js";
import { carriedLine } from "../browser/project-session.js";
import { CATEGORY_LABELS, CATEGORY_ORDER, type Category } from "../check/problems.js";
import { describeStep } from "./describe.js";
import type { FlowResult, FlowStepResult } from "./flow.js";

const MAX_PER_CATEGORY = 5;
/** Passed steps shown before the failing one; earlier ones fold into a single line. */
const PASSED_CONTEXT = 3;
const SLOW_STEP_MS = 1000;

const range = (a: FlowStepResult, b: FlowStepResult) => (a === b ? a.entry.id : `${a.entry.id}–${b.entry.id}`);
const slow = (r: FlowStepResult) => (r.outcome.ms >= SLOW_STEP_MS ? ` (${fmtMs(r.outcome.ms)})` : "");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The steps that passed before the run stopped: the last few in full, the earlier ones folded into one line. */
function passedLines(passed: FlowStepResult[]): string[] {
  const lines: string[] = [];
  const folded = passed.slice(0, Math.max(0, passed.length - PASSED_CONTEXT));
  if (folded.length) lines.push(`  ✓ ${range(folded[0]!, folded[folded.length - 1]!)} (${plural(folded.length, "step")})`);
  for (const s of passed.slice(folded.length)) {
    lines.push(`  ✓ ${s.entry.id} ${describeStep(s.entry.step)}${slow(s)}${s.outcome.note ? ` · ${s.outcome.note}` : ""}`);
  }
  return lines;
}

/** Short text report: one header line, then only what needs attention. */
export function formatFlowReport(r: FlowResult, root: string): string {
  const what = r.name ? `flow "${r.name}"` : "steps";
  const who = r.role !== "guest" ? ` as ${r.role}` : "";
  const vp = r.viewport.name !== "desktop" ? ` · ${r.viewport.name}` : "";
  const problems = new Map<Category, Map<string, number>>();
  for (const p of r.problems) {
    let m = problems.get(p.category);
    if (!m) problems.set(p.category, (m = new Map()));
    m.set(p.text, (m.get(p.text) ?? 0) + 1);
  }
  const problemCount = [...problems.values()].reduce((n, m) => n + m.size, 0);
  const seen = problemCount ? ` · ${problemCount} problem${problemCount === 1 ? "" : "s"} seen` : "";

  const lines: string[] = [];
  if (r.failed) {
    const at = r.ran.indexOf(r.failed) + 1;
    lines.push(`${what}${who}${vp} · FAILED at step ${at} of ${r.total} (${r.failed.entry.id}) · ${fmtMs(r.ms)}${seen}`);
  } else if (r.crashed) {
    const where = r.ran.length ? `after step ${r.ran.length} of ${r.total}` : `before step 1 of ${r.total}`;
    lines.push(`${what}${who}${vp} · CRASHED ${where} · ${fmtMs(r.ms)}${seen}`);
  } else {
    const first = r.ran[0];
    const last = r.ran[r.ran.length - 1];
    const ids = first && last ? ` (${range(first, last)})` : "";
    lines.push(`${what}${who}${vp} · OK · ${r.ran.length} step${r.ran.length === 1 ? "" : "s"}${ids} · ${fmtMs(r.ms)}${seen}`);
  }
  if (r.appNote) lines.push(`(${r.appNote})`);
  if (r.loginNote) lines.push(`(${r.loginNote})`);
  if (r.carried) lines.push(`(${carriedLine(r.role, r.carried)})`);

  const notRun = r.total - r.ran.length;
  if (r.failed) {
    lines.push(...passedLines(r.ran.slice(0, -1)));
    lines.push(`  ✗ ${r.failed.entry.id} ${describeStep(r.failed.entry.step)}`);
    lines.push(`    → ${r.failed.outcome.error}`);
    if (notRun) lines.push(`  (${plural(notRun, "more step")} not run)`);
    if (r.overlay) lines.push(`page shows an error overlay: ${r.overlay}`);
  } else if (r.crashed) {
    // Every step that ran finished (a step never throws); the run stopped between steps.
    const [why, ...detail] = r.crashed;
    lines.push(...passedLines(r.ran));
    lines.push(`  ✗ ${why}`);
    for (const d of detail) lines.push(`      ${d}`);
    if (notRun) lines.push(`  (${plural(notRun, "more step")} not run)`);
  } else {
    for (const s of r.ran) if (s.outcome.note) lines.push(`  ${s.entry.id} ${describeStep(s.entry.step)} · ${s.outcome.note}`);
  }
  if (r.url) lines.push(`now on ${r.url}${r.title ? ` "${r.title}"` : ""}`);

  if (problemCount) {
    lines.push("seen while running:");
    for (const category of CATEGORY_ORDER) {
      const m = problems.get(category);
      if (!m?.size) continue;
      const entries = [...m.entries()];
      for (const [text, n] of entries.slice(0, MAX_PER_CATEGORY)) {
        lines.push(`  - ${CATEGORY_LABELS[category]}: ${text}${n > 1 ? ` (×${n})` : ""}`);
      }
      if (entries.length > MAX_PER_CATEGORY) lines.push(`  - ${CATEGORY_LABELS[category]}: +${entries.length - MAX_PER_CATEGORY} more`);
    }
  }

  for (const n of r.notes) lines.push(`note: ${n}`);
  const rel = (p: string) => relative(root, p).split("\\").join("/");
  if (r.screenshotPath) lines.push(`screenshot: ${rel(r.screenshotPath)}`);
  if (r.tracePath) lines.push(`trace: ${rel(r.tracePath)} (open with: npx playwright show-trace <file>)`);
  return lines.join("\n");
}
