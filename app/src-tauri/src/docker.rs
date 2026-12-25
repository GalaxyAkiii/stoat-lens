//! Streams container logs from Docker running on this machine, through its
//! unix socket. Docker Desktop, OrbStack and Colima all speak the same API.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Manager};

/// Skips lines a reconnect sends again. Docker writes stdout and stderr
/// separately so they can arrive a little out of order, which means only
/// exact repeats count, not anything older than the last line.
#[derive(Default)]
pub struct Seen {
    last: String,
    recent: std::collections::HashSet<(String, String)>,
}

/// How far back repeats are remembered. A reconnect asks from the start of
/// the last second, so this only has to cover a bit more than that.
const SEEN_WINDOW_MS: i64 = 5000;

impl Seen {
    pub fn last_timestamp(&self) -> String {
        self.last.clone()
    }

    pub fn is_new(&mut self, timestamp: &str, line: &str) -> bool {
        if !self.recent.insert((timestamp.to_string(), line.to_string())) {
            return false;
        }
        if timestamp > self.last.as_str() {
            self.last = timestamp.to_string();
            if let Some(newest) = crate::serverlog::parse_utc_ms(&self.last) {
                self.recent.retain(|(ts, _)| crate::serverlog::parse_utc_ms(ts).is_some_and(|t| newest - t <= SEEN_WINDOW_MS));
            }
        }
        true
    }
}

#[derive(Default)]
pub struct Docker {
    tasks: Mutex<Vec<JoinHandle<()>>>,
    state: Mutex<DockerState>,
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerState {
    /// containers picked to stream, by name so a recreated one is picked up too
    containers: Vec<String>,
    /// the ones we're attached to right now
    live: Vec<String>,
    error: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    name: String,
    image: String,
    state: String,
    status: String,
    /// compose project, so the picker can group them
    project: Option<String>,
}

fn changed(app: &AppHandle) {
    let _ = app.emit("docker-changed", ());
}

fn update(app: &AppHandle, f: impl FnOnce(&mut DockerState)) {
    f(&mut app.state::<Docker>().state.lock().unwrap());
    changed(app);
}

/// Where the socket is. DOCKER_HOST wins, then the usual spots for each Mac setup.
pub fn socket_path() -> Option<PathBuf> {
    if let Ok(host) = std::env::var("DOCKER_HOST") {
        // tcp hosts aren't supported, fall through to the usual places
        if let Some(path) = host.strip_prefix("unix://") {
            return Some(PathBuf::from(path));
        }
    }
    let home = std::env::var("HOME").map(PathBuf::from).ok();
    let mut spots = vec![PathBuf::from("/var/run/docker.sock")];
    if let Some(home) = home {
        spots.push(home.join(".docker/run/docker.sock"));
        spots.push(home.join(".orbstack/run/docker.sock"));
        spots.push(home.join(".colima/default/docker.sock"));
        spots.push(home.join(".rd/docker.sock"));
    }
    spots.into_iter().find(|p| p.exists())
}

#[cfg(unix)]
const NOT_RUNNING: &str = "Docker isn't running, or its socket couldn't be found. Start Docker Desktop, OrbStack or Colima and try again.";
// Docker Desktop on Windows talks over a named pipe, which isn't handled yet
#[cfg(not(unix))]
const NOT_RUNNING: &str = "Docker logs only work on Mac and Linux for now";

// ---- a tiny HTTP/1.1 client, Docker's API is plain HTTP over the socket

/// Undoes `Transfer-Encoding: chunked`, fed whatever bytes have arrived
#[derive(Default)]
pub struct Chunked {
    pending: Vec<u8>,
    left: usize,
    step: ChunkStep,
}

#[derive(Default, PartialEq)]
enum ChunkStep {
    #[default]
    Size,
    Data,
    End,
    Done,
}

impl Chunked {
    pub fn done(&self) -> bool {
        self.step == ChunkStep::Done
    }

