//! Live logs from Railway, streamed the same way the Railway CLI does it

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Manager};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

use crate::secrets::{self, RailwayToken, TokenKind};

const DEFAULT_API: &str = "https://backboard.railway.com/graphql/v2";

/// Can be pointed somewhere else for testing
fn api_url() -> String {
    std::env::var("STOAT_LENS_RAILWAY_API").unwrap_or_else(|_| DEFAULT_API.to_string())
}

fn ws_url(api: &str) -> String {
    api.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1)
}

const LOGS_SUBSCRIPTION: &str = "subscription EnvironmentLogs($environmentId: String!, $beforeLimit: Int) {
  environmentLogs(environmentId: $environmentId, beforeLimit: $beforeLimit) {
    timestamp
    message
    severity
    tags { serviceId deploymentId }
  }
}";

#[derive(Default)]
pub struct Railway {
    task: Mutex<Option<JoinHandle<()>>>,
    state: Mutex<StreamState>,
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamState {
    /// what we're streaming, if anything
    target: Option<Target>,
    connected: bool,
    error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    project_name: String,
    environment_id: String,
    environment_name: String,
    services: Vec<Named>,
}

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Named {
    id: String,
    name: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    id: String,
    name: String,
    environments: Vec<Named>,
    services: Vec<Named>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    has_token: bool,
    token_kind: Option<TokenKind>,
    #[serde(flatten)]
    stream: StreamState,
}

fn changed(app: &AppHandle) {
    let _ = app.emit("railway-changed", ());
}

fn update(app: &AppHandle, f: impl FnOnce(&mut StreamState)) {
    f(&mut app.state::<Railway>().state.lock().unwrap());
    changed(app);
}

fn auth_header(token: &RailwayToken) -> (&'static str, String) {
    match token.kind {
        TokenKind::Account => ("authorization", format!("Bearer {}", token.token)),
        TokenKind::Project => ("project-access-token", token.token.clone()),
    }
}

async fn query(token: &RailwayToken, query: &str) -> Result<Value, String> {
    let (name, value) = auth_header(token);
    let res = reqwest::Client::new()
        .post(api_url())
        .header(name, value)
        .json(&json!({ "query": query }))
        .send()
        .await
        .map_err(|e| format!("couldn't reach Railway: {e}"))?;
    let status = res.status();
    let body: Value = res.json().await.map_err(|e| format!("Railway sent something unexpected ({status}): {e}"))?;
    if let Some(msg) = body.pointer("/errors/0/message").and_then(Value::as_str) {
        return Err(msg.to_string());
    }
    if !status.is_success() {
        return Err(format!("Railway returned {status}"));
    }
    Ok(body["data"].clone())
}

/// Turns `{ edges: [{ node: { id, name } }] }` into a plain list
fn nodes(connection: &Value) -> Vec<Named> {
    connection["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            Some(Named {
                id: e["node"]["id"].as_str()?.to_string(),
                name: e["node"]["name"].as_str()?.to_string(),
            })
        })
        .collect()
}

fn project_from(node: &Value) -> Option<Project> {
    Some(Project {
        id: node["id"].as_str()?.to_string(),
        name: node["name"].as_str()?.to_string(),
        environments: nodes(&node["environments"]),
        services: nodes(&node["services"]),
    })
}

fn edges_to_projects(connection: &Value) -> Vec<Project> {
    connection["edges"].as_array().into_iter().flatten().filter_map(|e| project_from(&e["node"])).collect()
}

const PROJECT_FIELDS: &str = "id name environments { edges { node { id name } } } services { edges { node { id name } } }";

async fn list_projects(token: &RailwayToken) -> Result<Vec<Project>, String> {
    match token.kind {
        TokenKind::Account => {
            let mine = format!("query {{ me {{ workspaces {{ projects(first: 100) {{ edges {{ node {{ {PROJECT_FIELDS} }} }} }} }} }} }}");
            let mut out = Vec::new();
            match query(token, &mine).await {
                Ok(data) => {
                    for ws in data["me"]["workspaces"].as_array().into_iter().flatten() {
                        out.extend(edges_to_projects(&ws["projects"]));
                    }
                }
                // workspace tokens aren't allowed `me` but can list their workspace's projects
                Err(_) => {
                    let data = query(token, &format!("query {{ projects(first: 100) {{ edges {{ node {{ {PROJECT_FIELDS} }} }} }} }}")).await?;
                    out.extend(edges_to_projects(&data["projects"]));
                }
            }
            Ok(out)
        }
        TokenKind::Project => {
            // a project token only covers one environment of one project
            let data = query(token, &format!("query {{ projectToken {{ environmentId project {{ {PROJECT_FIELDS} }} }} }}")).await?;
            let env = data["projectToken"]["environmentId"].as_str().unwrap_or_default().to_string();
            let mut project = project_from(&data["projectToken"]["project"]).ok_or("Railway didn't return the token's project")?;
            project.environments.retain(|e| e.id == env);
            Ok(vec![project])
        }
    }
}

