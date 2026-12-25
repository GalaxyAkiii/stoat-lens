//! Local socket the browser extension sends its events to

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::Message;

/// The extension has to know this too, see BRIDGE_URL in src/background/bridge.ts
pub const PORT: u16 = 47821;

/// Only our extension can connect. Browsers always send the real Origin,
/// so a website can't pretend to be it.
const ALLOWED_ORIGINS: &[&str] = &["chrome-extension://kplgcndeiiijceigdpabjplknjlkblhn"];

pub struct BridgeStatus {
    connected: AtomicUsize,
    error: Mutex<Option<String>>,
    /// messages for the extension, every connection gets a copy
    outbox: broadcast::Sender<String>,
}

impl Default for BridgeStatus {
    fn default() -> Self {
        BridgeStatus { connected: AtomicUsize::new(0), error: Mutex::new(None), outbox: broadcast::channel(16).0 }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInfo {
    port: u16,
    connected: usize,
    error: Option<String>,
}

#[tauri::command]
pub fn bridge_status(status: tauri::State<BridgeStatus>) -> BridgeInfo {
    BridgeInfo {
        port: PORT,
        connected: status.connected.load(Ordering::Relaxed),
        error: status.error.lock().unwrap().clone(),
    }
}

/// Passes a fault or replay to the extension, for the Stoat tab it heard from last
#[tauri::command]
pub fn page_command(status: tauri::State<BridgeStatus>, command: Value) -> Result<(), String> {
    if status.connected.load(Ordering::Relaxed) == 0 {
        return Err("The browser extension isn't connected".into());
    }
    let msg = serde_json::json!({ "type": "command", "command": command }).to_string();
    status.outbox.send(msg).map(|_| ()).map_err(|_| "The browser extension isn't connected".into())
}

fn changed(app: &AppHandle) {
    let _ = app.emit("bridge-changed", ());
}

pub async fn serve(app: AppHandle) {
    // localhost only, nothing outside this machine can reach it
    let listener = match TcpListener::bind(("127.0.0.1", PORT)).await {
        Ok(l) => l,
        Err(e) => {
            let msg = format!("couldn't listen on port {PORT}: {e}. Is Stoat Lens already open?");
            *app.state::<BridgeStatus>().error.lock().unwrap() = Some(msg);
            changed(&app);
            return;
        }
    };
    loop {
        let Ok((stream, _)) = listener.accept().await else { continue };
        tauri::async_runtime::spawn(handle(app.clone(), stream));
    }
}

fn check_origin(req: &Request, res: Response) -> Result<Response, ErrorResponse> {
    let origin = req.headers().get("origin").and_then(|v| v.to_str().ok()).unwrap_or("");
    if ALLOWED_ORIGINS.contains(&origin) {
        Ok(res)
    } else {
        let mut denied = ErrorResponse::new(Some("not the Stoat Lens extension".into()));
        *denied.status_mut() = StatusCode::FORBIDDEN;
        Err(denied)
    }
}

async fn handle(app: AppHandle, stream: TcpStream) {
    let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, check_origin).await else {
        return;
    };
    let status = app.state::<BridgeStatus>();
    let mut outbox = status.outbox.subscribe();
    status.connected.fetch_add(1, Ordering::Relaxed);
    changed(&app);
    let (mut sink, mut incoming) = ws.split();

    loop {
        let msg = tokio::select! {
            msg = incoming.next() => msg,
            out = outbox.recv() => {
                match out {
                    Ok(text) => {
                        if sink.send(Message::text(text)).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                }
                continue;
            }
        };
        let Some(Ok(msg)) = msg else { break };
        let Message::Text(text) = msg else { continue };
        let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
        // events come one at a time, or as a batch when we first connect
        match value.get("type").and_then(Value::as_str) {
            Some("event") => {
                if let Some(event) = value.get("event") {
                    crate::publish(&app, event.clone());
                }
            }
            Some("batch") => {
                if let Some(Value::Array(events)) = value.get("events") {
                    crate::publish_many(&app, events.clone());
                }
            }
            Some("command-failed") => {
                let _ = app.emit("command-failed", value.get("reason").cloned().unwrap_or_default());
            }
            _ => {}
        }
    }

    status.connected.fetch_sub(1, Ordering::Relaxed);
    changed(&app);
}