    pub fn feed(&mut self, input: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(input);
        let mut out = Vec::new();
        loop {
            match self.step {
                ChunkStep::Size => {
                    let Some(i) = self.pending.windows(2).position(|w| w == b"\r\n") else { break };
                    let line = String::from_utf8_lossy(&self.pending[..i]).to_string();
                    self.pending.drain(..i + 2);
                    // anything after ; is a chunk extension, never used here
                    let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16).unwrap_or(0);
                    if size == 0 {
                        self.step = ChunkStep::Done;
                        break;
                    }
                    self.left = size;
                    self.step = ChunkStep::Data;
                }
                ChunkStep::Data => {
                    if self.pending.is_empty() {
                        break;
                    }
                    let n = self.left.min(self.pending.len());
                    out.extend(self.pending.drain(..n));
                    self.left -= n;
                    if self.left == 0 {
                        self.step = ChunkStep::End;
                    }
                }
                ChunkStep::End => {
                    if self.pending.len() < 2 {
                        break;
                    }
                    self.pending.drain(..2);
                    self.step = ChunkStep::Size;
                }
                ChunkStep::Done => break,
            }
        }
        out
    }
}

/// Splits Docker's log stream into lines. Without a TTY each write comes in a
/// frame with an 8 byte header saying stdout or stderr, with one it's raw.
pub struct LogLines {
    framed: bool,
    buf: Vec<u8>,
    /// part lines per stream, a long line can come in more than one frame
    partial: [Vec<u8>; 3],
}

impl LogLines {
    pub fn new(framed: bool) -> Self {
        LogLines { framed, buf: Vec::new(), partial: Default::default() }
    }

    /// Complete lines as (stream, text), stream is 1 for stdout and 2 for stderr
    pub fn feed(&mut self, data: &[u8]) -> Vec<(u8, String)> {
        let mut out = Vec::new();
        if !self.framed {
            self.push(1, data, &mut out);
            return out;
        }
        self.buf.extend_from_slice(data);
        while self.buf.len() >= 8 {
            let size = u32::from_be_bytes([self.buf[4], self.buf[5], self.buf[6], self.buf[7]]) as usize;
            if self.buf.len() < 8 + size {
                break;
            }
            let stream = self.buf[0].min(2);
            let payload: Vec<u8> = self.buf.drain(..8 + size).skip(8).collect();
            self.push(stream, &payload, &mut out);
        }
        out
    }

    fn push(&mut self, stream: u8, data: &[u8], out: &mut Vec<(u8, String)>) {
        let part = &mut self.partial[stream as usize];
        part.extend_from_slice(data);
        while let Some(i) = part.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = part.drain(..=i).collect();
            let text = String::from_utf8_lossy(&line[..line.len() - 1]).trim_end_matches('\r').to_string();
            out.push((stream, text));
        }
    }
}

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
// no unix sockets on Windows, get() says so before this is ever used
#[cfg(not(unix))]
type Stream = tokio::io::Empty;

struct Response {
    status: u16,
    headers: HashMap<String, String>,
    stream: Stream,
    /// body bytes that came in with the headers
    early: Vec<u8>,
}

#[cfg(unix)]
async fn get(socket: &std::path::Path, path: &str) -> Result<Response, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::UnixStream::connect(socket).await.map_err(|_| NOT_RUNNING.to_string())?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        let n = stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("Docker closed the connection".into());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).to_string();
    let mut lines = head.split("\r\n");
    let status = lines.next().and_then(|l| l.split(' ').nth(1)).and_then(|s| s.parse().ok()).unwrap_or(0);
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    Ok(Response { status, headers, stream, early: buf[end + 4..].to_vec() })
}

#[cfg(not(unix))]
async fn get(_socket: &std::path::Path, _path: &str) -> Result<Response, String> {
    Err(NOT_RUNNING.into())
}