#[tauri::command]
pub fn railway_status(railway: tauri::State<Railway>) -> Status {
    let token = secrets::load();
    Status {
        has_token: token.is_some(),
        token_kind: token.map(|t| t.kind),
        stream: railway.state.lock().unwrap().clone(),
    }
}

#[tauri::command]
pub async fn railway_set_token(app: AppHandle, token: String, kind: TokenKind) -> Result<(), String> {
    let token = RailwayToken { token: token.trim().to_string(), kind };
    // check it works before keeping it
    list_projects(&token).await.map_err(|e| format!("Railway didn't accept that token: {e}"))?;
    secrets::save(&token)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
pub fn railway_forget_token(app: AppHandle) -> Result<(), String> {
    stop(&app);
    remember(&app, None);
    update(&app, |s| *s = StreamState::default());
    secrets::forget()?;
    changed(&app);
    Ok(())
}

#[tauri::command]
pub async fn railway_projects() -> Result<Vec<Project>, String> {
    let token = secrets::load().ok_or("no Railway token saved")?;
    list_projects(&token).await
}

/// Where the last picked target is kept, so streaming picks up again on launch
fn target_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("railway-target.json"))
}

fn remember(app: &AppHandle, target: Option<&Target>) {
    let Some(path) = target_file(app) else { return };
    let result = match target {
        Some(t) => std::fs::create_dir_all(path.parent().unwrap())
            .and_then(|_| std::fs::write(&path, serde_json::to_vec(t).unwrap_or_default())),
        None => std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }),
    };
    if let Err(e) = result {
        eprintln!("couldn't save the Railway target: {e}");
    }
}

/// Carries on streaming whatever was picked last time
pub fn resume(app: &AppHandle) {
    let Some(target) = target_file(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<Target>(&b).ok())
    else {
        return;
    };
    if let Err(e) = start(app, target) {
        eprintln!("couldn't resume Railway logs: {e}");
    }
}

#[tauri::command]
pub fn railway_start(app: AppHandle, target: Target) -> Result<(), String> {
    start(&app, target.clone())?;
    remember(&app, Some(&target));
    Ok(())
}

fn start(app: &AppHandle, target: Target) -> Result<(), String> {
    let token = secrets::load().ok_or("no Railway token saved")?;
    stop(app);
    update(app, |s| {
        s.target = Some(target.clone());
        s.error = None;
    });
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move { keep_streaming(handle, token, target).await });
    *app.state::<Railway>().task.lock().unwrap() = Some(task);
    Ok(())
}

#[tauri::command]
pub fn railway_stop(app: AppHandle) {
    stop(&app);
    remember(&app, None);
    update(&app, |s| *s = StreamState::default());
}

fn stop(app: &AppHandle) {
    if let Some(task) = app.state::<Railway>().task.lock().unwrap().take() {
        task.abort();
    }
}

