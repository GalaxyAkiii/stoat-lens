import type { Fault, Level, LensEvent, RawEvent, Source } from "./types";

/** Requests slower than this get a warning */
export const SLOW_REQUEST_MS = 3000;

/** Socket events that would flood the list, shown under debug */
const QUIET_WS_TYPES = new Set([
  "Ping",
  "Pong",
  "ChannelStartTyping",
  "ChannelStopTyping",
  "UserPresence",
]);

const WS_CLOSE_CODES: Record<number, string> = {
  1000: "normal closure",
  1001: "going away",
  1002: "protocol error",
  1003: "unsupported data",
  1005: "no status",
  1006: "connection dropped",
  1008: "policy violation",
  1009: "message too big",
  1011: "server error",
  1012: "service restart",
  1013: "try again later",
  1015: "TLS handshake failed",
};

export interface Classified {
  source: Source;
  level: Level;
  title: string;
  tag: string;
  group?: string;
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return safeDecode(u.pathname) + u.search;
  } catch {
    return url;
  }
}

// emoji reactions are in the path, show them as emoji
function safeDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function hostPath(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
}

/** API errors come back as { type: "InvalidSession", ... } */
export function stoatErrorType(body: unknown): string | undefined {
  if (body && typeof body === "object" && "type" in body) {
    const t = (body as { type: unknown }).type;
    if (typeof t === "string") return t;
  }
  return undefined;
}

function header(headers: Record<string, string>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

function classifyHttp(e: Extract<RawEvent, { kind: "http" }>): Classified {
  const base = `${e.method} ${pathOf(e.url)}`;
  const tag = "API";
  if (e.error !== undefined || e.status === undefined || e.status === 0) {
    return { source: "network", level: "error", tag, title: `${base} failed: ${e.error ?? "no response"}` };
  }
  const errType = e.status >= 400 ? stoatErrorType(e.responseBody) : undefined;
  const suffix = errType ? ` ${errType}` : "";
  const title = `${base} → ${e.status}${suffix}`;

  if (e.status >= 500) return { source: "network", level: "error", tag, title };
  if (e.status === 401 || e.status === 403) return { source: "network", level: "error", tag, title };
  if (e.status === 429) {
    // Stoat sends ms, the standard header is in seconds
    const ms = header(e.responseHeaders, "x-ratelimit-reset-after");
    const secs = header(e.responseHeaders, "retry-after");
    const wait = ms ? `, retry in ${ms} ms` : secs ? `, retry in ${secs}s` : "";
    return { source: "network", level: "warning", tag, title: `${title} (rate limited${wait})` };
  }
  if (e.status >= 400) return { source: "network", level: "warning", tag, title };
  if (header(e.responseHeaders, "x-ratelimit-remaining") === "0") {
    return { source: "network", level: "warning", tag, title: `${title} (rate limit used up)` };
  }
  if (e.durationMs > SLOW_REQUEST_MS) {
    return { source: "network", level: "warning", tag, title: `${title} (slow, ${Math.round(e.durationMs)} ms)` };
  }
  return { source: "network", level: "info", tag, title };
}

function wsType(data: unknown): string | undefined {
  return stoatErrorType(data);
}

function classifyWs(e: Extract<RawEvent, { kind: `ws-${string}` }>): Classified {
  const group = `ws#${e.connId}`;
  const tag = "WS";
  switch (e.kind) {
    case "ws-open":
      return { source: "websocket", level: "info", tag, group, title: `Connected to ${hostPath(e.url)}` };
    case "ws-error":
      return { source: "websocket", level: "error", tag, group, title: "WebSocket error (connection failed or dropped)" };
    case "ws-close": {
      const meaning = WS_CLOSE_CODES[e.code] ?? (e.code >= 4000 ? "application-defined" : "unknown");
      const reason = e.reason ? ` "${e.reason}"` : "";
      const level: Level = e.code === 1000 ? "info" : "warning";
      return { source: "websocket", level, tag, group, title: `Connection closed (${e.code}, ${meaning})${reason}` };
    }
    case "ws-message": {
      const arrow = e.direction === "in" ? "↓" : "↑";
      if (e.binary) {
        return { source: "websocket", level: "info", tag, group, title: `${arrow} binary frame (${e.size} bytes)` };
      }
      const type = wsType(e.data);
      if (!type) return { source: "websocket", level: "info", tag, group, title: `${arrow} ${e.size} bytes` };
      if (type === "Error" && e.direction === "in") {
        const inner = stoatErrorType((e.data as { data?: unknown }).data) ?? "unknown";
        return { source: "websocket", level: "error", tag, group, title: `${arrow} Error: ${inner}` };
      }
      if (type === "Bulk") {
        const v = (e.data as { v?: unknown[] }).v;
        return { source: "websocket", level: "info", tag, group, title: `${arrow} Bulk (${Array.isArray(v) ? v.length : "?"} events)` };
      }
      const level: Level = QUIET_WS_TYPES.has(type) ? "debug" : "info";
      return { source: "websocket", level, tag, group, title: `${arrow} ${type}` };
    }
  }
}

export function stringifyArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && "__error" in arg) {
    return String((arg as { message?: unknown }).message ?? "Error");
  }
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