impl Response {
    /// Calls `on_data` with body bytes as they arrive, until the body ends
    async fn each_chunk(mut self, mut on_data: impl FnMut(&[u8])) -> Result<(), String> {
        use tokio::io::AsyncReadExt;
        let mut chunked = (self.headers.get("transfer-encoding").map(String::as_str) == Some("chunked")).then(Chunked::default);
        let mut take = |bytes: &[u8], chunked: &mut Option<Chunked>| match chunked {
            Some(c) => {
                let data = c.feed(bytes);
                if !data.is_empty() {
                    on_data(&data);
                }
                c.done()
            }
            None => {
                on_data(bytes);
                false
            }
        };
        let early = std::mem::take(&mut self.early);
        if take(&early, &mut chunked) {
            return Ok(());
        }
        let mut buf = [0u8; 16384];
        loop {
            let n = self.stream.read(&mut buf).await.map_err(|e| e.to_string())?;
            if n == 0 || take(&buf[..n], &mut chunked) {
                return Ok(());
            }
        }
    }

    async fn json(self) -> Result<Value, String> {
        let status = self.status;
        let mut body = Vec::new();
        self.each_chunk(|d| body.extend_from_slice(d)).await?;
        let value: Value = serde_json::from_slice(&body).map_err(|e| format!("Docker sent something unexpected: {e}"))?;
        if status >= 400 {
            return Err(value["message"].as_str().unwrap_or("Docker refused the request").to_string());
        }
        Ok(value)
    }
}

pub async fn list_containers(socket: &std::path::Path) -> Result<Vec<Container>, String> {
    let list = get(socket, "/containers/json").await?.json().await?;
    let mut out: Vec<Container> = list
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| Container {
            name: c["Names"][0].as_str().unwrap_or("").trim_start_matches('/').to_string(),
            image: c["Image"].as_str().unwrap_or("").to_string(),
            state: c["State"].as_str().unwrap_or("").to_string(),
            status: c["Status"].as_str().unwrap_or("").to_string(),
            project: c["Labels"]["com.docker.compose.project"].as_str().map(String::from),
        })
        .filter(|c| !c.name.is_empty())
        .collect();
    out.sort_by(|a, b| (&a.project, &a.name).cmp(&(&b.project, &b.name)));
    Ok(out)
}

/// Docker trims trailing zeros off the nanoseconds, pad them so timestamps sort as strings
pub fn fixed_width(ts: &str) -> String {
    let Some(body) = ts.strip_suffix('Z') else { return ts.to_string() };
    let (whole, frac) = body.split_once('.').unwrap_or((body, ""));
    format!("{whole}.{frac:0<9}Z")
}

/// Follows one container's logs until the stream ends, e.g. the container stopped
pub async fn follow(
    socket: &std::path::Path,
    name: &str,
    seen: &mut Seen,
    mut on_line: impl FnMut(&str, &str, u8),
    on_attached: impl FnOnce(),
) -> Result<(), String> {
    // a reconnect asks from the last second we saw, Seen drops the repeats
    let since = crate::serverlog::parse_utc_ms(&seen.last_timestamp())
        .map(|ms| format!("since={}", ms / 1000))
        .unwrap_or_else(|| "tail=100".into());
    let path = format!("/containers/{}/logs?stdout=1&stderr=1&timestamps=1&follow=1&{since}", urlencode(name));
    let res = get(socket, &path).await?;
    if res.status == 404 {
        return Err(format!("{name} isn't running"));
    }
    if res.status >= 400 {
        return Err(res.json().await.err().unwrap_or_else(|| "Docker refused the request".into()));
    }
    let framed = res.headers.get("content-type").is_some_and(|t| t.contains("multiplexed"));
    on_attached();
    let mut lines = LogLines::new(framed);
    res.each_chunk(|data| {
        for (stream, line) in lines.feed(data) {
            let (ts, text) = line.split_once(' ').unwrap_or((&line, ""));
            let ts = fixed_width(ts);
            if seen.is_new(&ts, text) {
                on_line(&ts, text, stream);
            }
        }
    })
    .await
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

// ---- commands

#[tauri::command]
pub fn docker_status(docker: tauri::State<Docker>) -> DockerState {
    docker.state.lock().unwrap().clone()
}

#[tauri::command]
pub async fn docker_containers() -> Result<Vec<Container>, String> {
    let socket = socket_path().ok_or(NOT_RUNNING)?;
    list_containers(&socket).await
}

fn target_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("docker-containers.json"))
}

