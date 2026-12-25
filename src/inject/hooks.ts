// runs in the page before Stoat loads so we can wrap fetch, XHR,
// WebSocket and console and catch everything from the start
import { redactHeaders, redactUrl, redactValue } from "../shared/redact";
import type { PageCommand, PageMessage, RawEvent, ReplayRequest } from "../shared/types";
import { FaultState, planFetch } from "./faults";
import { SecretMemory } from "./replay";

declare global {
  interface Window {
    __stoatLensInstalled?: boolean;
  }
}

const MAX_BODY_CHARS = 100_000;

const faults = new FaultState();
const secrets = new SecretMemory();
/** Which fetch calls are replays, keyed by their init object */
const replays = new WeakMap<object, string>();
/** Events we made up, so the loggers can mark them */
const synthetic = new WeakSet<Event>();

function emit(event: RawEvent): void {
  const msg: PageMessage = { __stoatLens: true, ts: Date.now(), event };
  try {
    window.postMessage(msg, location.origin === "null" ? "*" : location.origin);
  } catch {
    // something in there can't be cloned, send a JSON copy instead
    window.postMessage(JSON.parse(safeStringify(msg)), "*");
  }
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet();
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "object" && v !== null) {
      if (seen.has(v)) return "[circular]";
      seen.add(v);
    }
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "function") return `[function ${v.name || "anonymous"}]`;
    return v;
  });
}

/** Parse as JSON if we can, otherwise keep the text */
function parseBody(text: string): unknown {
  const t = text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) : text;
  try {
    return redactValue(JSON.parse(t));
  } catch {
    return t.length < text.length ? `${t}… [truncated ${text.length - t.length} chars]` : t;
  }
}

