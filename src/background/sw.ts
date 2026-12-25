// holds each tab's events for the panel, keeps the badge count up to date,
// registers the page scripts and passes events on to the desktop app
import { toLensEvent } from "../shared/classify";
import { ensureBridge, onAppCommand, sendToApp, sendToAppRaw } from "./bridge";
import { DEFAULT_ORIGINS } from "../shared/origins";
import type { LensEvent, PageCommand, PageMessage } from "../shared/types";

const MAX_EVENTS_PER_TAB = 5000;
/** Kept per tab in case Chrome suspends the worker */
const PERSISTED_EVENTS_PER_TAB = 1500;

const events = new Map<number, LensEvent[]>();
const panels = new Map<number, Set<chrome.runtime.Port>>();
/** The relay in each Stoat tab, for sending commands back */
const pages = new Map<number, Set<chrome.runtime.Port>>();
/** Tab that sent something most recently, the app's commands go there */
let lastTab: number | undefined;

/** Returns false if there's no page there to receive it */
function sendCommand(tabId: number | undefined, command: PageCommand): boolean {
  const ports = tabId === undefined ? undefined : pages.get(tabId);
  if (!ports?.size) return false;
  for (const p of ports) p.postMessage({ type: "command", command });
  return true;
}

onAppCommand((msg) => {
  if (msg.type === "command" && !sendCommand(lastTab, msg.command)) {
    sendToAppRaw({ type: "command-failed", reason: "No Stoat tab to send it to. Open or reload Stoat in Chrome." });
  }
});
let restored: Promise<void> | undefined;

function restore(): Promise<void> {
  restored ??= chrome.storage.session.get("buffers").then((r) => {
    const saved = (r.buffers ?? {}) as Record<string, LensEvent[]>;
    for (const [tab, list] of Object.entries(saved)) {
      const tabId = Number(tab);
      events.set(tabId, [...list, ...(events.get(tabId) ?? [])]);
    }
  });
  return restored;
}

let persistTimer: ReturnType<typeof setTimeout> | undefined;
function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    const out: Record<string, LensEvent[]> = {};
    for (const [tabId, list] of events) out[tabId] = list.slice(-PERSISTED_EVENTS_PER_TAB);
    chrome.storage.session.set({ buffers: out }).catch(() => {
      // over quota, memory still has everything
    });
  }, 2000);
}

function updateBadge(tabId: number): void {
  const list = events.get(tabId) ?? [];
  const errors = list.filter((e) => e.level === "error").length;
  chrome.action.setBadgeText({ tabId, text: errors ? (errors > 99 ? "99+" : String(errors)) : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#d93025" }).catch(() => {});
}

function add(tabId: number, msg: PageMessage): void {
  const event = toLensEvent(msg.ts, msg.event);
  lastTab = tabId;
  const list = events.get(tabId) ?? [];
  list.push(event);
  if (list.length > MAX_EVENTS_PER_TAB) list.splice(0, list.length - MAX_EVENTS_PER_TAB);
  events.set(tabId, list);
  for (const port of panels.get(tabId) ?? []) port.postMessage({ type: "event", event });
  sendToApp(event);
  ensureBridge(recentEvents);
  if (event.level === "error") updateBadge(tabId);
  schedulePersist();
}

/** Everything from every tab, oldest first, for when the app connects */
function recentEvents(): LensEvent[] {
  return [...events.values()].flat().sort((a, b) => a.ts - b.ts).slice(-2000);
}

function clear(tabId: number): void {
  events.delete(tabId);
  for (const port of panels.get(tabId) ?? []) port.postMessage({ type: "cleared" });
  updateBadge(tabId);
  schedulePersist();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "lens-page") {
    const tabId = port.sender?.tab?.id;
    if (tabId === undefined) return;
    if (!pages.has(tabId)) pages.set(tabId, new Set());
    pages.get(tabId)!.add(port);
    port.onDisconnect.addListener(() => pages.get(tabId)?.delete(port));
    port.onMessage.addListener(async (msg: PageMessage) => {
      await restore();
      add(tabId, msg);
    });
    return;
  }

  if (port.name === "lens-panel") {
    let tabId: number | undefined;
    port.onMessage.addListener(async (msg: { type: string; tabId?: number; command?: PageCommand }) => {
      await restore();
      if (msg.type === "init" && typeof msg.tabId === "number") {
        tabId = msg.tabId;
        if (!panels.has(tabId)) panels.set(tabId, new Set());
        panels.get(tabId)!.add(port);
        port.postMessage({ type: "backlog", events: events.get(tabId) ?? [] });
      } else if (msg.type === "clear" && tabId !== undefined) {
        clear(tabId);
      } else if (msg.type === "command" && msg.command && !sendCommand(tabId, msg.command)) {
        port.postMessage({ type: "command-failed", reason: "The page isn't hooked yet. Reload it and try again." });
      }
    });
    port.onDisconnect.addListener(() => {
      if (tabId !== undefined) panels.get(tabId)?.delete(port);
    });
  }
});

chrome.runtime.onMessage.addListener((msg: { type: string; tabId?: number }, _sender, reply) => {
  if (msg.type === "stats" && typeof msg.tabId === "number") {
    restore().then(() => {
      const list = events.get(msg.tabId!) ?? [];
      reply({
        total: list.length,
        errors: list.filter((e) => e.level === "error").length,
        warnings: list.filter((e) => e.level === "warning").length,
      });
    });
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  events.delete(tabId);
  panels.delete(tabId);
  pages.delete(tabId);
  if (lastTab === tabId) lastTab = undefined;
  schedulePersist();
});

async function origins(): Promise<string[]> {
  const { customOrigins = [] } = (await chrome.storage.sync.get("customOrigins")) as { customOrigins?: string[] };
  return [...DEFAULT_ORIGINS, ...customOrigins];
}

async function registerScripts(): Promise<void> {
  const wanted = await origins();
  // registering a site we don't have access to fails the whole call
  const matches: string[] = [];
  for (const o of wanted) {
    if (await chrome.permissions.contains({ origins: [o] })) matches.push(o);
  }
  await chrome.scripting.unregisterContentScripts().catch(() => {});
  if (!matches.length) return;
  await chrome.scripting.registerContentScripts([
    { id: "lens-hooks", js: ["hooks.js"], matches, runAt: "document_start", world: "MAIN", allFrames: false },
    { id: "lens-relay", js: ["relay.js"], matches, runAt: "document_start", allFrames: false },
  ]);
}

chrome.runtime.onInstalled.addListener(() => void registerScripts());
chrome.runtime.onStartup.addListener(() => void registerScripts());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.customOrigins) void registerScripts();
});
chrome.permissions.onAdded.addListener(() => void registerScripts());
chrome.permissions.onRemoved.addListener(() => void registerScripts());
