// loads the built extension into Chromium, runs page.html against a
// fake Stoat server and checks what got recorded
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { WebSocketServer } from "ws";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../../dist");

const server = createServer((req, res) => {
  const json = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/api/") return json(200, { revolt: "test" });
  if (req.url === "/api/users/@me") return json(401, { type: "InvalidSession" });
  if (req.url === "/api/missing") return json(404, { type: "NotFound" });
  // for replays: says whether the real token arrived, without echoing it
  if (req.url === "/api/check") {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "*");
    res.setHeader("access-control-allow-methods", "*");
    if (req.method === "OPTIONS") return res.end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => json(200, { tokenOk: req.headers["x-session-token"] === "REAL-TOKEN", method: req.method, body }));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(readFileSync(resolve(here, req.url === "/sim" ? "sim.html" : "page.html")));
});
const wss = new WebSocketServer({ server });
wss.on("connection", (ws, req) => {
  // the fault test's socket just stays open
  if (req.url === "/quiet") return;
  ws.on("message", () => {
    ws.send(JSON.stringify({ type: "Error", data: { type: "InvalidSession" } }));
    ws.close(1000);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

const context = await chromium.launchPersistentContext(mkdtempSync(resolve(tmpdir(), "lens-")), {
  channel: "chromium",
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});

let failed = 0;
const check = (ok, name) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
};

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  // wait for the content scripts to be registered
  await worker.evaluate(async () => {
    for (let i = 0; i < 50; i++) {
      if ((await chrome.scripting.getRegisteredContentScripts()).length) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/app`);
  await page.waitForFunction(() => document.title === "done", null, { timeout: 10_000 });
  // the worker saves to session storage every 2s
  await page.waitForTimeout(2600);

  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: "http://127.0.0.1/*" }))[0]?.id);
  const events = await worker.evaluate(async (id) => (await chrome.storage.session.get("buffers")).buffers?.[id] ?? [], tabId);
  const titles = events.map((e) => `${e.level} ${e.title}`);
  console.log(titles.map((t) => "     " + t).join("\n"));

  const has = (level, text) => titles.some((t) => t.startsWith(level) && t.includes(text));
  check(has("info", "Page loaded: /app"), "page load");
  check(has("info", "GET /api/ → 200"), "fetch ok");
  check(has("error", "GET /api/users/@me → 401 InvalidSession"), "fetch 401 with Stoat error type");
  check(has("warning", "GET /api/missing → 404 NotFound"), "xhr 404");
  check(has("info", "Connected to 127.0.0.1"), "socket open");
  check(has("info", "↑ Authenticate"), "socket send");
  check(has("error", "↓ Error: InvalidSession"), "socket error event");
  check(has("info", "Connection closed (1000"), "socket close");
  check(has("error", "Session is no longer valid logged out"), "console.error with Error");
  check(has("warning", "Sent to login page: /login/auth"), "sent to login");
  check(has("error", "not handled"), "unhandled rejection");
  check(!JSON.stringify(events).includes("SECRET-SESSION"), "token never stored");

  const badge = await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  check(Number(badge) >= 4, `badge shows error count (${badge})`);

  // faults, sent the same way the devtools panel sends them
  const sim = await context.newPage();
  await sim.goto(`http://127.0.0.1:${port}/sim`);
  await sim.waitForFunction(() => window.opens === 1);
  const simTab = await worker.evaluate(async () => (await chrome.tabs.query({ url: "http://127.0.0.1/sim" }))[0]?.id);
  const extPage = await context.newPage();
  await extPage.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
  await extPage.evaluate((id) => {
    window.port = chrome.runtime.connect({ name: "lens-panel" });
    window.port.postMessage({ type: "init", tabId: id });
  }, simTab);
  const send = (command) => extPage.evaluate((c) => window.port.postMessage({ type: "command", command: c }), command);

  await send({ action: "start", fault: { kind: "drop-socket" } });
  await sim.waitForFunction(() => window.closes.length === 1);
  const drop = await sim.evaluate(() => window.closes[0]);
  check(drop.code === 1006 && !drop.wasClean, `dropped socket looks like a network drop (${drop.code})`);
  await sim.waitForFunction(() => window.opens === 2);
  check(true, "page reconnects after the drop");

  await send({ action: "start", fault: { kind: "rate-limit", seconds: 30 } });
  await sim.waitForTimeout(200);
  check((await sim.evaluate(() => window.api())) === 429, "API is rate limited");
  await send({ action: "stop" });
  await sim.waitForTimeout(200);
  check((await sim.evaluate(() => window.api())) === 200, "stop all puts it back");

  await send({ action: "start", fault: { kind: "expire-session", seconds: 30 } });
  await sim.waitForFunction(() => window.closes.length === 2);
  check((await sim.evaluate(() => window.messages.join())).includes("InvalidSession"), "socket gets InvalidSession");
  check((await sim.evaluate(() => window.closes[1].code)) === 1000, "then a clean close");
  check((await sim.evaluate(() => window.api())) === 401, "API answers 401");
  await send({ action: "stop" });

  await send({ action: "start", fault: { kind: "offline", seconds: 2 } });
  await sim.waitForTimeout(200);
  check(String(await sim.evaluate(() => window.api())).startsWith("failed"), "offline fetch fails");
  // reconnect attempts during it never open
  const opensBefore = await sim.evaluate(() => window.opens);
  await sim.waitForTimeout(1200);
  check((await sim.evaluate(() => window.opens)) === opensBefore, "socket can't connect while offline");
  await sim.waitForFunction((n) => window.opens > n, opensBefore, { timeout: 5000 });
  check(true, "connects again once it wears off");

  // replay, sent the way the panel does it
  await sim.evaluate(() => fetch("/api/check", { headers: { "X-Session-Token": "REAL-TOKEN" } }));
  const replay = (id, url) =>
    extPage.evaluate(
      (c) => window.port.postMessage({ type: "command", command: c }),
      { action: "replay", request: { id, method: "POST", url, headers: { "x-session-token": "[redacted]", "content-type": "application/json" }, body: '{"edited":true}' } },
    );
  await replay("same", `http://127.0.0.1:${port}/api/check`);
  // same server under another name counts as another site
  await replay("other", `http://localhost:${port}/api/check`);

  await sim.waitForTimeout(2600);
  const simEvents = await worker.evaluate(async (id) => (await chrome.storage.session.get("buffers")).buffers?.[id] ?? [], simTab);
  const simTitles = simEvents.map((e) => e.title);
  check(simTitles.some((t) => t === "Simulating: socket dropped"), "start is recorded");
  check(simTitles.some((t) => t.includes("429") && t.endsWith("[simulated]")), "made up responses are marked");
  check(simTitles.some((t) => t.startsWith("Finished simulating: offline")), "end is recorded when it wears off");
  const replayed = (id) => simEvents.find((e) => e.raw.replay === id);
  const same = replayed("same");
  check(same?.title.endsWith("[replay]"), "replay is recorded and labelled");
  check(same?.raw.responseBody?.tokenOk === true, "replay gets the tab's real token back");
  check(same?.raw.responseBody?.method === "POST" && same?.raw.responseBody?.body === '{"edited":true}', "replay sends the edited method and body");
  check(replayed("other")?.raw.responseBody?.tokenOk === false, "token isn't sent to another site");
  check(!JSON.stringify(simEvents).includes("REAL-TOKEN"), "real token still never stored");
} finally {
  await context.close();
  server.close();
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall good");
process.exit(0);