fn remember(app: &AppHandle, names: &[String]) {
    let Some(path) = target_file(app) else { return };
    let result = if names.is_empty() {
        std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    } else {
        std::fs::create_dir_all(path.parent().unwrap()).and_then(|_| std::fs::write(&path, serde_json::to_vec(names).unwrap_or_default()))
    };
    if let Err(e) = result {
        eprintln!("couldn't save the Docker containers: {e}");
    }
}

/// Picks up the containers from last time
pub fn resume(app: &AppHandle) {
    let names: Vec<String> = target_file(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if !names.is_empty() {
        start(app, names);
    }
}

#[tauri::command]
pub fn docker_start(app: AppHandle, containers: Vec<String>) -> Result<(), String> {
    if containers.is_empty() {
        return Err("Pick at least one container".into());
    }
    remember(&app, &containers);
    start(&app, containers);
    Ok(())
}

#[tauri::command]
pub fn docker_stop(app: AppHandle) {
    stop(&app);
    remember(&app, &[]);
    update(&app, |s| *s = DockerState::default());
}

fn stop(app: &AppHandle) {
    for task in app.state::<Docker>().tasks.lock().unwrap().drain(..) {
        task.abort();
    }
}

fn start(app: &AppHandle, names: Vec<String>) {
    stop(app);
    update(app, |s| {
        *s = DockerState { containers: names.clone(), ..Default::default() };
    });
    let tasks = names
        .into_iter()
        .map(|name| {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { keep_following(app, name).await })
        })
        .collect();
    *app.state::<Docker>().tasks.lock().unwrap() = tasks;
}

