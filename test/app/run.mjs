// drives the real desktop app through WebDriver: connects a fake Railway,
// streams logs, then has the browser extension send events into it
//
// needs tauri-driver and WebKitWebDriver, see .github/workflows/ci.yml
import { execSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TOKEN, startFakeRailway } from "./fake-railway.mjs";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const binary = process.env.APP_BINARY ?? resolve(root, "app/src-tauri/target/debug/stoat-lens");
const shots = process.env.SHOTS_DIR;

const railway = await startFakeRailway();

// a real container for the Docker logs, skipped where there's no Docker
const DOCKER_NAME = "lens-e2e";
const docker = (args) => execSync(`docker ${args}`, { stdio: "pipe" }).toString().trim();
let hasDocker = false;
try {
  docker(`rm -f ${DOCKER_NAME}`);
  docker(
    `run -d --name ${DOCKER_NAME} --network none busybox sh -c 'echo "INFO started"; i=0; while true; do i=$((i+1)); echo "INFO docker tick $i"; echo "ERROR docker oops $i" >&2; sleep 1; done'`,
  );
  hasDocker = true;
} catch (e) {
  console.log(`(no Docker here, skipping its checks: ${String(e.message).split("\n")[0]})`);
}
// a data folder of its own, so saved sessions from other runs don't get in the way
const dataHome = mkdtempSync(resolve(tmpdir(), "lens-data-"));
const driver = spawn("tauri-driver", [], {
  stdio: "inherit",
  env: {
    ...process.env,
    STOAT_LENS_RAILWAY_API: railway.url,
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: dataHome,
    // stands in for the native save and open dialogs
    STOAT_LENS_TEST_DIALOG_PATH: resolve(dataHome, "logout-bug.json"),
  },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(1500);

const base = "http://127.0.0.1:4444";
async function wd(method, path, body) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (json.value?.error) throw new Error(`${path}: ${json.value.message}`);
  return json.value;
}

let failed = 0;
const check = (ok, name) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
};

