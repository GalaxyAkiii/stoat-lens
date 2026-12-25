// passes events from the page hooks on to the background worker,
// needed since the hooks run in the page and can't use chrome.runtime
import type { PageCommand, PageMessage } from "../shared/types";

let port: chrome.runtime.Port | undefined;
const queue: PageMessage[] = [];

function connect(): chrome.runtime.Port | undefined {
  try {
    const p = chrome.runtime.connect({ name: "lens-page" });
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      port = undefined;
      // the worker restarted, connect again so commands can still reach us
      setTimeout(flush, 500);
    });
    // faults and replays go on to the hooks in the page
    p.onMessage.addListener((msg: { type: string; command?: PageCommand }) => {
      if (msg.type === "command") window.postMessage({ __stoatLensCommand: true, command: msg.command }, location.origin);
    });
    return p;
  } catch {
    // extension got reloaded, nothing to send to until the page reloads
    return undefined;
  }
}

function flush(): void {
  if (!port) port = connect();
  if (!port) return;
  while (queue.length) {
    const msg = queue.shift()!;
    try {
      port.postMessage(msg);
    } catch {
      queue.unshift(msg);
      port = undefined;
      return;
    }
  }
}

window.addEventListener("message", (ev: MessageEvent) => {
  if (ev.source !== window) return;
  const data = ev.data as PageMessage | undefined;
  if (!data || data.__stoatLens !== true) return;
  queue.push(data);
  if (queue.length > 10_000) queue.splice(0, queue.length - 10_000);
  flush();
});