async fn keep_following(app: AppHandle, name: String) {
    let mut seen = Seen::default();
    loop {
        let result = match socket_path() {
            None => Err(NOT_RUNNING.to_string()),
            Some(socket) => {
                follow(&socket, &name, &mut seen, |ts, line, stream| {
                    let event = crate::serverlog::server_event("docker", &name, ts, line, Some(if stream == 2 { "stderr" } else { "stdout" }));
                    crate::publish(&app, event);
                }, || update(&app, |s| {
                    s.live.retain(|n| n != &name);
                    s.live.push(name.clone());
                    s.error = None;
                }))
                .await
            }
        };
        update(&app, |s| {
            s.live.retain(|n| n != &name);
            // a stopped container isn't an error, it's just quiet until it's back
            if let Err(e) = &result {
                if !e.ends_with("isn't running") {
                    s.error = Some(e.clone());
                }
            }
        });
        // containers come back on restart or compose up, keep checking
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undoes_chunking_split_anywhere() {
        let raw = b"5\r\nhello\r\n7;ext=1\r\n, world\r\n0\r\n\r\n";
        // feed it a byte at a time, the worst case
        let mut c = Chunked::default();
        let out: Vec<u8> = raw.iter().flat_map(|b| c.feed(&[*b])).collect();
        assert_eq!(out, b"hello, world");
        assert!(c.done());
    }

    fn frame(stream: u8, text: &str) -> Vec<u8> {
        let mut f = vec![stream, 0, 0, 0];
        f.extend((text.len() as u32).to_be_bytes());
        f.extend(text.as_bytes());
        f
    }

    #[test]
    fn splits_framed_lines_by_stream() {
        let mut bytes = frame(1, "2026-12-22T14:06:19.2Z INFO tick\n");
        bytes.extend(frame(2, "2026-12-22T14:06:19.3Z ERROR oo"));
        bytes.extend(frame(2, "ps\n"));
        let mut lines = LogLines::new(true);
        let (a, b) = bytes.split_at(11);
        let mut out = lines.feed(a);
        out.extend(lines.feed(b));
        assert_eq!(out, [(1, "2026-12-22T14:06:19.2Z INFO tick".to_string()), (2, "2026-12-22T14:06:19.3Z ERROR oops".to_string())]);
    }

    #[test]
    fn raw_lines_for_tty_containers() {
        let mut lines = LogLines::new(false);
        assert!(lines.feed(b"one\r\ntw").len() == 1);
        assert_eq!(lines.feed(b"o\n"), [(1, "two".to_string())]);
    }

    #[test]
    fn pads_timestamps() {
        assert_eq!(fixed_width("2026-12-22T14:06:19.2969894Z"), "2026-12-22T14:06:19.296989400Z");
        assert_eq!(fixed_width("2026-12-22T14:06:19Z"), "2026-12-22T14:06:19.000000000Z");
        // .2 is later than .10, which only sorts right once padded
        assert!(fixed_width("2026-12-22T14:06:19.2Z") > fixed_width("2026-12-22T14:06:19.10Z"));
    }

    #[test]
    fn keeps_lines_that_arrive_out_of_order() {
        let mut seen = Seen::default();
        assert!(seen.is_new("2026-12-22T14:06:19.300000000Z", "INFO tick"));
        // stderr written a moment earlier but delivered after
        assert!(seen.is_new("2026-12-22T14:06:19.200000000Z", "ERROR oops"));
        assert!(!seen.is_new("2026-12-22T14:06:19.200000000Z", "ERROR oops"));
        assert_eq!(seen.last_timestamp(), "2026-12-22T14:06:19.300000000Z");
        // old ones get forgotten so this doesn't grow forever
        assert!(seen.is_new("2026-12-22T14:06:30.000000000Z", "later"));
        assert_eq!(seen.recent.len(), 1);
    }

    #[test]
    fn encodes_names() {
        assert_eq!(urlencode("stoat-api_1.x"), "stoat-api_1.x");
        assert_eq!(urlencode("a/b c"), "a%2Fb%20c");
    }

    /// Needs a real Docker. STOAT_LENS_DOCKER_TEST=name of a container that logs every second
    #[tokio::test]
    #[ignore]
    async fn follows_a_real_container() {
        let name = std::env::var("STOAT_LENS_DOCKER_TEST").unwrap();
        let socket = socket_path().expect("docker socket");
        let list = list_containers(&socket).await.unwrap();
        assert!(list.iter().any(|c| c.name == name), "{list:?}");

        let mut seen = Seen::default();
        let mut got = Vec::new();
        let _ = tokio::time::timeout(Duration::from_millis(2500), follow(&socket, &name, &mut seen, |ts, line, stream| got.push((ts.to_string(), line.to_string(), stream)), || {})).await;
        assert!(got.iter().any(|(_, l, s)| l.starts_with("INFO") && *s == 1), "{got:?}");
        assert!(got.iter().any(|(_, l, s)| l.starts_with("ERROR") && *s == 2), "{got:?}");
        let first = got.len();

        // reconnecting carries on without repeating what we had
        let mut again = Vec::new();
        let _ = tokio::time::timeout(Duration::from_millis(1500), follow(&socket, &name, &mut seen, |ts, line, _| again.push((ts.to_string(), line.to_string())), || {})).await;
        assert!(!again.is_empty());
        for line in &again {
            assert!(got.iter().all(|(ts, l, _)| (ts, l) != (&line.0, &line.1)), "repeated {line:?}");
        }
        assert!(first > 0);
    }
}
