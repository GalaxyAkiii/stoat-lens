import { stringifyArg } from "./classify";
import type { LensEvent } from "./types";

/** How close in time two events need to be to count as related */
export const RELATED_WINDOW_MS = 1500;

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Events around `target`, or on the same socket */
export function relatedTo(target: LensEvent, all: LensEvent[], windowMs = RELATED_WINDOW_MS): LensEvent[] {
  return all.filter(
    (e) =>
      e.id !== target.id &&
      e.level !== "debug" &&
      (Math.abs(e.ts - target.ts) <= windowMs || (target.group !== undefined && e.group === target.group && e.level !== "info")),
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const LEVEL_LABEL = { error: "ERROR", warning: "WARN ", info: "info ", debug: "debug" } as const;

export function eventLine(e: LensEvent): string {
  return `${formatTime(e.ts)} ${LEVEL_LABEL[e.level]} [${e.side}] ${e.tag.padEnd(8)} ${e.title}`;
}

function errorDetail(e: LensEvent): string | undefined {
  const r = e.raw;
  if (r.kind === "http" && r.responseBody !== undefined) {
    return `Response body: ${stringifyArg(r.responseBody).slice(0, 500)}`;
  }
  if (r.kind === "exception" && r.stack) return r.stack.split("\n").slice(0, 6).join("\n");
  if (r.kind === "console") {
    const err = r.args.find((a) => a && typeof a === "object" && "__error" in a) as { stack?: string } | undefined;
    if (err?.stack) return err.stack.split("\n").slice(0, 6).join("\n");
  }
  return undefined;
}

/**
 * Text report of errors and what happened around them, for issues or chats
 */
export function buildReport(events: LensEvent[], meta: { pageUrl?: string; version: string }): string {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  const problems = sorted.filter((e) => e.level === "error" || e.level === "warning");
  const errors = problems.filter((e) => e.level === "error").length;
  const lines: string[] = [];
  lines.push(`## Stoat Lens report`);
  lines.push("");
  if (meta.pageUrl) lines.push(`- Page: ${meta.pageUrl}`);
  if (sorted.length) {
    lines.push(`- Captured: ${formatTime(sorted[0].ts)} to ${formatTime(sorted[sorted.length - 1].ts)} (${new Date(sorted[0].ts).toDateString()})`);
  }
  lines.push(`- Events: ${sorted.length} total, ${plural(errors, "error")}, ${plural(problems.length - errors, "warning")}`);
  lines.push(`- Tool: Stoat Lens ${meta.version} (secrets redacted)`);
  lines.push("");

  if (!problems.length) {
    lines.push("No errors or warnings were captured.");
    return lines.join("\n");
  }

  // problems plus whatever happened around them
  const shown = new Set<number>();
  for (const p of problems) {
    shown.add(p.id);
    for (const r of relatedTo(p, sorted)) shown.add(r.id);
  }
  lines.push("### Timeline around problems");
  lines.push("");
  lines.push("```");
  let prev: LensEvent | undefined;
  for (const e of sorted) {
    if (!shown.has(e.id)) continue;
    if (prev && e.ts - prev.ts > RELATED_WINDOW_MS * 2) lines.push("   ⋮");
    lines.push(eventLine(e));
    prev = e;
  }
  lines.push("```");

  const detailed = problems.filter((p) => p.level === "error").slice(0, 10);
  const details = detailed.map((e) => [e, errorDetail(e)] as const).filter(([, d]) => d);
  if (details.length) {
    lines.push("");
    lines.push("### Error details");
    for (const [e, d] of details) {
      lines.push("");
      lines.push(`**${formatTime(e.ts)} ${e.title}**`);
      lines.push("```");
      lines.push(d!);
      lines.push("```");
    }
  }
  return lines.join("\n");
}