function truncate(s: string, n = 200): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > n ? oneLine.slice(0, n - 1) + "…" : oneLine;
}

export function classify(e: RawEvent): Classified {
  switch (e.kind) {
    case "http":
      return classifyHttp(e);
    case "ws-open":
    case "ws-close":
    case "ws-error":
    case "ws-message":
      return classifyWs(e);
    case "console": {
      const level: Level =
        e.method === "error" ? "error" : e.method === "warn" ? "warning" : e.method === "debug" ? "debug" : "info";
      return { source: "console", level, tag: `console.${e.method}`, title: truncate(e.args.map(stringifyArg).join(" ")) || "(empty)" };
    }
    case "exception":
      return {
        source: "console",
        level: "error",
        tag: e.type === "unhandledrejection" ? "rejection" : "exception",
        title: truncate(e.message),
      };
    case "simulate":
      return {
        source: "console",
        level: "info",
        tag: "Simulate",
        title:
          e.action === "start"
            ? `Simulating: ${describeFault(e.fault!)}`
            : e.fault
              ? `Finished simulating: ${describeFault(e.fault)}`
              : "Stopped all simulations",
      };
    case "navigation": {
      const path = pathOf(e.url);
      const toLogin = /^\/login(\/|$|\?)/.test(path);
      return {
        source: "console",
        level: toLogin && e.how !== "load" ? "warning" : "info",
        tag: "Navigation",
        title: toLogin && e.how !== "load" ? `Sent to login page: ${path}` : `${e.how === "load" ? "Page loaded" : "Navigated"}: ${path}`,
      };
    }
  }
}

export function describeFault(f: Fault): string {
  switch (f.kind) {
    case "drop-socket":
      return "socket dropped";
    case "expire-session":
      return `session expired for ${f.seconds} s`;
    case "rate-limit":
      return `API rate limited for ${f.seconds} s`;
    case "slow":
      return `API ${f.ms / 1000} s slower for ${f.seconds} s`;
    case "offline":
      return `offline for ${f.seconds} s`;
  }
}

// start from the clock so ids don't repeat after the worker restarts
let nextId = Date.now() * 1000;
export function toLensEvent(ts: number, raw: RawEvent): LensEvent {
  const c = classify(raw);
  // anything a fault made up says so, so it's never mistaken for the real thing
  if ("simulated" in raw && raw.simulated) c.title += " [simulated]";
  if (raw.kind === "http" && raw.replay) c.title += " [replay]";
  return { id: nextId++, ts, side: "client", raw, ...c };
}

