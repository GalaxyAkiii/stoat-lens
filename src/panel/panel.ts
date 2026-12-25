import { stringifyArg } from "../shared/classify";
import { buildReport, formatTime, relatedTo } from "../shared/report";
import type { Level, LensEvent, Source } from "../shared/types";
import { Graphs } from "./graphs";
import { DockerSetup } from "./docker";
import { RailwaySetup } from "./railway";
import { Sessions, plural } from "./sessions";
import { Simulator } from "./simulate";
import { headerLines, parseHeaderLines } from "../inject/replay";
import { pickTransport } from "./transport";

type Tab = "timeline" | Source | "graphs";

const VERSION = "0.8.0";
const MAX_ROWS = 3000;

const state = {
  events: [] as LensEvent[],
  tab: "timeline" as Tab,
  levels: new Set<Level>(["error", "warning", "info"]),
  sides: new Set<"client" | "server">(["client", "server"]),
  query: "",
  selectedId: undefined as number | undefined,
  paused: false,
  /** Came in while paused */
  held: [] as LensEvent[],
  /** Looking at a saved session, so live events aren't shown */
  viewingSaved: false,
  /** Request whose Replay editor is open */
  replaying: undefined as number | undefined,
  /** Replay we're waiting on, so we can show it when it comes back */
  pendingReplay: undefined as string | undefined,
};

const transport = pickTransport();

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const list = $<HTMLElement>("#list");
const detail = $<HTMLElement>("#detail");
const serverSetup = $<HTMLElement>("#server-setup");
const serverBar = $<HTMLElement>("#server-bar");
let railway: RailwaySetup | undefined;
let docker: DockerSetup | undefined;
/** Which source the Server tab's setup page shows */
let serverSource: "railway" | "docker" = "railway";
let sessions: Sessions | undefined;
const simulator = new Simulator($("#simulate"), $("#simulate-menu"), (command) => transport.command(command), () => state.events);
const graphsEl = $<HTMLElement>("#graphs");
const graphs = new Graphs(graphsEl, {
  open(id, tab) {
    state.tab = tab;
    const e = state.events.find((x) => x.id === id);
    if (e) state.levels.add(e.level);
    select(id, true);
  },
});

/** Live events can arrive many times a second, the graphs don't need that */
let lastGraphs = 0;
let graphsTimer: ReturnType<typeof setTimeout> | undefined;
function renderGraphs(): void {
  const wait = lastGraphs + 1000 - Date.now();
  if (wait > 0) {
    graphsTimer ??= setTimeout(() => {
      graphsTimer = undefined;
      if (state.tab === "graphs") renderGraphs();
    }, wait);
    return;
  }
  lastGraphs = Date.now();
  graphs.render(state.events);
}

