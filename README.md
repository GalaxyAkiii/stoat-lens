# Stoat Lens

Made because I was sick of trying to investigate bugs and make new features.

Devtools for [Stoat](https://stoat.chat). It records the API requests, WebSocket events, console output and errors from a Stoat tab and puts them on one timeline, so when something breaks you can see what led up to it.

There are two parts:

- **The browser extension** captures what Stoat is doing in a tab and adds a Stoat Lens tab to devtools
- **The desktop app** shows the same timeline in its own window, and can stream your server's logs from Railway into it so client and server line up

![Stoat Lens showing a socket drop that ends in a logout](docs/screenshot.png)

## What it does

- **One timeline** of everything the client did, with separate Network, WebSocket and Console tabs when you want just one
- **Levels that know about Stoat**: `401 InvalidSession`, socket `Error` events, rate limits, unexpected socket closes and getting sent back to the login page are flagged, heartbeats and typing indicators are tucked away under Verbose
- **Around this time**: click any event to see what else happened within 1.5s or on the same socket
- **Copy report** gives you a plain text timeline of the errors and what happened around them, ready for a GitHub issue
- **Tokens stay out of it**: session tokens, bot tokens, passwords and verification codes are blanked inside the page before anything is recorded
- **Server logs** (desktop app): live logs from your Railway services or local Docker containers, with their levels picked up from the log lines
- **Saved sessions** (desktop app): every recording is kept on your computer so you can reopen, rename and compare them later
- **Graphs**: errors and warnings over time, how long each request took, server log lines per service, and a few totals at the top. Hover for the numbers, click to jump to that event in the list, or switch any chart to a table
- **Replay**: edit any API request and send it again from the Stoat tab, the answer lands in the list next to the original
- **Simulate**: drop the socket, expire the session, rate limit the API, slow it down or go offline, on demand, so you can see how Stoat copes without waiting for it to happen

## Install

### Extension

It isn't on the Chrome Web Store, you load it yourself:

1. Download `stoat-lens-<version>.zip` from the [Releases](../../releases) page and unzip it somewhere it can stay, Chrome loads it from that folder each time
2. Open `chrome://extensions`, turn on Developer mode
3. Load unpacked and pick the unzipped folder

To update, unzip the new one over the old folder and click reload on the extension.

Or build it from source with `npm install && npm run build` and load the `dist` folder instead.

Works in Chrome, Arc, Edge and other Chromium browsers.

### Desktop app

Download it from the [Releases](../../releases) page:

| | File | First launch |
|---|---|---|
| Mac | `.dmg`, works on Apple Silicon and Intel | macOS blocks it the first time: open it once, then System Settings → Privacy & Security → Open Anyway |
| Windows | `-setup.exe` | SmartScreen warns about it: More info → Run anyway |
| Linux | `.AppImage`, or `.deb` for Debian and Ubuntu | `chmod +x` the AppImage, then run it |

None of them are signed yet, which is why they get warnings. Windows is the least tested, and Docker logs don't work there yet.

To build it yourself instead, you need [Rust](https://rustup.rs) as well as Node:

```sh
npm run app          # run it
npm run app:build    # build it for this computer
```

The built app ends up in `app/src-tauri/target/release/bundle/`.

## Use

Open Stoat, open devtools (`⌥⌘I` on Mac) and go to the **Stoat Lens** tab. Reload once so it catches everything from the start.

It watches `stoat.chat` and `localhost` out of the box. For a self-hosted instance, click the toolbar icon, then "Choose which sites to watch".

With the desktop app open, the extension sends it everything it records as well, so you don't need devtools open. The app only listens on your own machine, and only takes connections from the Stoat Lens extension.

### Railway logs

In the app, go to the Server tab and paste a Railway token:

- An **account token** (Account Settings → Tokens) can see all your projects
- A **project token** (project Settings → Tokens) only covers one environment

Pick the project, environment and services and their logs start streaming in. The token is kept in your system keychain, and the app picks up streaming again next time it opens.

### Docker logs

If you run Stoat locally with Docker, switch the Server tab to **Docker** and pick the containers. Containers from a compose file are grouped under its project name. It works with Docker Desktop, OrbStack, Colima and Rancher Desktop, or whatever `DOCKER_HOST` points at if that's a `unix://` socket.

Logs come in from the last 100 lines, then live. A container that stops or restarts is picked up again when it's back, and you can stream Railway and Docker at the same time. Docker logs aren't available on Windows yet.

### Sessions

The desktop app saves everything it records. Click **Live** at the left of the toolbar to see past sessions, open one, rename it ("logout bug") or delete it. The clear button starts a new session rather than throwing the old one away.

To share one, open it and click the export button at the right of the toolbar, which saves it as a file. Someone else can open that file from **Open file…** in the sessions menu and look through it as if they'd recorded it themselves. Tokens were already blanked before anything was recorded, so they aren't in the file.

A new session starts each time the app opens. Empty ones are tidied away and the newest 100 are kept. They live in a SQLite file in the app's data folder (`~/Library/Application Support/io.github.galaxyakiii.stoatlens/sessions.db` on Mac).

## Development

```sh
npm run watch      # rebuilds on change, reload the extension after
npm test           # unit tests
npm run test:e2e   # loads the extension in Chromium against a fake server
npm run typecheck

# desktop app
cd app/src-tauri && cargo test
node test/app/run.mjs   # drives the real app, needs tauri-driver, see ci.yml
```

Open `dist/panel.html` straight in a browser to work on the UI with sample data. Add `?theme=dark` for the dark theme.

### How it fits together

| File | What it does |
| --- | --- |
| `src/inject/hooks.ts` | Runs in the page before Stoat loads, wraps `fetch`, XHR, `WebSocket` and `console` |
| `src/content/relay.ts` | Passes events from the page to the extension |
| `src/background/sw.ts` | Keeps each tab's events, updates the badge, registers the page scripts |
| `src/shared/classify.ts` | Decides the level and title of each event |
| `src/shared/redact.ts` | Strips tokens and passwords |
| `src/panel/` | The timeline UI, used by both the devtools tab and the app |
| `src/background/bridge.ts` | Sends events on to the desktop app, and takes faults and replays back |
| `src/inject/faults.ts` | Decides what a simulated fault does to each request |
| `src/inject/replay.ts` | Puts the tab's real token back into replayed requests |
| `app/src-tauri/src/bridge.rs` | The app's side of that, a localhost socket only the extension can use |
| `app/src-tauri/src/railway.rs` | Streams Railway logs, the same way the Railway CLI does |
| `app/src-tauri/src/docker.rs` | Streams container logs from Docker's local socket |
| `app/src-tauri/src/serverlog.rs` | Turns a log line into a timeline event, picking its level |
| `app/src-tauri/src/store.rs` | Saved sessions, in SQLite |

### Simulate

The **Simulate** menu in the toolbar breaks things on purpose in the Stoat tab:

| | What happens |
|---|---|
| Drop the socket | Really closes the tab's socket, then hands Stoat the 1006 close a network blip gives. Stoat should reconnect by itself |
| Expire the session | For 30 s the API answers `401 InvalidSession` and sockets get an `InvalidSession` error. This will probably log you out |
| Rate limit the API | Every API call gets a `429` with the usual rate limit headers for 30 s |
| Slow down the API | Holds every API call back 3 s for a minute, then sends it as normal |
| Go offline | For 15 s API calls fail and the socket can't connect |

It all happens inside the page. The fake errors and failures are answered there without asking the server, slowed calls still go out, and dropping the socket closes the real one. Nothing changes your account and anything made up is marked `[simulated]` in the list. Timed ones wear off by themselves, **Stop all** ends them early and reloading the tab clears them too. From the desktop app, faults go to the Stoat tab that sent something most recently.

### Replay

Pick a request and click **Replay** in the detail pane. You can change the method, URL, headers and body, then **Send**. It goes out from the Stoat tab, so it's a real request with real effects: replaying a `DELETE` deletes things.

Tokens are `[redacted]` in what Stoat Lens records, and that's what the editor shows. The page remembers the last real token for each site it saw one on, and puts it back when the replay goes to that same site. Change the URL to somewhere else and the token is left off. The real token never leaves the tab. Replays show up in the list with **[replay]** on the end and get selected when they come back.

## Known limitations

- Only sees the web client. Watching the Stoat desktop app and bots will need a proxy, which is planned
- Binary socket frames show their size but aren't decoded. The web client always uses JSON, only bots can ask for msgpack
- Events from before the page loaded the hooks (i.e. before you installed or reloaded) aren't captured
- Simulated faults only affect `fetch`, not `XMLHttpRequest`. Stoat uses `fetch` for its API

## Roadmap

- [x] Server logs from Railway, lined up with client events in the timeline
- [x] Saving sessions locally so you can reopen and compare them
- [x] Graphs: errors over time, request times, reconnects, server log rate
- [x] Simulating disconnects, rate limits and expired sessions
- [x] Replaying requests with edits
- [x] Docker logs for local instances

## License

MIT, see [LICENSE](LICENSE).