const launch = async () => (await wd("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application: binary } } } })).sessionId;
let sid = await launch();
const run = (script, ...args) => wd("POST", `/session/${sid}/execute/sync`, { script, args });
const el = async (css) => Object.values(await wd("POST", `/session/${sid}/element`, { using: "css selector", value: css }))[0];
const click = async (css) => wd("POST", `/session/${sid}/element/${await el(css)}/click`, {});
const type = async (css, text) => wd("POST", `/session/${sid}/element/${await el(css)}/value`, { text });
const waitFor = async (script, what, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await run(script)) return true;
  check(false, `timed out waiting for ${what}`);
  return false;
};
const shot = async (name) => {
  if (!shots) return;
  writeFileSync(`${shots}/${name}.png`, Buffer.from(await wd("GET", `/session/${sid}/screenshot`), "base64"));
};

let browser;
try {
  await waitFor("return !!document.querySelector('.tabs')", "the window");
  await click('[data-tab="server"]');
  // a token from an earlier run is still in the keyring, start clean
  await waitFor("return !!document.querySelector('[data-form=token], [data-act=forget]')", "the server tab");
  if (await run("return !!document.querySelector('[data-act=forget]')")) await click("[data-act=forget]");
  await waitFor("return !!document.querySelector('[data-form=token]')", "the token form");

  // a wrong token should be refused and not saved
  await type('input[name="token"]', "nope");
  await click("[data-form=token] button.primary");
  await waitFor("return document.querySelector('.setup .bad')?.textContent.includes('Not Authorized')", "the bad token error");
  check(true, "bad token refused");
  await shot("1-connect");

  await run("document.querySelector('input[name=token]').value = ''");
  await type('input[name="token"]', TOKEN);
  await click("[data-form=token] button.primary");
  await waitFor("return !!document.querySelector('[data-form=stream]')", "the project picker");
  check(await run("return document.querySelector('select[name=project]').selectedOptions[0].textContent") === "stoat-selfhost", "lists projects");
  check(await run("return document.querySelectorAll('input[name=service]:checked').length") === 2, "picks every service by default");
  await shot("2-picker");

  await click("[data-form=stream] button.primary");
  await waitFor("return document.querySelector('#server-bar')?.textContent.includes('Live')", "the stream to go live");
  await waitFor("return document.querySelector('#list').textContent.includes('session not found')", "server logs");
  const serverText = await run("return document.querySelector('#list').textContent");
  check(serverText.includes("INFO revolt_delta: listening"), "colours stripped from log lines");
  check(!serverText.includes("wasn't picked"), "services that weren't picked are left out");
  check(await run("return [...document.querySelectorAll('#list .row.error')].some(r => r.textContent.includes('session not found'))"), "ERROR lines are errors");
  check(await run("return document.querySelector('footer').textContent.includes('Railway: production (live)')"), "footer shows the stream");

  if (hasDocker) {
    await click("[data-add-source=docker]");
    await waitFor(`return !!document.querySelector('form[data-form=docker] input[value=${DOCKER_NAME}]')`, "the Docker picker");
    // just ours, there may be other containers on this machine
    await run(`document.querySelectorAll('form[data-form=docker] input[name=container]').forEach(i => i.checked = i.value === '${DOCKER_NAME}')`);
    await shot("2b-docker-picker");
    await click("form[data-form=docker] button.primary");
    await waitFor("return document.querySelector('#list').textContent.includes('docker tick')", "Docker logs");
    check(await run("return [...document.querySelectorAll('#list .row.error')].some(r => r.textContent.includes('docker oops'))"), "Docker ERROR lines are errors");
    check(await run("return [...document.querySelectorAll('#list .row')].some(r => !r.classList.contains('error') && r.textContent.includes('docker tick'))"), "stdout lines are info");
    check((await run("return document.querySelectorAll('#server-bar .server-bar').length")) === 2, "a bar for Railway and one for Docker");
    check(await run("return document.querySelector('footer').textContent.includes('Docker: 1 of 1 live')"), "footer shows Docker");
    const starts = () => run("return [...document.querySelectorAll('#list .row')].filter(r => r.textContent.includes('INFO started')).length");
    const before = await starts();
    docker(`restart -t 0 ${DOCKER_NAME}`);
    await waitFor(`return [...document.querySelectorAll('#list .row')].filter(r => r.textContent.includes('INFO started')).length > ${before}`, "logs after a restart", 20_000);
    check(true, "picks the container up again after a restart");
    // tick numbers start again after a restart, so compare time and text together
    const rows = await run("return [...document.querySelectorAll('#list .row')].filter(r => r.textContent.includes('docker')).map(r => r.querySelector('.time').textContent + ' ' + r.querySelector('.title').textContent)");
    check(rows.length > 4 && new Set(rows).size === rows.length, `no line shows up twice (${rows.length} lines)`);
    await shot("2c-docker-logs");
  }

  // now the browser half: the extension should find the app and send its events
  const { chromium } = require("playwright");
  const page = createServer((req, res) => {
    if (req.url === "/api/users/@me") {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"type":"InvalidSession"}');
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<script>fetch("/api/users/@me", { headers: { "X-Session-Token": "SECRET" } }).then(() => console.error("logged out"))</script>`);
  });
  await new Promise((r) => page.listen(0, "127.0.0.1", r));
  browser = await chromium.launchPersistentContext(mkdtempSync(resolve(tmpdir(), "lens-")), {
    channel: "chromium",
    args: [`--disable-extensions-except=${root}/dist`, `--load-extension=${root}/dist`],
  });
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"));
  check(worker.url().startsWith("chrome-extension://kplgcndeiiijceigdpabjplknjlkblhn/"), "extension has the fixed id the app expects");
  await worker.evaluate(async () => {
    for (let i = 0; i < 50 && !(await chrome.scripting.getRegisteredContentScripts()).length; i++) await new Promise((r) => setTimeout(r, 100));
  });
  const tab = await browser.newPage();
  await tab.goto(`http://127.0.0.1:${page.address().port}/app`);

  await click('[data-tab="timeline"]');
  await waitFor("return document.querySelector('#list').textContent.includes('401 InvalidSession')", "client events from the extension");
  check(await run("return document.querySelector('footer').textContent.includes('Extension connected')"), "footer shows the extension");
  const timeline = await run("return [...document.querySelectorAll('#list .row')].map(r => r.querySelector('.side').textContent)");
  check(timeline.includes("client") && timeline.includes("server"), "timeline has client and server events together");
  check(!(await run("return document.body.textContent")).includes("SECRET"), "token still redacted on the way to the app");

  // pick the client 401 and the server error should be listed as happening around it
  await run("[...document.querySelectorAll('#list .row')].find(r => r.textContent.includes('401 InvalidSession')).click()");
  await shot("3-timeline");

  // replay the selected 401 from the editor
  await click("#detail [data-act=replay]");
  await waitFor("return !!document.querySelector('#detail form.replay')", "the replay editor");
  check((await run("return document.querySelector('#detail textarea[name=headers]').value")).includes("x-session-token: [redacted]"), "editor shows the redacted token, not the real one");
  await shot("3-replay-editor");
  await click("#detail form.replay button[type=submit]");
  await waitFor("return document.querySelector('#list .row.selected')?.textContent.includes('[replay]')", "the replay to come back");
  check(true, "replay comes back and gets selected");

  // faults go from the app through the extension to the tab
  await click("#simulate");
  await waitFor("return !document.querySelector('#simulate-menu').hidden", "the simulate menu");
  await shot("3a-simulate-menu");
  await click("#simulate-menu [data-kind=rate-limit]");
  await waitFor("return document.querySelector('#list').textContent.includes('Simulating: API rate limited')", "the fault to start");
  check((await tab.evaluate(() => fetch("/api/channels").then((r) => r.status))) === 429, "app can rate limit the page");
  check((await run("return document.querySelector('#simulate').textContent")).includes("Simulating"), "toolbar shows a fault is running");
  await click("#simulate");
  await click("#simulate-menu [data-act=stop]");
  await waitFor("return document.querySelector('#list').textContent.includes('Stopped all simulations')", "the fault to stop");
  check((await tab.evaluate(() => fetch("/api/channels").then((r) => r.status))) === 200, "and stop it again");
  page.close();

  // graphs draw from the same events, client and server
  await click("[data-tab=graphs]");
  await waitFor("return !!document.querySelector('#graphs .tiles')", "the graphs");
  const tile = (name) => run(`return [...document.querySelectorAll('.tile')].find(t => t.textContent.startsWith('${name}')).querySelector('.tile-value').textContent`);
  check(Number(await tile("Requests")) >= 1 && Number(await tile("Failed requests")) >= 1, "graphs count the failed request");
  check(Number(await tile("Server errors")) >= 1, "graphs count the server error");
  check((await run("return document.querySelectorAll('[data-chart=problems] path.m-error').length")) > 0, "errors chart has bars");
  check((await run("return document.querySelectorAll('[data-chart=server] path.m-line').length")) >= 1, "server chart has a line per service");
  await shot("3b-graphs");
  await click("[data-table=problems]");
  check((await run("return document.querySelectorAll('[data-chart=problems] table tbody tr').length")) > 0, "errors chart has a table view");
  await click("[data-tab=timeline]");

  // sessions: everything so far is the first session
  const js = (code) => run(code);
  const rowCount = () => js("return document.querySelectorAll('#list .row').length");
  await click("#sessions");
  await waitFor("return document.querySelectorAll('#sessions-menu .session').length === 1", "the sessions menu");
  check(await js("return document.querySelector('#sessions-menu .session.current').textContent.includes('Recording')"), "current session is marked as recording");
  await click("#sessions");

  // clear starts a new session and keeps the old one
  await click("#clear");
  await waitFor("return !document.querySelector('#list').textContent.includes('401 InvalidSession')", "the list to clear");
  await click("#sessions");
  await waitFor("return document.querySelectorAll('#sessions-menu .session').length === 2", "two sessions");
  const old = await js("return document.querySelectorAll('#sessions-menu .session')[1].textContent");
  check(/\d+ errors/.test(old), `old session keeps its counts (${old.replace(/\s+/g, " ").trim()})`);

  // the action buttons only show on hover, so click them from script
  await js("document.querySelectorAll('#sessions-menu .session')[1].querySelector('[data-act=rename]').click()");
  await waitFor("return !!document.querySelector('#sessions-menu input.rename')", "the rename box");
  await js(`const i = document.querySelector('#sessions-menu input.rename'); i.value = 'logout bug';
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor("return document.querySelector('#sessions-menu').textContent.includes('logout bug')", "the new name");
  check(true, "renamed a session");

  // open the old one
  await js("document.querySelectorAll('#sessions-menu .session')[1].click()");
  await waitFor("return document.querySelector('#list').textContent.includes('401 InvalidSession')", "the saved session's events");
  check(await js("return !document.querySelector('#viewing').hidden"), "banner shows a saved session is open");
  check((await js("return document.querySelector('#sessions').textContent")).includes("logout bug"), "picker shows the saved session's name");
  const before = await rowCount();
  await sleep(2000);
  check((await rowCount()) === before, "live server logs don't get mixed into a saved session");
  await shot("4-saved-session");

  // back to live, the new session's own events only
  await click("#viewing [data-act=live]");
  await waitFor("return document.querySelector('#viewing').hidden", "back to live");
  check(!(await js("return document.querySelector('#list').textContent")).includes("401 InvalidSession"), "live view is the new session");

  // still there after a restart
  await wd("DELETE", `/session/${sid}`);
  await sleep(1000);
  sid = await launch();
  await waitFor("return !!document.querySelector('#sessions:not([hidden])')", "the app to come back");
  await waitFor("return document.querySelector('footer').textContent.includes('Railway: production (live)')", "Railway to pick up again");
  check(true, "Railway streaming resumes after a restart");
  await click("#sessions");
  await waitFor("return document.querySelector('#sessions-menu').textContent.includes('logout bug')", "the saved session after a restart");
  check(true, "sessions survive a restart");
  await shot("5-sessions-menu");

  // delete takes two clicks
  const del = "[...document.querySelectorAll('#sessions-menu .session')].find(s => s.textContent.includes('logout bug')).querySelector('[data-act=delete]')";
  await js(`${del}.click()`);
  await waitFor(`return ${del}.textContent.includes('for good')`, "delete to ask again");
  await js(`${del}.click()`);
  await waitFor("return !document.querySelector('#sessions-menu').textContent.includes('logout bug')", "the session to go");
  check(true, "deleted a session");
  await click("#sessions");

  // export, then open it again as if someone had sent it over
  const file = resolve(dataHome, "logout-bug.json");
  await waitFor("return document.querySelectorAll('#list .row').length > 0", "something to export");
  await click("#export");
  for (let i = 0; i < 25 && !existsSync(file); i++) await sleep(200);
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { events: [] };
  check(saved.tool === "stoat-lens" && saved.events.length > 0, `export saves a file (${saved.events.length} events)`);
  check(!readFileSync(file, "utf8").includes("SECRET"), "no token in the export");
  await waitFor("return document.querySelector('#toast').textContent.startsWith('Saved to')", "the saved message");
  await click("#sessions");
  await click("#sessions-menu [data-act=open]");
  await waitFor("return !document.querySelector('#viewing').hidden", "the opened recording");
  check((await run("return document.querySelector('#sessions').textContent")).includes("logout-bug"), "opened file is named after it");
  check((await run("return document.querySelectorAll('#list .row').length")) > 0, "opened file shows its events");
  await shot("6-opened-file");
  await click("#viewing [data-act=live]");
} finally {
  await browser?.close();
  await wd("DELETE", `/session/${sid}`).catch(() => {});
  driver.kill();
  railway.close();
  if (hasDocker) docker(`rm -f ${DOCKER_NAME}`);
}

// the app's log connection to the fake Railway would keep node running otherwise
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall good");
process.exit(0);
