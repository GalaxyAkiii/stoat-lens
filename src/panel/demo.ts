// shown when panel.html is opened outside devtools, for working on the UI
// it's a socket drop where the reconnect gets refused and you get logged out
import { toLensEvent } from "../shared/classify";
import type { LensEvent, RawEvent } from "../shared/types";

const API = "https://stoat.chat/api";
const json = { "content-type": "application/json" };
const rl = (remaining: number) => ({ ...json, "x-ratelimit-limit": "20", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset-after": "8400" });
const auth = { "x-session-token": "[redacted]" };

function http(method: string, path: string, status: number, durationMs: number, body?: unknown, headers = rl(17)): RawEvent {
  return { kind: "http", via: "fetch", method, url: API + path, status, statusText: "", durationMs, requestHeaders: auth, responseHeaders: headers, responseBody: body };
}

export function demoEvents(): LensEvent[] {
  const t0 = Date.now() - 95_000;
  const steps: [number, RawEvent][] = [
    [0, { kind: "navigation", how: "load", url: "https://stoat.chat/app" }],
    [120, http("GET", "/", 200, 84, { revolt: "0.8.9", features: { autumn: { enabled: true } } })],
    [260, http("GET", "/users/@me", 200, 112, { _id: "01HZY8...", username: "galaxy", online: true })],
    [300, { kind: "ws-open", connId: 1, url: "wss://stoat.chat/events?version=1&format=json&token=[redacted]" }],
    [340, { kind: "ws-message", connId: 1, direction: "in", data: { type: "Authenticated" }, size: 24, binary: false }],
    [610, { kind: "ws-message", connId: 1, direction: "in", data: { type: "Ready", users: [], servers: [], channels: [] }, size: 184_233, binary: false }],
    [700, http("GET", "/sync/unreads", 200, 145, [])],
    [705, http("POST", "/sync/settings/fetch", 200, 98, { theme: [0, "{}"] })],
    [1200, { kind: "console", method: "info", args: ["[voice] LiveKit ready"] }],
    [9000, { kind: "ws-message", connId: 1, direction: "out", data: { type: "BeginTyping", channel: "01J0A..." }, size: 52, binary: false }],
    [11000, http("POST", "/channels/01J0A.../messages", 200, 210, { _id: "01J0B...", content: "hello!" })],
    [11050, { kind: "ws-message", connId: 1, direction: "in", data: { type: "Message", _id: "01J0B...", content: "hello!" }, size: 412, binary: false }],
    [20000, { kind: "ws-message", connId: 1, direction: "out", data: { type: "Ping", data: 1 }, size: 28, binary: false }],
    [20040, { kind: "ws-message", connId: 1, direction: "in", data: { type: "Pong", data: 1 }, size: 28, binary: false }],
    [24000, http("GET", "/servers/01HX.../members", 200, 4120, { members: [], users: [] })],
    [31000, http("PUT", "/channels/01J0A.../messages/01J0B.../reactions/%F0%9F%91%8D", 204, 95, undefined, rl(0))],
    [31400, http("PUT", "/channels/01J0A.../messages/01J0B.../reactions/%F0%9F%8E%89", 429, 40, { type: "RateLimited", retry_after: 8400 }, rl(0))],
    [40000, { kind: "ws-message", connId: 1, direction: "out", data: { type: "Ping", data: 2 }, size: 28, binary: false }],
    [40045, { kind: "ws-message", connId: 1, direction: "in", data: { type: "Pong", data: 2 }, size: 28, binary: false }],
    [61000, { kind: "ws-close", connId: 1, code: 1006, reason: "", wasClean: false }],
    [61010, { kind: "console", method: "warn", args: ["[events] disconnected, reconnecting in 1s"] }],
    [62020, { kind: "ws-open", connId: 2, url: "wss://stoat.chat/events?version=1&format=json&token=[redacted]" }],
    [62090, { kind: "ws-message", connId: 2, direction: "in", data: { type: "Error", data: { type: "InvalidSession" } }, size: 48, binary: false }],
    [62095, { kind: "ws-close", connId: 2, code: 1000, reason: "", wasClean: true }],
    [62110, http("GET", "/users/@me", 401, 61, { type: "InvalidSession", location: "crates/core/database/src/models/sessions/model.rs:42" })],
    [62115, { kind: "console", method: "error", args: [{ __error: true, name: "Error", message: "Session is no longer valid, logging out", stack: "Error: Session is no longer valid, logging out\n    at Client.handleAuthError (client.ts:412:13)\n    at EventClient.<anonymous> (client.ts:233:9)" }] }],
    [62130, { kind: "exception", type: "unhandledrejection", message: "TypeError: Cannot read properties of undefined (reading 'username')", stack: "TypeError: Cannot read properties of undefined (reading 'username')\n    at ProfileBadge (ProfileBadge.tsx:18:31)\n    at Sidebar (Sidebar.tsx:77:5)" }],
    [62150, { kind: "navigation", how: "replace", url: "https://stoat.chat/login/auth" }],
  ];
  const client = steps.map(([dt, raw]) => toLensEvent(t0 + dt, raw));
  return [...client, ...serverLines(t0)].sort((a, c) => a.ts - c.ts).map((e, i) => ({ ...e, id: i + 1 }));
}

/** Made up backend lines so the Server tab and graphs have something in them */
function serverLines(t0: number): LensEvent[] {
  const line = (dt: number, service: string, level: LensEvent["level"], text: string): LensEvent => ({
    id: 0,
    ts: t0 + dt,
    source: "server",
    side: "server",
    level,
    tag: service,
    title: text,
    raw: { kind: "server-log", source: "railway", service, line: text },
  });
  const out: LensEvent[] = [];
  // a steady trickle from both, then a burst on the api when the socket drops
  for (let dt = 0; dt < 95_000; dt += 2500) {
    out.push(line(dt, "api", "info", `INFO rocket::server: GET /users/@me 200 (${80 + (dt % 7) * 9}ms)`));
    if (dt % 5000 === 0) out.push(line(dt + 400, "events", "debug", "DEBUG revolt_bonfire: heartbeat ok"));
    if (dt % 10_000 === 0) out.push(line(dt + 900, "events", "info", "INFO revolt_bonfire: 3 clients connected"));
  }
  for (let dt = 61_000; dt < 63_000; dt += 150) out.push(line(dt, "events", "info", "INFO revolt_bonfire: client reconnecting"));
  out.push(line(62_080, "api", "error", "ERROR revolt_database: session not found, returning InvalidSession"));
  out.push(line(24_050, "api", "warning", "WARN revolt_database::drivers: slow query on members (4.1s)"));
  return out;
}