function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function pretty(value: unknown): string {
  if (value === undefined) return "(none)";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function searchText(e: LensEvent): string {
  const r = e.raw;
  const extra = r.kind === "http" ? r.url : r.kind === "ws-open" ? r.url : "";
  return `${e.title} ${e.tag} ${extra}`.toLowerCase();
}

function inTab(e: LensEvent, tab: Tab): boolean {
  if (tab === "graphs") return false;
  return tab === "timeline" ? state.sides.has(e.side) : e.source === tab;
}

function visible(e: LensEvent): boolean {
  if (!inTab(e, state.tab)) return false;
  if (!state.levels.has(e.level)) return false;
  return !state.query || searchText(e).includes(state.query);
}

function toast(msg: string): void {
  const t = $<HTMLElement>("#toast");
  t.textContent = msg;
  t.hidden = false;
  setTimeout(() => (t.hidden = true), 1800);
}

const ERROR_ICON = `<svg class="lvl error" viewBox="0 0 12 12"><circle cx="6" cy="6" r="6" fill="currentColor"/><path d="M4 4l4 4M8 4l-4 4" stroke="var(--bg)" stroke-width="1.3"/></svg>`;
const WARNING_ICON = `<svg class="lvl warning" viewBox="0 0 12 12"><path d="M6 .8l5.6 10.2H.4z" fill="currentColor"/><path d="M6 4.3v3.2M6 8.6v1" stroke="var(--bg)" stroke-width="1.3"/></svg>`;

function levelIcon(level: Level): string {
  return level === "error" ? ERROR_ICON : level === "warning" ? WARNING_ICON : "<span></span>";
}

function rowHtml(e: LensEvent, cls = ""): string {
  return (
    `<div class="row ${e.level} ${cls}" data-id="${e.id}">` +
    `<span class="time">${formatTime(e.ts)}</span>` +
    levelIcon(e.level) +
    `<span class="side ${e.side}">${e.side}</span>` +
    (cls.includes("compact") ? "" : `<span class="tag">${esc(e.tag)}</span>`) +
    `<span class="title" title="${esc(e.title)}">${esc(e.title)}</span></div>`
  );
}

let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render(): void {
  simulator.update();
  renderCounts();
  renderServer();
  $<HTMLElement>("#sides").hidden = state.tab !== "timeline";
  $<HTMLElement>(".sides-sep").hidden = state.tab !== "timeline";

  // graphs show the whole session, so the list filters don't apply there
  const onGraphs = state.tab === "graphs";
  for (const sel of ["#search", ".filter-sep", "#levels", ".levels-sep"]) $<HTMLElement>(sel).hidden = onGraphs;
  graphsEl.hidden = !onGraphs;
  if (onGraphs) {
    list.hidden = true;
    detail.hidden = true;
    renderFooter();
    return renderGraphs();
  }

  const selected = state.events.find((e) => e.id === state.selectedId);
  const related = new Set(selected ? relatedTo(selected, state.events).map((e) => e.id) : []);

  const rows = state.events.filter(visible);
  const shown = rows.slice(-MAX_ROWS);
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;

  if (!shown.length) {
    list.innerHTML = `<div class="note">${emptyMessage()}</div>`;
  } else {
    const trimmed = rows.length > shown.length ? `<div class="note">${rows.length - shown.length} older events not shown, filter to find them</div>` : "";
    list.innerHTML =
      trimmed +
      shown.map((e) => rowHtml(e, e.id === state.selectedId ? "selected" : related.has(e.id) ? "related" : "")).join("");
  }
  if (atBottom && !selected) list.scrollTop = list.scrollHeight;

  renderDetail(selected);
  renderFooter();
}

function emptyMessage(): string {
  if (state.events.length === 0) {
    if (transport.kind === "demo") return "No events";
    if (transport.kind === "app") {
      return railway?.bridge.connected
        ? "Nothing yet. Reload the Stoat tab to capture it from the start."
        : "Waiting for the browser extension. Open Stoat in Chrome with the Stoat Lens extension installed.";
    }
    return "Nothing recorded yet. Reload the page to capture it from the start.";
  }
  return "Nothing matches the current filter";
}

function renderCounts(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".tabs [data-tab]")) {
    const tab = btn.dataset.tab as Tab;
    const inThis = state.events.filter((e) => inTab(e, tab) && e.level !== "debug");
    const errors = inThis.filter((e) => e.level === "error").length;
    const count = btn.querySelector(".count")!;
    count.textContent = errors ? String(errors) : "";
    count.classList.toggle("errors", errors > 0);
    btn.classList.toggle("active", tab === state.tab);
  }
  for (const chip of document.querySelectorAll<HTMLButtonElement>("#levels button")) {
    const level = chip.dataset.level as Level;
    const n = state.events.filter((e) => inTab(e, state.tab) && e.level === level).length;
    chip.querySelector("span")!.textContent = level === "error" || level === "warning" ? (n ? String(n) : "") : "";
    chip.classList.toggle("on", state.levels.has(level));
  }
  for (const chip of document.querySelectorAll<HTMLButtonElement>("#sides button")) {
    chip.classList.toggle("on", state.sides.has(chip.dataset.side as "client"));
  }
}

function renderFooter(): void {
  const errors = state.events.filter((e) => e.level === "error").length;
  const warnings = state.events.filter((e) => e.level === "warning").length;
  const parts = [
    transport.kind === "demo"
      ? "Sample data"
      : state.viewingSaved
        ? "Saved session"
        : state.paused
          ? `Paused, ${state.held.length} waiting`
          : "Recording",
    plural(state.events.length, "event"),
    plural(errors, "error"),
    plural(warnings, "warning"),
  ];
  if (railway) {
    const b = railway.bridge;
    parts.push(b.error ? b.error : b.connected ? "Extension connected" : "Extension not connected");
    parts.push(railway.summary());
    if (docker?.streaming) parts.push(docker.summary());
  }
  $<HTMLElement>("#status").innerHTML = parts.map((p) => `<span>${esc(p)}</span>`).join("");
}

