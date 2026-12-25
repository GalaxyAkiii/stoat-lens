import type { LensEvent, PageCommand } from "../shared/types";
import { demoEvents } from "./demo";

export interface Handlers {
  /** Replaces everything, e.g. on first load */
  reset(events: LensEvent[]): void;
  add(event: LensEvent): void;
  /** Something to tell the user, like a command that couldn't be sent */
  notice(message: string): void;
}

export interface Transport {
  kind: "devtools" | "app" | "demo";
  start(handlers: Handlers): void;
  clear(): void;
  /** Sends a fault or replay to the Stoat tab */
  command(command: PageCommand): void;
  /** Gives events loaded from a saved session ids that won't clash, app only */
  renumber?(event: LensEvent): LensEvent;
}

interface TauriGlobal {
  core: { invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(name: string, cb: (e: { payload: T }) => void): Promise<() => void> };
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}

export const tauri = (): TauriGlobal | undefined => window.__TAURI__;

/** Inside Chrome devtools, events come from the background worker */
function devtoolsTransport(tabId: number): Transport {
  let port: chrome.runtime.Port | undefined;
  return {
    kind: "devtools",
    start(h) {
      const connect = () => {
        port = chrome.runtime.connect({ name: "lens-panel" });
        port.onMessage.addListener((msg: { type: string; events?: LensEvent[]; event?: LensEvent; reason?: string }) => {
          if (msg.type === "command-failed") h.notice(msg.reason ?? "Couldn't reach the Stoat tab");
          else if (msg.type === "backlog") h.reset(msg.events ?? []);
          else if (msg.type === "event" && msg.event) h.add(msg.event);
          else if (msg.type === "cleared") h.reset([]);
        });
        // the worker can get restarted, reconnect and grab the backlog again
        port.onDisconnect.addListener(() => setTimeout(connect, 300));
        port.postMessage({ type: "init", tabId });
      };
      connect();
    },
    clear() {
      port?.postMessage({ type: "clear" });
    },
    command(command) {
      port?.postMessage({ type: "command", command });
    },
  };
}

/** In the desktop app, both the extension's events and Railway logs come through Tauri */
function appTransport(t: TauriGlobal): Transport {
  // events from different browser tabs and the server all share one list here,
  // so give them fresh ids instead of trusting theirs to be unique
  let seq = 0;
  const renumber = (e: LensEvent): LensEvent => ({ ...e, id: ++seq });
  return {
    kind: "app",
    start(h) {
      // listen first so nothing slips through between the two
      t.event
        .listen<LensEvent>("lens-event", (e) => h.add(renumber(e.payload)))
        .then(() => t.core.invoke<LensEvent[]>("session_events"))
        .then((list) => h.reset(list.map(renumber)));
      t.event.listen<string>("command-failed", (e) => h.notice(e.payload));
      this.command = (command) => {
        t.core.invoke("page_command", { command }).catch((err) => h.notice(String(err)));
      };
    },
    command() {},
    clear() {
      // the old session stays saved, recording carries on in a new one
      t.core.invoke("session_new");
    },
    renumber,
  };
}

function demoTransport(): Transport {
  return {
    kind: "demo",
    start(h) {
      h.reset(demoEvents());
      this.command = () => h.notice("Open this in Chrome devtools or the desktop app to reach a Stoat tab");
    },
    clear() {},
    command() {},
  };
}

export function pickTransport(): Transport {
  const t = tauri();
  if (t) return appTransport(t);
  const devtools = typeof chrome !== "undefined" ? chrome.devtools : undefined;
  if (devtools?.inspectedWindow) return devtoolsTransport(devtools.inspectedWindow.tabId);
  return demoTransport();
}
