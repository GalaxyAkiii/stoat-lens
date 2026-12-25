/** What the page hooks send, before it's sorted into levels */
export type RawEvent =
  | {
      kind: "http";
      via: "fetch" | "xhr";
      method: string;
      url: string;
      status?: number;
      statusText?: string;
      durationMs: number;
      requestHeaders: Record<string, string>;
      responseHeaders: Record<string, string>;
      requestBody?: unknown;
      responseBody?: unknown;
      /** No response at all, e.g. offline, CORS or aborted */
      error?: string;
      /** Made up by a simulated fault, never reached the server */
      simulated?: boolean;
      /** Set when it was sent from the Replay editor, matches ReplayRequest.id */
      replay?: string;
    }
  | { kind: "ws-open"; connId: number; url: string }
  | {
      kind: "ws-message";
      connId: number;
      direction: "in" | "out";
      /** Parsed if it's JSON */
      data: unknown;
      size: number;
      binary: boolean;
      simulated?: boolean;
    }
  | { kind: "ws-close"; connId: number; code: number; reason: string; wasClean: boolean; simulated?: boolean }
  | { kind: "ws-error"; connId: number; simulated?: boolean }
  | { kind: "console"; method: "log" | "info" | "warn" | "error" | "debug"; args: unknown[] }
  | {
      kind: "exception";
      type: "error" | "unhandledrejection";
      message: string;
      stack?: string;
      source?: string;
    }
  | { kind: "navigation"; how: "load" | "push" | "replace" | "pop"; url: string }
  | { kind: "simulate"; action: "start" | "stop"; fault?: Fault; until?: number };

/** Something going wrong on purpose, see src/inject/faults.ts */
export type Fault =
  | { kind: "drop-socket" }
  | { kind: "expire-session"; seconds: number }
  | { kind: "rate-limit"; seconds: number }
  | { kind: "slow"; ms: number; seconds: number }
  | { kind: "offline"; seconds: number };

export type FaultCommand = { action: "start"; fault: Fault } | { action: "stop" };

export interface ReplayRequest {
  /** Picked by the panel so it can find the result */
  id: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** Sent from the panel or the app to the page */
export type PageCommand = FaultCommand | { action: "replay"; request: ReplayRequest };

export type Level = "error" | "warning" | "info" | "debug";

/** Which tab an event shows up in, server is for backend logs later on */
export type Source = "network" | "websocket" | "console" | "server";

export interface LensEvent {
  id: number;
  /** ms since epoch */
  ts: number;
  source: Source;
  /** Whether it came from the page or the backend */
  side: "client" | "server";
  level: Level;
  /** Line shown in the list */
  title: string;
  /** Short label, e.g. API, WS or console.error */
  tag: string;
  /** Same value for everything on one socket */
  group?: string;
  raw: RawEvent | ServerLog;
}

/** A log line from a backend source like Railway, built in app/src-tauri/src/serverlog.rs */
export interface ServerLog {
  kind: "server-log";
  source: "railway" | "docker";
  service: string;
  line: string;
  severity?: string;
}

/** Message posted from the page to the relay */
export interface PageMessage {
  __stoatLens: true;
  ts: number;
  event: RawEvent;
}