function describeBody(body: unknown): unknown {
  if (body == null) return undefined;
  if (typeof body === "string") return parseBody(body);
  if (body instanceof URLSearchParams) return parseBody(body.toString());
  if (body instanceof FormData) return "[form data]";
  if (body instanceof Blob) return `[blob ${body.size} bytes]`;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[binary ${(body as ArrayBuffer).byteLength} bytes]`;
  return "[unreadable body]";
}

function isTextual(contentType: string | null): boolean {
  return !contentType || /json|text|xml|javascript/.test(contentType);
}

function headersToObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => (out[k] = v));
  return out;
}

function installFetch(): void {
  const original = window.fetch;
  window.fetch = async function lensFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const started = performance.now();
    const req = input instanceof Request ? input : undefined;
    const url = req ? req.url : String(input);
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    const reqHeaders = headersToObject(new Headers(init?.headers ?? req?.headers));
    secrets.remember(url, reqHeaders, location.href);
    const replay = init ? replays.get(init) : undefined;
    const base = {
      kind: "http" as const,
      via: "fetch" as const,
      method,
      url: redactUrl(url),
      requestHeaders: redactHeaders(reqHeaders),
      requestBody: describeBody(init?.body),
      ...(replay ? { replay } : {}),
    };
    const plan = planFetch(faults, url, location.origin, Date.now());
    const simulated = plan.type !== "pass";
    if (plan.type === "fail") {
      // a short wait, real failures don't come back instantly either
      await new Promise((r) => setTimeout(r, 50));
      emit({ ...base, durationMs: performance.now() - started, responseHeaders: {}, error: plan.message, simulated });
      throw new TypeError(plan.message);
    }
    if (plan.type === "respond") {
      await new Promise((r) => setTimeout(r, 30));
      const headers = { "content-type": "application/json", ...plan.headers };
      emit({ ...base, status: plan.status, statusText: plan.statusText, durationMs: performance.now() - started, responseHeaders: headers, responseBody: plan.body, simulated });
      return new Response(JSON.stringify(plan.body), { status: plan.status, statusText: plan.statusText, headers });
    }
    if (plan.type === "delay") await new Promise((r) => setTimeout(r, plan.ms));
    let res: Response;
    try {
      res = await original.call(this, input, init);
    } catch (err) {
      emit({ ...base, durationMs: performance.now() - started, responseHeaders: {}, error: String((err as Error)?.message ?? err), simulated });
      throw err;
    }
    const durationMs = performance.now() - started;
    const responseHeaders = redactHeaders(headersToObject(res.headers));
    const finish = (responseBody?: unknown) =>
      emit({ ...base, status: res.status, statusText: res.statusText, durationMs, responseHeaders, responseBody, simulated });
    if (isTextual(res.headers.get("content-type")) && res.type !== "opaque") {
      res.clone().text().then((t) => finish(t ? parseBody(t) : undefined), () => finish("[body unavailable]"));
    } else {
      finish(`[${res.headers.get("content-type") ?? "unknown"} body]`);
    }
    return res;
  };
}

function installXhr(): void {
  const proto = XMLHttpRequest.prototype;
  const open = proto.open;
  const send = proto.send;
  const setHeader = proto.setRequestHeader;
  type Meta = { method: string; url: string; headers: Record<string, string>; started: number };
  const meta = new WeakMap<XMLHttpRequest, Meta>();

  proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    meta.set(this, { method: method.toUpperCase(), url: String(url), headers: {}, started: 0 });
    return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof proto.open;

  proto.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const m = meta.get(this);
    if (m) {
      m.headers[name] = value;
      secrets.remember(m.url, { [name]: value }, location.href);
    }
    return setHeader.call(this, name, value);
  };

  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const m = meta.get(this);
    if (m) {
      m.started = performance.now();
      this.addEventListener("loadend", () => {
        const headers: Record<string, string> = {};
        for (const line of this.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
          const i = line.indexOf(":");
          if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
        }
        let responseBody: unknown;
        try {
          responseBody = this.responseType === "" || this.responseType === "text" ? parseBody(this.responseText) : `[${this.responseType} body]`;
        } catch {
          responseBody = "[body unavailable]";
        }
        emit({
          kind: "http",
          via: "xhr",
          method: m.method,
          url: redactUrl(m.url),
          status: this.status || undefined,
          statusText: this.statusText,
          durationMs: performance.now() - m.started,
          requestHeaders: redactHeaders(m.headers),
          responseHeaders: redactHeaders(headers),
          requestBody: describeBody(body),
          responseBody,
          error: this.status === 0 ? "network error, CORS or aborted" : undefined,
        });
      });
    }
    return send.call(this, body);
  };
}

function frameData(data: unknown): { data: unknown; size: number; binary: boolean } {
  if (typeof data === "string") return { data: parseBody(data), size: data.length, binary: false };
  if (data instanceof Blob) return { data: `[blob]`, size: data.size, binary: true };
  if (data instanceof ArrayBuffer) return { data: `[arraybuffer]`, size: data.byteLength, binary: true };
  if (ArrayBuffer.isView(data)) return { data: `[binary]`, size: data.byteLength, binary: true };
  return { data: "[unknown frame]", size: 0, binary: true };
}

/** Sockets that are still open, so a fault can reach them */
const liveSockets = new Set<LensSocket>();

interface LensSocket extends WebSocket {
  /** Close as if the network or server did it */
  lensDrop(code: number, reason?: string): void;
  /** Hand the app a message the server never sent */
  lensInject(data: string): void;
}

function installWebSocket(): void {
  const Native = window.WebSocket;
  let counter = 0;

  class LensWebSocket extends Native implements LensSocket {
    /** Set once a fault closed it, anything real after that is held back */
    private lensDropped = false;

    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const connId = ++counter;
      const safeUrl = redactUrl(String(url));
      liveSockets.add(this);

      // these go first so they can stop an event before the app sees it
      for (const type of ["open", "message", "error", "close"]) {
        this.addEventListener(type, (ev) => {
          if (this.lensDropped && !synthetic.has(ev)) ev.stopImmediatePropagation();
        });
      }
      this.addEventListener("open", (ev) => {
        if (faults.get("offline", Date.now())) {
          // offline, so it never really connected
          ev.stopImmediatePropagation();
          this.lensDrop(1006);
        } else if (faults.get("expire-session", Date.now())) {
          // give the app a moment to authenticate, then turn it down
          setTimeout(() => this.expire(), 100);
        }
      });

      const sim = (ev: Event) => (synthetic.has(ev) ? { simulated: true } : {});
      this.addEventListener("open", () => emit({ kind: "ws-open", connId, url: safeUrl }));
      this.addEventListener("message", (ev: MessageEvent) =>
        emit({ kind: "ws-message", connId, direction: "in", ...frameData(ev.data), ...sim(ev) }),
      );
      this.addEventListener("error", (ev) => emit({ kind: "ws-error", connId, ...sim(ev) }));
      this.addEventListener("close", (ev: CloseEvent) => {
        liveSockets.delete(this);
        emit({ kind: "ws-close", connId, code: ev.code, reason: ev.reason, wasClean: ev.wasClean, ...sim(ev) });
      });
      (this as unknown as { __lensId: number }).__lensId = connId;
    }

    override send(data: Parameters<WebSocket["send"]>[0]): void {
      const connId = (this as unknown as { __lensId: number }).__lensId;
      emit({ kind: "ws-message", connId, direction: "out", ...frameData(data) });
      // sending on a dropped socket would throw where the real one wouldn't have
      if (!this.lensDropped) super.send(data);
    }

    lensDrop(code: number, reason = ""): void {
      if (this.lensDropped) return;
      this.lensDropped = true;
      // close the real one quietly, the app only hears about our version
      super.close();
      if (code !== 1000) this.fire(new Event("error"));
      this.fire(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
    }

    lensInject(data: string): void {
      if (!this.lensDropped) this.fire(new MessageEvent("message", { data }));
    }

    private expire(): void {
      this.lensInject(JSON.stringify({ type: "Error", data: { type: "InvalidSession" } }));
      this.lensDrop(1000);
    }

    private fire(ev: Event): void {
      synthetic.add(ev);
      this.dispatchEvent(ev);
    }
  }

  window.WebSocket = LensWebSocket as typeof WebSocket;
}

/** Sends a request from the Replay editor through our own fetch so it gets recorded */
function replayRequest(r: ReplayRequest): void {
  const { headers, missing } = secrets.fill(r.url, r.headers, location.href);
  if (missing.length) {
    // still send it, the server's answer says more than we could
    console.warn(`[Stoat Lens] no ${missing.join(", ")} seen on this site yet, replaying without it`);
  }
  const init: RequestInit = { method: r.method, headers };
  if (r.body !== undefined && !/^(GET|HEAD)$/i.test(r.method)) init.body = r.body;
  replays.set(init, r.id);
  // errors are recorded by the wrapper, nothing else to do with them here
  window.fetch(r.url, init).catch(() => {});
}

/** Commands from the panel or the app, passed on by relay.ts */
function installCommands(): void {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== window || ev.data?.__stoatLensCommand !== true) return;
    const cmd = ev.data.command as PageCommand;
    if (cmd.action === "replay") return replayRequest(cmd.request);
    if (cmd.action === "stop") {
      faults.stop();
      timers.forEach(clearTimeout);
      timers.clear();
      emit({ kind: "simulate", action: "stop" });
      return;
    }
    const fault = cmd.fault;
    const active = faults.start(fault, Date.now());
    emit({ kind: "simulate", action: "start", fault, until: active.until });
    const sockets = [...liveSockets];
    if (fault.kind === "drop-socket" || fault.kind === "offline") sockets.forEach((s) => s.lensDrop(1006));
    if (fault.kind === "expire-session") {
      for (const s of sockets) {
        s.lensInject(JSON.stringify({ type: "Error", data: { type: "InvalidSession" } }));
        s.lensDrop(1000);
      }
    }
    if (active.until > Date.now()) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        // only if it wasn't stopped or started again in the meantime
        if (!faults.get(fault.kind, Date.now())) emit({ kind: "simulate", action: "stop", fault });
      }, active.until - Date.now() + 50);
      timers.add(timer);
    }
  });
}

function serializeArg(arg: unknown): unknown {
  if (arg instanceof Error) return { __error: true, name: arg.name, message: arg.message, stack: arg.stack };
  if (typeof arg === "object" && arg !== null) {
    try {
      return redactValue(JSON.parse(safeStringify(arg)));
    } catch {
      return String(arg);
    }
  }
  if (typeof arg === "function" || typeof arg === "symbol" || typeof arg === "bigint") return String(arg);
  return arg;
}

function installConsole(): void {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[method];
    console[method] = function (...args: unknown[]) {
      try {
        emit({ kind: "console", method, args: args.map(serializeArg) });
      } catch {
        // never break the page's own logging
      }
      return original.apply(this, args);
    };
  }
}

function installErrors(): void {
  window.addEventListener("error", (ev) => {
    emit({
      kind: "exception",
      type: "error",
      message: ev.message || String(ev.error),
      stack: ev.error instanceof Error ? ev.error.stack : undefined,
      source: ev.filename ? `${ev.filename}:${ev.lineno}:${ev.colno}` : undefined,
    });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const r = ev.reason;
    emit({
      kind: "exception",
      type: "unhandledrejection",
      message: r instanceof Error ? r.message : typeof r === "string" ? r : safeStringify(r),
      stack: r instanceof Error ? r.stack : undefined,
    });
  });
}

function installNavigation(): void {
  emit({ kind: "navigation", how: "load", url: redactUrl(location.href) });
  for (const how of ["push", "replace"] as const) {
    const key = how === "push" ? "pushState" : "replaceState";
    const original = history[key];
    history[key] = function (this: History, ...args: Parameters<History["pushState"]>) {
      const result = original.apply(this, args);
      emit({ kind: "navigation", how, url: redactUrl(location.href) });
      return result;
    };
  }
  window.addEventListener("popstate", () => emit({ kind: "navigation", how: "pop", url: redactUrl(location.href) }));
}

if (!window.__stoatLensInstalled) {
  window.__stoatLensInstalled = true;
  installNavigation();
  installFetch();
  installXhr();
  installWebSocket();
  installCommands();
  installConsole();
  installErrors();
}