function kv(obj: Record<string, string>): string {
  const entries = Object.entries(obj);
  if (!entries.length) return `<p class="muted">(none)</p>`;
  return `<div class="kv">${entries.map(([k, v]) => `<span>${esc(k)}</span><span>${esc(v)}</span>`).join("")}</div>`;
}

function section(title: string, body: string): string {
  return `<h3>${esc(title)}</h3><div class="body">${body}</div>`;
}

function preBlock(value: unknown): string {
  return `<pre>${esc(pretty(value))}</pre>`;
}

function renderDetail(e: LensEvent | undefined): void {
  if (!e) {
    detail.hidden = true;
    setDetail("");
    state.replaying = undefined;
    return;
  }
  detail.hidden = false;
  // leave the editor alone while it's open, re-rendering would wipe what's typed
  if (state.replaying === e.id && detail.querySelector(".replay")) return;
  if (state.replaying !== e.id) state.replaying = undefined;
  if (state.replaying !== undefined && e.raw.kind === "http") {
    setDetail(replayEditor(e, e.raw));
    return;
  }
  const r = e.raw;
  const meta: Record<string, string> = { Time: formatTime(e.ts), Level: e.level, From: e.side };
  let body = "";

  switch (r.kind) {
    case "http":
      Object.assign(meta, { Status: String(r.status ?? "none"), Duration: `${Math.round(r.durationMs)} ms`, Via: r.via, URL: r.url });
      if (r.error) body += section("Failure", preBlock(r.error));
      body += section("Response body", preBlock(r.responseBody));
      body += section("Response headers", kv(r.responseHeaders));
      if (r.requestBody !== undefined) body += section("Request body", preBlock(r.requestBody));
      body += section("Request headers", kv(r.requestHeaders));
      break;
    case "ws-message":
      Object.assign(meta, { Direction: r.direction === "in" ? "received" : "sent", Size: `${r.size} B`, Socket: `#${r.connId}` });
      body += section("Data", preBlock(r.data));
      break;
    case "ws-open":
      Object.assign(meta, { Socket: `#${r.connId}`, URL: r.url });
      break;
    case "ws-close":
      Object.assign(meta, { Socket: `#${r.connId}`, Code: String(r.code), Clean: r.wasClean ? "yes" : "no" });
      if (r.reason) meta.Reason = r.reason;
      break;
    case "ws-error":
      meta.Socket = `#${r.connId}`;
      body += section("Note", `<p class="muted">Browsers don't say why a socket errored, the close event right after it usually has the code.</p>`);
      break;
    case "console":
      body += section("Arguments", r.args.map((a) => preBlock(a && typeof a === "object" && "__error" in a ? (a as { stack?: string }).stack ?? stringifyArg(a) : a)).join(""));
      break;
    case "exception":
      if (r.source) meta.Source = r.source;
      body += section("Stack", preBlock(r.stack ?? r.message));
      break;
    case "navigation":
      meta.URL = r.url;
      break;
    case "server-log":
      meta.Service = r.service;
      body += section("Log line", preBlock(r.line));
      break;
  }

  const related = relatedTo(e, state.events).slice(0, 40);
  const relatedHtml = related.length
    ? `<h3>Around this time</h3><div class="related">${related.map((x) => rowHtml(x, "compact")).join("")}</div>`
    : "";

  const target = state.tab === "timeline" ? e.source : "timeline";
  const targetName = target === "websocket" ? "WebSocket" : target[0].toUpperCase() + target.slice(1);

  const html =
    `<div class="head"><span class="title" title="${esc(e.title)}">${esc(e.title)}</span>` +
    (r.kind === "http" && transport.kind !== "demo" ? `<button data-act="replay" title="Edit this request and send it again from the Stoat tab">Replay</button>` : "") +
    `<button data-show-in="${target}">Show in ${targetName}</button>` +
    `<button class="close" title="Close (Esc)">✕</button></div>` +
    section("General", kv(meta)) +
    relatedHtml +
    body;
  setDetail(html);
}

let lastDetailHtml = "";
/**
 * Busy streams render many times a second, and swapping the buttons out
 * mid click loses the click, so only touch it when something changed
 */
function setDetail(html: string): void {
  if (html === lastDetailHtml) return;
  detail.innerHTML = html;
  lastDetailHtml = html;
}