async fn keep_streaming(app: AppHandle, token: RailwayToken, target: Target) {
    let names: HashMap<String, String> = target.services.iter().map(|s| (s.id.clone(), s.name.clone())).collect();
    let mut seen = Seen::default();
    let mut delay = Duration::from_secs(1);
    loop {
        let result = stream_logs(&ws_url(&api_url()), &token, &target.environment_id, &mut seen, |log| {
            let Some(service_id) = log.pointer("/tags/serviceId").and_then(Value::as_str) else { return };
            // the stream covers the whole environment, keep the picked services
            let Some(service) = names.get(service_id) else { return };
            let event = crate::serverlog::railway_event(
                service,
                log["timestamp"].as_str().unwrap_or_default(),
                log["message"].as_str().unwrap_or_default(),
                log["severity"].as_str(),
            );
            crate::publish(&app, event);
        }, |connected| update(&app, |s| { s.connected = connected; if connected { s.error = None } }))
        .await;

        match result {
            Err(StreamError::Fatal(msg)) => {
                update(&app, |s| { s.connected = false; s.error = Some(msg) });
                return;
            }
            Err(StreamError::Retry(msg)) => update(&app, |s| { s.connected = false; s.error = Some(msg) }),
            Ok(()) => update(&app, |s| s.connected = false),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

#[derive(Debug, PartialEq)]
pub enum StreamError {
    /// worth trying again, e.g. the connection dropped
    Retry(String),
    /// Railway said no, retrying won't help
    Fatal(String),
}

/// Skips lines we've already passed on, since a reconnect replays recent logs
#[derive(Default)]
pub struct Seen {
    last: String,
    at_last: HashSet<String>,
}

impl Seen {
    fn is_new(&mut self, timestamp: &str, message: &str) -> bool {
        // Railway timestamps are all the same ISO format, so they sort as strings
        if timestamp < self.last.as_str() {
            return false;
        }
        if timestamp > self.last.as_str() {
            self.last = timestamp.to_string();
            self.at_last.clear();
        }
        self.at_last.insert(message.to_string())
    }
}

/// One connection's worth of streaming. Returns when the connection ends.
pub async fn stream_logs(
    url: &str,
    token: &RailwayToken,
    environment_id: &str,
    seen: &mut Seen,
    mut on_log: impl FnMut(&Value),
    mut on_connected: impl FnMut(bool),
) -> Result<(), StreamError> {
    let mut request = url.into_client_request().map_err(|e| StreamError::Fatal(e.to_string()))?;
    let (name, value) = auth_header(token);
    let headers = request.headers_mut();
    headers.insert(name, HeaderValue::from_str(&value).map_err(|_| StreamError::Fatal("token has characters Railway wouldn't accept".into()))?);
    headers.insert("sec-websocket-protocol", HeaderValue::from_static("graphql-transport-ws"));

    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.map_err(|e| match &e {
        tokio_tungstenite::tungstenite::Error::Http(res) if res.status() == 401 || res.status() == 403 => {
            StreamError::Fatal("Railway refused the token".into())
        }
        _ => StreamError::Retry(format!("couldn't connect to Railway: {e}")),
    })?;

    let send = |v: Value| Message::Text(v.to_string().into());
    ws.send(send(json!({ "type": "connection_init", "payload": {} })))
        .await
        .map_err(|e| StreamError::Retry(e.to_string()))?;

    while let Some(msg) = ws.next().await {
        let msg = msg.map_err(|e| StreamError::Retry(format!("connection to Railway dropped: {e}")))?;
        let Message::Text(text) = msg else { continue };
        let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
        match value["type"].as_str() {
            Some("connection_ack") => {
                on_connected(true);
                let subscribe = json!({
                    "id": "logs",
                    "type": "subscribe",
                    "payload": {
                        "query": LOGS_SUBSCRIPTION,
                        // a bit of history so there's context straight away
                        "variables": { "environmentId": environment_id, "beforeLimit": 100 },
                    },
                });
                ws.send(send(subscribe)).await.map_err(|e| StreamError::Retry(e.to_string()))?;
            }
            Some("ping") => {
                let _ = ws.send(send(json!({ "type": "pong" }))).await;
            }
            Some("next") => {
                if let Some(msg) = value.pointer("/payload/errors/0/message").and_then(Value::as_str) {
                    return Err(StreamError::Fatal(msg.to_string()));
                }
                for log in value.pointer("/payload/data/environmentLogs").and_then(Value::as_array).into_iter().flatten() {
                    let ts = log["timestamp"].as_str().unwrap_or_default();
                    let message = log["message"].as_str().unwrap_or_default();
                    if seen.is_new(ts, message) {
                        on_log(log);
                    }
                }
            }
            Some("error") => {
                let msg = value.pointer("/payload/0/message").and_then(Value::as_str).unwrap_or("Railway rejected the log subscription");
                return Err(StreamError::Fatal(msg.to_string()));
            }
            Some("complete") => break,
            _ => {}
        }
    }
    on_connected(false);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    fn log(ts: &str, message: &str) -> Value {
        json!({ "timestamp": ts, "message": message, "severity": "info", "tags": { "serviceId": "api" } })
    }

    /// Pretends to be Railway: acks, checks the subscription, sends `batches`, then completes
    async fn fake_railway(batches: Vec<Value>) -> (String, tokio::task::JoinHandle<HashMap<String, String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/graphql/v2", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut headers = HashMap::new();
            let mut ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, mut res: Response| {
                for (k, v) in req.headers() {
                    headers.insert(k.to_string(), v.to_str().unwrap().to_string());
                }
                res.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("graphql-transport-ws"));
                Ok(res)
            })
            .await
            .unwrap();
            let text = |v: Value| Message::Text(v.to_string().into());

            let init: Value = serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(init["type"], "connection_init");
            ws.send(text(json!({ "type": "connection_ack" }))).await.unwrap();

            let sub: Value = serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(sub["type"], "subscribe");
            assert_eq!(sub["payload"]["variables"]["environmentId"], "env-1");

            for batch in batches {
                ws.send(text(batch)).await.unwrap();
            }
            ws.send(text(json!({ "id": "logs", "type": "complete" }))).await.unwrap();
            headers
        });
        (url, task)
    }

    fn next(logs: Vec<Value>) -> Value {
        json!({ "id": "logs", "type": "next", "payload": { "data": { "environmentLogs": logs } } })
    }

    #[tokio::test]
    async fn streams_logs_and_skips_repeats() {
        let (url, server) = fake_railway(vec![
            next(vec![log("2026-12-21T01:00:00.000Z", "starting"), log("2026-12-21T01:00:01.000Z", "ready")]),
            // a reconnect or overlap sends some lines again
            next(vec![log("2026-12-21T01:00:01.000Z", "ready"), log("2026-12-21T01:00:01.000Z", "same time, new line")]),
            next(vec![log("2026-12-21T00:59:00.000Z", "too old"), log("2026-12-21T01:00:02.000Z", "later")]),
        ])
        .await;
        let token = RailwayToken { token: "tok".into(), kind: TokenKind::Account };
        let mut seen = Seen::default();
        let mut got = Vec::new();
        let mut connected = Vec::new();
        stream_logs(&url, &token, "env-1", &mut seen, |l| got.push(l["message"].as_str().unwrap().to_string()), |c| connected.push(c))
            .await
            .unwrap();

        assert_eq!(got, ["starting", "ready", "same time, new line", "later"]);
        assert_eq!(connected, [true, false]);
        let headers = server.await.unwrap();
        assert_eq!(headers["authorization"], "Bearer tok");
    }

    #[tokio::test]
    async fn project_tokens_use_their_own_header() {
        let (url, server) = fake_railway(vec![]).await;
        let token = RailwayToken { token: "proj".into(), kind: TokenKind::Project };
        stream_logs(&url, &token, "env-1", &mut Seen::default(), |_| {}, |_| {}).await.unwrap();
        let headers = server.await.unwrap();
        assert_eq!(headers["project-access-token"], "proj");
        assert!(!headers.contains_key("authorization"));
    }

    #[tokio::test]
    async fn graphql_errors_stop_the_stream() {
        let (url, _server) = fake_railway(vec![json!({
            "id": "logs", "type": "next", "payload": { "errors": [{ "message": "Not Authorized" }] }
        })])
        .await;
        let token = RailwayToken { token: "x".into(), kind: TokenKind::Account };
        let err = stream_logs(&url, &token, "env-1", &mut Seen::default(), |_| {}, |_| {}).await.unwrap_err();
        assert_eq!(err, StreamError::Fatal("Not Authorized".into()));
    }

    /// Against the real API: STOAT_LENS_LIVE_TOKEN=... cargo test -- --ignored
    #[tokio::test]
    #[ignore]
    async fn lists_real_projects() {
        let token = RailwayToken { token: std::env::var("STOAT_LENS_LIVE_TOKEN").unwrap(), kind: TokenKind::Account };
        let projects = list_projects(&token).await.unwrap();
        assert!(!projects.is_empty());
        for p in &projects {
            println!("{} ({} environments, {} services)", p.name, p.environments.len(), p.services.len());
        }
    }

    #[test]
    fn reads_connection_edges() {
        let v = json!({ "edges": [{ "node": { "id": "1", "name": "api" } }, { "node": { "id": "2" } }] });
        assert_eq!(nodes(&v), vec![Named { id: "1".into(), name: "api".into() }]);
    }
}
