import { relative } from "node:path";
import { fmtPercent } from "./diff.js";
import type { VisualResult, VisualViewportResult } from "./run.js";

const num = (n: number) => n.toLocaleString("en-US");

function line(r: VisualViewportResult, rel: (p: string) => string, threshold: number): string {
  const o = r.outcome;
  const vp = r.viewport.name;
  switch (o.kind) {
    case "same": {
      const within = o.diff.changed > 0 ? ` (${fmtPercent(o.diff.percent)} changed, within the ${threshold}% threshold)` : "";
      return `${vp}: same as baseline${within}`;
    }
    case "changed": {
      const d = o.diff;
      const where = d.box ? `, around x ${d.box.x}–${d.box.x + d.box.width}, y ${d.box.y}–${d.box.y + d.box.height}` : "";
      const size = d.size
        ? `. The page is ${d.size.current.width}×${d.size.current.height}, the baseline ${d.size.baseline.width}×${d.size.baseline.height}`
        : "";
      return `${vp}: CHANGED · ${fmtPercent(d.percent)} of the page (${num(d.changed)} px)${where}${size}. Diff: ${rel(o.diffPath)}`;
    }
    case "new":
      return `${vp}: no baseline yet, saved this as the baseline (${rel(r.baselinePath)})`;
    case "approved":
      return `${vp}: ${o.replaced ? "baseline replaced" : "baseline saved"} (${rel(r.baselinePath)})`;
    case "skipped":
      return `${vp}: not compared, nothing saved: ${o.why}`;
  }
}

export function formatVisualReport(v: VisualResult, root: string, approving = false): string {
  const rel = (p: string) => relative(root, p).split("\\").join("/");
  const who = v.role === "guest" ? "" : ` as ${v.role}`;
  const changed = v.results.filter((r) => r.outcome.kind === "changed").length;
  const skipped = v.results.filter((r) => r.outcome.kind === "skipped").length;
  const vps = v.results.map((r) => r.viewport.name).join(", ");
  const lines: string[] = [];

  const allSame = v.results.every((r) => r.outcome.kind === "same" && r.outcome.diff.changed === 0);
  if (allSame && !v.results.some((r) => r.otherProblems)) {
    lines.push(`${v.path}${who} · visual · same as baseline · ${vps}`);
  } else {
    const head = approving ? "approve" : changed ? `${changed} changed` : skipped ? `${skipped} not compared` : "OK";
    lines.push(`${v.path}${who} · visual · ${head} · ${vps}`);
    for (const r of v.results) lines.push(`  - ${line(r, rel, v.threshold)}`);
    const others = Math.max(0, ...v.results.map((r) => r.otherProblems));
    if (others) lines.push(`note: the page also has ${others} other problem${others === 1 ? "" : "s"} (errors, failed requests). Run check_page for details`);
  }
  if (v.check.appNote) lines.push(`(${v.check.appNote})`);
  if (v.check.loginNote) lines.push(`(${v.check.loginNote})`);
  if (changed && !approving) lines.push("If the change is wanted, run approve_baseline to make it the new baseline.");
  return lines.join("\n");
}