function replayEditor(e: LensEvent, r: Extract<LensEvent["raw"], { kind: "http" }>): string {
  const body = r.requestBody === undefined ? "" : typeof r.requestBody === "string" ? r.requestBody : JSON.stringify(r.requestBody, null, 2);
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  if (!methods.includes(r.method)) methods.push(r.method);
  return (
    `<div class="head"><span class="title">Replay ${esc(r.method)} ${esc(r.url)}</span>` +
    `<button class="close" title="Close (Esc)">✕</button></div>` +
    `<form class="replay" data-id="${e.id}">` +
    `<p class="muted">Sends a real request from the Stoat tab, so it does whatever it says. ` +
    `<code>[redacted]</code> headers get the tab's own token back, only for the site it came from.</p>` +
    `<div class="replay-line"><select name="method">${methods.map((m) => `<option${m === r.method ? " selected" : ""}>${m}</option>`).join("")}</select>` +
    `<input name="url" value="${esc(r.url)}" spellcheck="false" /></div>` +
    `<label>Headers <span class="muted">one per line, name: value</span></label>` +
    `<textarea name="headers" rows="${Math.min(8, Object.keys(r.requestHeaders).length + 2)}" spellcheck="false">${esc(headerLines(r.requestHeaders))}</textarea>` +
    `<label>Body</label>` +
    `<textarea name="body" rows="10" spellcheck="false">${esc(body)}</textarea>` +
    `<div class="replay-actions"><button type="button" data-act="replay-cancel">Cancel</button><button type="submit" class="primary">Send</button></div>` +
    `</form>`
  );
}

function sendReplay(form: HTMLFormElement): void {
  const data = new FormData(form);
  const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const body = String(data.get("body") ?? "");
  state.pendingReplay = id;
  transport.command({
    action: "replay",
    request: {
      id,
      method: String(data.get("method")),
      url: String(data.get("url")).trim(),
      headers: parseHeaderLines(String(data.get("headers") ?? "")),
      body: body.trim() ? body : undefined,
    },
  });
  state.replaying = undefined;
  toast("Sent, it'll show up when it's back");
  render();
}

/**
 * Slots an event in by time. Nearly always it's the newest so this is a push,
 * but catch-up logs from a server can arrive after newer client events.
 */
function insertByTime(list: LensEvent[], e: LensEvent): void {
  let i = list.length;
  while (i > 0 && list[i - 1].ts > e.ts) i--;
  list.splice(i, 0, e);
}

function addEvent(e: LensEvent): void {
  // still saved by the app, it'll be there on going back to live
  if (state.viewingSaved) return;
  if (e.raw.kind === "http" && e.raw.replay && e.raw.replay === state.pendingReplay) {
    // jump to the answer to the replay
    state.pendingReplay = undefined;
    state.selectedId = e.id;
    state.levels.add(e.level);
    if (state.tab !== "timeline" && state.tab !== "network") state.tab = "network";
    insertByTime(state.events, e);
    scheduleRender();
    requestAnimationFrame(() => requestAnimationFrame(() => list.querySelector(`[data-id="${e.id}"]`)?.scrollIntoView({ block: "center" })));
    return;
  }
  if (state.paused) {
    state.held.push(e);
    renderFooter();
    return;
  }
  insertByTime(state.events, e);
  if (state.events.length > 5000) state.events.splice(0, state.events.length - 5000);
  scheduleRender();
}

let lastSetupHtml = "";
/** Setting up a second source while the first one streams */
let addingSource = false;
let lastBarHtml = "";

