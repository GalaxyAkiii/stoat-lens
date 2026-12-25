// sends events on to the Stoat Lens desktop app when it's running,
// the devtools panel keeps working the same either way
import type { LensEvent, PageCommand } from "../shared/types";

type AppMessage = { type: "command"; command: PageCommand };
let commandHandler: ((msg: AppMessage) => void) | undefined;

/** Messages the app sends back, like faults to simulate or requests to replay */
export function onAppCommand(handler: (msg: AppMessage) => void): void {
  commandHandler = handler;
}

/** Has to match PORT in app/src-tauri/src/bridge.rs */
export const BRIDGE_URL = "ws://127.0.0.1:47821";

// each failed attempt can put a line in the extension's error log,
// so back off while the app is closed rather than retry constantly
const MIN_RETRY_MS = 5000;
const MAX_RETRY_MS = 60_000;

let socket: WebSocket | undefined;
let lastAttempt = 0;
let retryMs = MIN_RETRY_MS;

/**
 * Connect if we aren't already, `backlog` is sent first so the app
 * sees what happened before it was opened
 */
export function ensureBridge(backlog: () => LensEvent[]): void {
  if (socket || Date.now() - lastAttempt < retryMs) return;
  lastAttempt = Date.now();
  let ws: WebSocket;
  try {
    ws = new WebSocket(BRIDGE_URL);
  } catch {
    return;
  }
  socket = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    retryMs = MIN_RETRY_MS;
    ws.send(JSON.stringify({ type: "batch", events: backlog() }));
  };
  ws.onclose = () => {
    if (socket === ws) socket = undefined;
    // the app being quit after a good connection shouldn't count against it
    if (!opened) retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  };
  // an error is always followed by close, nothing else to do
  ws.onerror = () => {};
  ws.onmessage = (ev) => {
    try {
      commandHandler?.(JSON.parse(String(ev.data)));
    } catch {
      // not something we understand
    }
  };
}

export function sendToApp(event: LensEvent): void {
  sendToAppRaw({ type: "event", event });
}

export function sendToAppRaw(msg: unknown): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}
