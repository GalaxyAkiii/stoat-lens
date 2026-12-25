import { formatTime } from "../shared/report";
import type { LensEvent } from "../shared/types";

/** Bucket widths to pick from, so the axis lands on round times */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400].map((s) => s * 1000);

/** Requests slower than this already show up as warnings, see classify.ts */
export const SLOW_MS = 3000;

const PLOT_H = 140;
const M = { top: 10, right: 76, bottom: 22, left: 48 };
/** Dots past this get dropped from the request chart, newest are kept */
const MAX_DOTS = 2000;
/** More services than this fold into Other, there are only 8 series colours */
const MAX_SERVICES = 7;

export function pickStep(spanMs: number, maxBuckets = 60): number {
  return STEPS.find((s) => spanMs / s <= maxBuckets) ?? STEPS[STEPS.length - 1];
}

/** A round top for the y axis, and the ticks up to it */
export function niceTicks(max: number, count = 4, whole = false): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  // counts can't be 2.5, so whole numbers skip the steps that land on halves
  const steps = whole ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10];
  const step = Math.max(whole ? 1 : 0, steps.map((m) => m * mag).find((s) => s >= raw)!);
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

export function percentile(sorted: number[], p: number): number | undefined {
  if (!sorted.length) return undefined;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0).replace(/\.0$/, "")} s`;
}

export interface Summary {
  requests: number;
  failed: number;
  p50?: number;
  p95?: number;
  /** Times the socket opened again after the first */
  reconnects: number;
  serverErrors: number;
}

const isRequest = (e: LensEvent) => e.raw.kind === "http";
const failed = (e: LensEvent) => e.raw.kind === "http" && (e.raw.error !== undefined || (e.raw.status ?? 0) >= 400);

export function summarize(events: LensEvent[]): Summary {
  const times = events.flatMap((e) => (e.raw.kind === "http" ? [e.raw.durationMs] : [])).sort((a, b) => a - b);
  const opens = events.filter((e) => e.raw.kind === "ws-open").length;
  return {
    requests: times.length,
    failed: events.filter(failed).length,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    reconnects: Math.max(0, opens - 1),
    serverErrors: events.filter((e) => e.side === "server" && e.level === "error").length,
  };
}

export interface Buckets {
  start: number;
  step: number;
  count: number;
}

export function bucketsFor(events: LensEvent[]): Buckets | undefined {
  if (!events.length) return undefined;
  let lo = Infinity;
  let hi = -Infinity;
  for (const e of events) {
    lo = Math.min(lo, e.ts);
    hi = Math.max(hi, e.ts);
  }
  const step = pickStep(Math.max(hi - lo, 1000));
  const start = Math.floor(lo / step) * step;
  return { start, step, count: Math.floor((hi - start) / step) + 1 };
}

export const bucketOf = (b: Buckets, ts: number) => Math.min(b.count - 1, Math.max(0, Math.floor((ts - b.start) / b.step)));

/** Errors and warnings per bucket, both sides */
export function problemCounts(events: LensEvent[], b: Buckets): { errors: number[]; warnings: number[] } {
  const errors = new Array(b.count).fill(0);
  const warnings = new Array(b.count).fill(0);
  for (const e of events) {
    if (e.level === "error") errors[bucketOf(b, e.ts)]++;
    else if (e.level === "warning") warnings[bucketOf(b, e.ts)]++;
  }
  return { errors, warnings };
}

/**
 * Log lines per service per bucket. Services are sorted by name so each keeps
 * its colour when another one turns up.
 */
export function serverCounts(events: LensEvent[], b: Buckets): { name: string; counts: number[] }[] {
  const by = new Map<string, number[]>();
  for (const e of events) {
    if (e.source !== "server") continue;
    let counts = by.get(e.tag);
    if (!counts) by.set(e.tag, (counts = new Array(b.count).fill(0)));
    counts[bucketOf(b, e.ts)]++;
  }
  const names = [...by.keys()].sort((a, c) => a.localeCompare(c));
  const kept = names.slice(0, names.length > MAX_SERVICES + 1 ? MAX_SERVICES : names.length);
  const series = kept.map((name) => ({ name, counts: by.get(name)! }));
  const rest = names.slice(kept.length);
  if (rest.length) {
    const counts = new Array(b.count).fill(0);
    for (const name of rest) by.get(name)!.forEach((n, i) => (counts[i] += n));
    series.push({ name: `Other (${rest.length})`, counts });
  }
  return series;
}

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const fmtCount = (n: number) => n.toLocaleString();

function timeLabel(ts: number, step: number): string {
  const t = formatTime(ts);
  return step >= 60_000 ? t.slice(0, 5) : t.slice(0, 8);
}

function shortPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + (u.search ? "?…" : "");
  } catch {
    return url;
  }
}

/** Rect with the top corners rounded, square where it meets the baseline */
function barPath(x: number, y: number, w: number, h: number, roundTop: boolean): string {
  const r = roundTop ? Math.min(4, w / 2, h) : 0;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

interface Hit {
  /** Tooltip rows: value then label, with an optional colour key */
  rows: { value: string; label: string; key?: string }[];
  heading: string;
  /** Event to open on click */
  pick?: { id: number; tab: "timeline" | "network" };
  x: number;
}

interface ChartModel {
  hit(px: number, py: number): Hit | undefined;
}

interface Handlers {
  open(id: number, tab: "timeline" | "network"): void;
}

/** The Graphs tab */
export class Graphs {
  private width = 0;
  private models = new Map<string, ChartModel>();
  private tables = new Set<string>();
  private events: LensEvent[] = [];
  private tip: HTMLElement;

  constructor(
    private el: HTMLElement,
    private on: Handlers,
  ) {
    this.tip = document.createElement("div");
    this.tip.className = "chart-tip";
    this.tip.hidden = true;
    new ResizeObserver(() => {
      if (!el.hidden && el.clientWidth !== this.width) this.render(this.events);
    }).observe(el);
    el.addEventListener("pointermove", (e) => this.hover(e));
    el.addEventListener("pointerleave", () => this.hideHover());
    el.addEventListener("click", (e) => this.click(e));
  }

  render(events: LensEvent[]): void {
    this.events = events;
    this.width = this.el.clientWidth;
    this.tip.hidden = true;
    const scroll = this.el.scrollTop;
    const b = bucketsFor(events);
    this.models.clear();
    if (!b) {
      this.el.innerHTML = `<div class="note">Nothing to graph yet. Graphs fill in as events come in.</div>`;
      return;
    }
    const s = summarize(events);
    const width = Math.max(320, this.width - 32);
    const x = (ts: number) => M.left + ((ts - b.start) / (b.count * b.step)) * (width - M.left - M.right);
    const axis = { b, x, width };
    this.el.innerHTML =
      this.tiles(s) +
      this.card("problems", "Errors and warnings", "Client and server, per " + formatStep(b.step), this.problems(events, axis)) +
      this.card("requests", "Request time", `Each dot is one API request`, this.requests(events, axis)) +
      this.card("server", "Server log lines", `Per service, per ${formatStep(b.step)}`, this.server(events, axis));
    this.el.append(this.tip);
    this.el.scrollTop = scroll;
  }

  private tiles(s: Summary): string {
    const tile = (label: string, value: string, note = "") =>
      `<div class="tile"><div class="tile-label">${label}</div><div class="tile-value">${value}</div><div class="tile-note">${note}</div></div>`;
    const failedShare = s.requests ? `${Math.round((s.failed / s.requests) * 100)}% of requests` : "";
    return (
      `<div class="tiles">` +
      tile("Requests", fmtCount(s.requests)) +
      tile("Failed requests", fmtCount(s.failed), failedShare) +
      tile("Request time", s.p50 === undefined ? "–" : formatMs(s.p50), s.p95 === undefined ? "" : `median, 95% under ${formatMs(s.p95)}`) +
      tile("Socket reconnects", fmtCount(s.reconnects)) +
      tile("Server errors", fmtCount(s.serverErrors)) +
      `</div>`
    );
  }

  private card(id: string, title: string, sub: string, body: { chart: string; table: string; legend?: string } | string): string {
    const empty = typeof body === "string";
    const showTable = !empty && this.tables.has(id);
    return (
      `<section class="card" data-chart="${id}">` +
      `<header><h3>${title}</h3><span class="muted">${esc(sub)}</span><span class="spacer"></span>` +
      (empty ? "" : (body.legend ?? "") + `<button data-table="${id}">${showTable ? "Chart" : "Table"}</button>`) +
      `</header>` +
      (empty ? `<p class="muted empty">${body}</p>` : showTable ? `<div class="table-wrap">${body.table}</div>` : body.chart) +
      `</section>`
    );
  }

  private frame(width: number, yTicks: number[], fmt: (v: number) => string, axis: { b: Buckets; x: (t: number) => number }, inner: string): string {
    const top = yTicks[yTicks.length - 1];
    const y = (v: number) => M.top + PLOT_H - (v / top) * PLOT_H;
    const grid = yTicks
      .map((t) => `<line class="grid" x1="${M.left}" x2="${width - M.right}" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="${M.left - 6}" y="${y(t) + 3.5}" text-anchor="end">${fmt(t)}</text>`)
      .join("");
    // time ticks every few buckets, aiming for about one per 90px
    const { b, x } = axis;
    const every = Math.max(1, Math.ceil(b.count / Math.max(1, Math.floor((width - M.left - M.right) / 90))));
    let xTicks = "";
    for (let i = 0; i <= b.count; i += every) {
      const t = b.start + i * b.step;
      xTicks += `<text class="tick" x="${x(t)}" y="${M.top + PLOT_H + 16}" text-anchor="middle">${timeLabel(t, b.step)}</text>`;
    }
    const base = M.top + PLOT_H;
    return (
      `<svg width="${width}" height="${M.top + PLOT_H + M.bottom}" class="chart">` +
      grid +
      `<line class="base" x1="${M.left}" x2="${width - M.right}" y1="${base}" y2="${base}"/>` +
      xTicks +
      inner +
      `<line class="crosshair" x1="0" x2="0" y1="${M.top}" y2="${base}" visibility="hidden"/>` +
      `</svg>`
    );
  }

  private problems(events: LensEvent[], axis: { b: Buckets; x: (t: number) => number; width: number }) {
    const { b, x, width } = axis;
    const { errors, warnings } = problemCounts(events, b);
    const total = errors.reduce((a, n, i) => a + n + warnings[i], 0);
    if (!total) return "No errors or warnings in this session.";
    const ticks = niceTicks(Math.max(...errors.map((n, i) => n + warnings[i])), 4, true);
    const top = ticks[ticks.length - 1];
    const h = (n: number) => (n / top) * PLOT_H;
    const band = x(b.start + b.step) - x(b.start);
    const w = Math.max(2, Math.min(24, band - 4));
    const base = M.top + PLOT_H;
    let bars = "";
    errors.forEach((err, i) => {
      const warn = warnings[i];
      if (!err && !warn) return;
      const left = x(b.start + i * b.step) + (band - w) / 2;
      const eh = h(err);
      if (err) bars += `<path class="m-error" d="${barPath(left, base - eh, w, eh, !warn)}"/>`;
      // the 2px gap between the two parts is cut from the warning segment
      const gap = err ? 2 : 0;
      const wh = h(warn) - gap;
      if (warn && wh > 0) bars += `<path class="m-warning" d="${barPath(left, base - eh - gap - wh, w, wh, true)}"/>`;
    });

    this.models.set("problems", {
      hit: (px) => {
        const i = Math.floor(((px - M.left) / (width - M.left - M.right)) * b.count);
        if (i < 0 || i >= b.count) return undefined;
        const from = b.start + i * b.step;
        const first =
          events.find((e) => e.level === "error" && bucketOf(b, e.ts) === i) ??
          events.find((e) => e.level === "warning" && bucketOf(b, e.ts) === i);
        return {
          heading: `${timeLabel(from, b.step)} to ${timeLabel(from + b.step, b.step)}`,
          rows: [
            { value: fmtCount(errors[i]), label: "errors", key: "var(--err-text)" },
            { value: fmtCount(warnings[i]), label: "warnings", key: "var(--warn-icon)" },
          ],
          pick: first && { id: first.id, tab: "timeline" },
          x: x(from) + band / 2,
        };
      },
    });

    const table = tableHtml(
      ["Time", "Errors", "Warnings"],
      errors.flatMap((n, i) => (n || warnings[i] ? [[timeLabel(b.start + i * b.step, b.step), fmtCount(n), fmtCount(warnings[i])]] : [])),
    );
    const legend =
      `<span class="legend"><span><i class="key-rect" style="background:var(--err-text)"></i>Errors</span>` +
      `<span><i class="key-rect" style="background:var(--warn-icon)"></i>Warnings</span></span>`;
    return { chart: this.frame(width, ticks, fmtCount, axis, bars), table, legend };
  }

  private requests(events: LensEvent[], axis: { b: Buckets; x: (t: number) => number; width: number }) {
    const { x, width } = axis;
    const reqs = events.filter(isRequest).slice(-MAX_DOTS);
    if (!reqs.length) return "No API requests in this session.";
    const ms = (e: LensEvent) => (e.raw.kind === "http" ? e.raw.durationMs : 0);
    const slowest = Math.max(...reqs.map(ms));
    // show the slow line once anything gets halfway there
    const ticks = niceTicks(slowest >= SLOW_MS / 2 ? Math.max(slowest, SLOW_MS) : slowest);
    const top = ticks[ticks.length - 1];
    const y = (v: number) => M.top + PLOT_H - (v / top) * PLOT_H;
    const pts = reqs.map((e) => ({ e, px: x(e.ts), py: y(ms(e)) }));
    let inner = pts.map((p) => `<circle class="m-dot" cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="4"/>`).join("");
    if (top >= SLOW_MS) {
      inner =
        `<line class="ref" x1="${M.left}" x2="${width - M.right}" y1="${y(SLOW_MS)}" y2="${y(SLOW_MS)}"/>` +
        `<text class="ref-label" x="${width - M.right + 6}" y="${y(SLOW_MS) + 3.5}">Slow, ${formatMs(SLOW_MS)}</text>` +
        inner;
    }

    this.models.set("requests", {
      hit: (px, py) => {
        // nearest dot within 24px, so nobody has to land on a 8px circle
        let best: (typeof pts)[number] | undefined;
        let bestD = 24 * 24;
        for (const p of pts) {
          const d = (p.px - px) ** 2 + (p.py - py) ** 2;
          if (d < bestD) [best, bestD] = [p, d];
        }
        if (!best || best.e.raw.kind !== "http") return undefined;
        const r = best.e.raw;
        return {
          heading: formatTime(best.e.ts),
          rows: [
            { value: formatMs(r.durationMs), label: `${r.method} ${shortPath(r.url)}`, key: "var(--s1)" },
            { value: r.status ? String(r.status) : "No response", label: r.error || r.statusText || "status" },
          ],
          pick: { id: best.e.id, tab: "network" },
          x: best.px,
        };
      },
    });

    const table = tableHtml(
      ["Time", "Request", "Status", "Time taken"],
      reqs
        .slice(-500)
        .reverse()
        .map((e) => {
          const r = e.raw.kind === "http" ? e.raw : undefined;
          return [formatTime(e.ts), `${r?.method} ${shortPath(r?.url ?? "")}`, r?.status ? String(r.status) : "none", formatMs(ms(e))];
        }),
    );
    // one unit per axis, not 500 ms next to 1 s
    const fmt = top >= 2000 ? (v: number) => `${v / 1000} s` : (v: number) => `${v} ms`;
    return { chart: this.frame(width, ticks, fmt, axis, inner), table };
  }

  private server(events: LensEvent[], axis: { b: Buckets; x: (t: number) => number; width: number }) {
    const { b, x, width } = axis;
    const series = serverCounts(events, b);
    if (!series.length) {
      return events.some((e) => e.side === "client")
        ? "No server logs in this session. Connect Railway from the Server tab in the desktop app."
        : "No server logs in this session.";
    }
    const ticks = niceTicks(Math.max(...series.flatMap((s) => s.counts)), 4, true);
    const top = ticks[ticks.length - 1];
    const y = (v: number) => M.top + PLOT_H - (v / top) * PLOT_H;
    const mid = (i: number) => x(b.start + i * b.step + b.step / 2);
    let lines = "";
    const ends: { name: string; y: number; slot: number }[] = [];
    series.forEach((s, slot) => {
      const d = s.counts.map((n, i) => `${i ? "L" : "M"}${mid(i).toFixed(1)},${y(n).toFixed(1)}`).join("");
      lines += `<path class="m-line" style="stroke:var(--s${slot + 1})" d="${d}"/>`;
      ends.push({ name: s.name, y: y(s.counts[s.counts.length - 1]), slot });
    });
    // name the lines at their ends when there are few and they sit apart
    const sorted = [...ends].sort((a, c) => a.y - c.y);
    const apart = sorted.every((e, i) => i === 0 || e.y - sorted[i - 1].y >= 13);
    if (series.length > 1 && series.length <= 4 && apart) {
      for (const e of ends) {
        const name = e.name.length > 11 ? e.name.slice(0, 10) + "…" : e.name;
        lines += `<text class="end-label" x="${mid(b.count - 1) + 6}" y="${e.y + 3.5}">${esc(name)}</text>`;
      }
    }

    this.models.set("server", {
      hit: (px) => {
        const i = Math.floor(((px - M.left) / (width - M.left - M.right)) * b.count);
        if (i < 0 || i >= b.count) return undefined;
        const first = events.find((e) => e.source === "server" && bucketOf(b, e.ts) === i);
        return {
          heading: `${timeLabel(b.start + i * b.step, b.step)} to ${timeLabel(b.start + (i + 1) * b.step, b.step)}`,
          rows: series.map((s, slot) => ({ value: fmtCount(s.counts[i]), label: s.name, key: `var(--s${slot + 1})` })),
          pick: first && { id: first.id, tab: "timeline" },
          x: mid(i),
        };
      },
    });

    const table = tableHtml(
      ["Time", ...series.map((s) => s.name)],
      series[0].counts.flatMap((_, i) =>
        series.some((s) => s.counts[i]) ? [[timeLabel(b.start + i * b.step, b.step), ...series.map((s) => fmtCount(s.counts[i]))]] : [],
      ),
    );
    // one service needs no legend, the subtitle says what it is
    const legend =
      series.length > 1
        ? `<span class="legend">${series.map((s, slot) => `<span><i class="key-line" style="background:var(--s${slot + 1})"></i>${esc(s.name)}</span>`).join("")}</span>`
        : `<span class="legend"><span class="muted">${esc(series[0].name)}</span></span>`;
    return { chart: this.frame(width, ticks, fmtCount, axis, lines), table, legend };
  }

  private target(e: Event): { card: HTMLElement; svg: SVGSVGElement; model: ChartModel } | undefined {
    const svg = (e.target as Element).closest?.("svg.chart") as SVGSVGElement | null;
    const card = svg?.closest<HTMLElement>(".card");
    const model = card && this.models.get(card.dataset.chart!);
    return svg && card && model ? { card, svg, model } : undefined;
  }

  private hover(e: PointerEvent): void {
    const t = this.target(e);
    if (!t) return this.hideHover();
    const box = t.svg.getBoundingClientRect();
    const hit = t.model.hit(e.clientX - box.left, e.clientY - box.top);
    if (!hit) return this.hideHover();
    // the same moment lines up on every chart, they share a time axis
    const xPos = String(hit.x);
    for (const line of this.el.querySelectorAll<SVGLineElement>(".crosshair")) {
      line.setAttribute("x1", xPos);
      line.setAttribute("x2", xPos);
      line.setAttribute("visibility", "visible");
    }
    t.svg.style.cursor = hit.pick ? "pointer" : "";

    this.tip.replaceChildren();
    const head = document.createElement("div");
    head.className = "tip-head";
    head.textContent = hit.heading;
    this.tip.append(head);
    for (const row of hit.rows) {
      const line = document.createElement("div");
      line.className = "tip-row";
      const key = document.createElement("i");
      key.className = "key-line";
      if (row.key) key.style.background = row.key;
      else key.style.visibility = "hidden";
      const value = document.createElement("b");
      value.textContent = row.value;
      const label = document.createElement("span");
      label.textContent = row.label;
      line.append(key, value, label);
      this.tip.append(line);
    }
    if (hit.pick) {
      const foot = document.createElement("div");
      foot.className = "tip-foot";
      foot.textContent = "Click to open in the list";
      this.tip.append(foot);
    }
    this.tip.hidden = false;
    const host = this.el.getBoundingClientRect();
    const left = box.left - host.left + hit.x + 14;
    const flip = left + this.tip.offsetWidth > this.el.clientWidth - 8;
    this.tip.style.left = `${flip ? left - this.tip.offsetWidth - 28 : left}px`;
    this.tip.style.top = `${e.clientY - host.top + this.el.scrollTop + 12}px`;
  }

  private hideHover(): void {
    this.tip.hidden = true;
    for (const line of this.el.querySelectorAll(".crosshair")) line.setAttribute("visibility", "hidden");
  }

  private click(e: MouseEvent): void {
    const toggle = (e.target as HTMLElement).closest<HTMLElement>("[data-table]");
    if (toggle) {
      const id = toggle.dataset.table!;
      if (this.tables.has(id)) this.tables.delete(id);
      else this.tables.add(id);
      return this.render(this.events);
    }
    const t = this.target(e);
    if (!t) return;
    const box = t.svg.getBoundingClientRect();
    const hit = t.model.hit(e.clientX - box.left, e.clientY - box.top);
    if (hit?.pick) {
      this.hideHover();
      this.on.open(hit.pick.id, hit.pick.tab);
    }
  }
}

function formatStep(step: number): string {
  if (step < 60_000) return `${step / 1000} ${step === 1000 ? "second" : "seconds"}`;
  if (step < 3_600_000) return step === 60_000 ? "minute" : `${step / 60_000} minutes`;
  return step === 3_600_000 ? "hour" : `${step / 3_600_000} hours`;
}

function tableHtml(head: string[], rows: string[][]): string {
  if (!rows.length) return `<p class="muted empty">Nothing to list.</p>`;
  // columns of numbers line up on the right, header included
  const num = head.map((_, i) => rows.every((r) => /^[\d,.]+( m?s)?$/.test(r[i])));
  const cls = (i: number) => (num[i] ? ` class="num"` : "");
  return (
    `<table class="data"><thead><tr>${head.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join("")}</tr></thead><tbody>` +
    rows.map((r) => `<tr>${r.map((c, i) => `<td${cls(i)}>${esc(c)}</td>`).join("")}</tr>`).join("") +
    `</tbody></table>`
  );
}