/** Server tab: Railway setup in the app, a pointer to the app elsewhere */
function renderServer(): void {
  const onServer = state.tab === "server";
  const hasServerEvents = state.events.some((e) => e.source === "server");
  let setup = "";
  if (onServer && railway && docker) {
    // an edit button picks the source, otherwise show setup until something streams
    if (railway.editing) serverSource = "railway";
    if (docker.editing) serverSource = "docker";
    const nothingYet = !railway.streaming && !docker.streaming;
    if (nothingYet || railway.editing || docker.editing || addingSource) {
      const pick = (s: typeof serverSource, label: string) =>
        `<button data-source="${s}" class="${serverSource === s ? "on" : ""}">${label}</button>`;
      const back = !nothingYet && addingSource ? `<button class="link" data-source-done>Back to logs</button>` : "";
      setup =
        `<div class="source-pick"><span class="muted">Logs from</span><div class="toggles">${pick("railway", "Railway")}${pick("docker", "Docker")}</div>${back}</div>` +
        (serverSource === "railway" ? railway.html() : docker.html());
    }
  } else if (onServer && !railway && !hasServerEvents) {
    setup = `<div class="setup"><h2>Server logs</h2><p class="muted">Server logs come from the Stoat Lens desktop app, which can stream them from Railway or Docker. Events from this tab show up there too.</p></div>`;
  }
  // only touch the DOM when it changed, so typing in the form isn't wiped
  if (setup !== lastSetupHtml) {
    serverSetup.innerHTML = setup;
    lastSetupHtml = setup;
  }
  serverSetup.hidden = !setup;
  list.hidden = !!setup;

  let bar = onServer && railway && docker && !setup ? railway.barHtml() + docker.barHtml() : "";
  // room for the other source while one is streaming
  if (bar && !(railway!.streaming && docker!.streaming)) {
    const other = railway!.streaming ? "docker" : "railway";
    bar += `<div class="server-bar add"><button class="link" data-add-source="${other}">Add ${other === "docker" ? "Docker" : "Railway"} logs too</button></div>`;
  }
  if (bar !== lastBarHtml) {
    serverBar.innerHTML = bar;
    lastBarHtml = bar;
  }
  serverBar.hidden = !bar;
}

function lastPageUrl(): string | undefined {
  for (let i = state.events.length - 1; i >= 0; i--) {
    const r = state.events[i].raw;
    if (r.kind === "navigation") return r.url;
  }
  return undefined;
}

function copyText(text: string): void {
  // navigator.clipboard is usually blocked inside devtools
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (ok) toast("Report copied");
  else navigator.clipboard.writeText(text).then(() => toast("Report copied"), () => toast("Couldn't copy"));
}

function select(id: number | undefined, scroll = false): void {
  state.selectedId = id;
  render();
  if (scroll && id !== undefined) list.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: "center" });
}

document.querySelector(".tabs")!.addEventListener("click", (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-tab]");
  if (!btn) return;
  state.tab = btn.dataset.tab as Tab;
  lastGraphs = 0;
  const sel = state.events.find((e) => e.id === state.selectedId);
  if (sel && !visible(sel)) state.selectedId = undefined;
  render();
});

$("#levels").addEventListener("click", (ev) => {
  const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-level]");
  if (!chip) return;
  const level = chip.dataset.level as Level;
  if (state.levels.has(level)) state.levels.delete(level);
  else state.levels.add(level);
  render();
});

$("#sides").addEventListener("click", (ev) => {
  const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-side]");
  if (!chip) return;
  const side = chip.dataset.side as "client" | "server";
  if (state.sides.has(side)) state.sides.delete(side);
  else state.sides.add(side);
  render();
});

$<HTMLInputElement>("#search").addEventListener("input", (ev) => {
  state.query = (ev.target as HTMLInputElement).value.trim().toLowerCase();
  render();
});

list.addEventListener("click", (ev) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>(".row");
  if (!row) return;
  const id = Number(row.dataset.id);
  select(state.selectedId === id ? undefined : id);
});

detail.addEventListener("submit", (ev) => {
  ev.preventDefault();
  sendReplay(ev.target as HTMLFormElement);
});

detail.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement;
  if (target.closest(".close")) return select(undefined);
  if (target.closest("[data-act=replay]")) {
    state.replaying = state.selectedId;
    return render();
  }
  if (target.closest("[data-act=replay-cancel]")) {
    state.replaying = undefined;
    setDetail("");
    return render();
  }
  const showIn = target.closest<HTMLElement>("[data-show-in]");
  if (showIn) {
    state.tab = showIn.dataset.showIn as Tab;
    return select(state.selectedId, true);
  }
  const row = target.closest<HTMLElement>(".row");
  if (row) {
    const id = Number(row.dataset.id);
    const e = state.events.find((x) => x.id === id);
    if (e && !visible(e)) {
      state.tab = "timeline";
      state.levels.add(e.level);
      state.query = "";
      $<HTMLInputElement>("#search").value = "";
    }
    select(id, true);
  }
});

document.addEventListener("keydown", (ev) => {
  if (["INPUT", "TEXTAREA", "SELECT"].includes((ev.target as HTMLElement).tagName)) return;
  if (ev.key === "Escape") return select(undefined);
  if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
  const rows = state.events.filter(visible);
  if (!rows.length) return;
  ev.preventDefault();
  const i = rows.findIndex((e) => e.id === state.selectedId);
  const next = i < 0 ? (ev.key === "ArrowDown" ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + (ev.key === "ArrowDown" ? 1 : -1)));
  select(rows[next].id, true);
});

$("#pause").addEventListener("click", () => {
  state.paused = !state.paused;
  $("#pause").classList.toggle("on", state.paused);
  $("#pause").title = state.paused ? "Resume" : "Pause";
  if (!state.paused && state.held.length) {
    for (const e of state.held) insertByTime(state.events, e);
    state.held = [];
  }
  render();
});

$("#clear").addEventListener("click", () => {
  if (state.viewingSaved) return toast("Go back to live to clear");
  transport.clear();
  void sessions?.refresh();
  // devtools tells us once the worker has cleared, the others don't
  if (transport.kind !== "devtools") {
    state.events = [];
    state.held = [];
    state.selectedId = undefined;
    render();
  }
});

$("#copy").addEventListener("click", () => {
  copyText(buildReport(state.events, { pageUrl: lastPageUrl(), version: VERSION }));
});

$("#export").addEventListener("click", () => {
  const data = { tool: "stoat-lens", version: VERSION, exportedAt: new Date().toISOString(), pageUrl: lastPageUrl(), events: state.events };
  const contents = JSON.stringify(data, null, 2);
  const name = `stoat-lens-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
  // the app's webview doesn't do downloads, ask where to save instead
  if (transport.kind === "app") {
    window.__TAURI__!.core
      .invoke<string | null>("export_recording", { contents, name })
      .then((path) => path && toast(`Saved to ${path}`), (e) => toast(String(e)));
    return;
  }
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const params = new URLSearchParams(location.search);

if (transport.kind === "devtools") {
  if (chrome.devtools.panels.themeName === "dark") document.documentElement.classList.add("dark");
} else {
  const dark = params.get("theme") === "dark" || (params.get("theme") !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

if (transport.kind === "app") {
  document.documentElement.classList.add("app");
  // the window has no title bar on Mac, the tab strip takes its place
  if (navigator.userAgent.includes("Mac")) document.documentElement.classList.add("mac");
  railway = new RailwaySetup(serverSetup, serverBar, () => render());
  docker = new DockerSetup(serverSetup, serverBar, () => render());
  serverSetup.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const source = target.closest<HTMLElement>("[data-source]")?.dataset.source;
    if (source) {
      serverSource = source as typeof serverSource;
      railway!.editing = false;
      docker!.editing = false;
      if (railway!.streaming || docker!.streaming) addingSource = true;
      render();
    }
    if (target.closest("[data-source-done]")) {
      addingSource = false;
      render();
    }
  });
  serverBar.addEventListener("click", (e) => {
    const other = (e.target as HTMLElement).closest<HTMLElement>("[data-add-source]")?.dataset.addSource;
    if (!other) return;
    serverSource = other as typeof serverSource;
    addingSource = true;
    render();
  });
  // once the new source starts streaming, go back to the logs
  for (const name of ["railway-changed", "docker-changed"]) {
    window.__TAURI__!.event.listen(name, () => {
      addingSource = false;
    });
  }
  $("#clear").title = "New session. This one stays saved under Sessions";
  $<HTMLElement>("#sessions").hidden = false;
  $<HTMLElement>(".sessions-sep").hidden = false;

  const load = async (id?: number) => {
    const list = await window.__TAURI__!.core.invoke<LensEvent[]>("session_events", { id });
    state.events = list.map(transport.renumber!);
    state.held = [];
    state.selectedId = undefined;
    render();
  };
  sessions = new Sessions($("#sessions"), $("#sessions-menu"), $("#viewing"), {
    open(session) {
      state.viewingSaved = true;
      void load(session.id);
    },
    live() {
      state.viewingSaved = false;
      void load();
    },
  });
}

transport.start({
  reset(events) {
    state.events = events;
    state.held = [];
    if (transport.kind === "demo" && params.get("select")) {
      state.selectedId = events.find((e) => e.title.includes(params.get("select")!))?.id;
    } else if (!events.some((e) => e.id === state.selectedId)) {
      state.selectedId = undefined;
    }
    scheduleRender();
  },
  add: addEvent,
  notice: toast,
});
render();
