//! Saving a recording to a file and opening one someone sent you

use std::path::PathBuf;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::store::Store;

/// Biggest file we'll open, a busy hour of Stoat is a few MB
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;

/// Tests can't click a native dialog, this stands in for whatever was picked
fn test_path() -> Option<PathBuf> {
    std::env::var_os("STOAT_LENS_TEST_DIALOG_PATH").map(PathBuf::from)
}

async fn pick(app: &AppHandle, save_as: Option<&str>) -> Option<PathBuf> {
    if let Some(path) = test_path() {
        return Some(path);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().add_filter("Stoat Lens recording", &["json"]);
    if let Ok(dir) = app.path().download_dir() {
        dialog = dialog.set_directory(dir);
    }
    let done = move |p: Option<tauri_plugin_dialog::FilePath>| {
        let _ = tx.send(p.and_then(|p| p.into_path().ok()));
    };
    match save_as {
        Some(name) => dialog.set_file_name(name).save_file(done),
        None => dialog.pick_file(done),
    }
    rx.await.ok().flatten()
}

/// Asks where to save, returns the path or None if it was cancelled
#[tauri::command]
pub async fn export_recording(app: AppHandle, contents: String, name: String) -> Result<Option<String>, String> {
    let Some(path) = pick(&app, Some(&name)).await else { return Ok(None) };
    std::fs::write(&path, contents).map_err(|e| format!("Couldn't save {}: {e}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

/// Picks a recording and saves it as a session, returns its id or None if cancelled
#[tauri::command]
pub async fn import_recording(app: AppHandle) -> Result<Option<i64>, String> {
    let Some(path) = pick(&app, None).await else { return Ok(None) };
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if size > MAX_FILE_BYTES {
        return Err("That file is too big to open".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("Couldn't open {}: {e}", path.display()))?;
    let events = parse_recording(&text)?;
    let name = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Opened recording".into());
    let id = app.state::<Store>().import(&name, &events)?;
    let _ = app.emit("sessions-changed", ());
    Ok(Some(id))
}

/// Takes what Export writes, or just the list of events. Anything that isn't
/// shaped like an event is left out rather than failing the whole file.
pub fn parse_recording(text: &str) -> Result<Vec<Value>, String> {
    const NOT_OURS: &str = "That doesn't look like a Stoat Lens recording";
    let value: Value = serde_json::from_str(text).map_err(|_| NOT_OURS.to_string())?;
    let list = match &value {
        Value::Array(list) => list,
        Value::Object(o) => o.get("events").and_then(Value::as_array).ok_or(NOT_OURS)?,
        _ => return Err(NOT_OURS.into()),
    };
    let events: Vec<Value> = list.iter().filter(|e| looks_like_event(e)).cloned().collect();
    if events.is_empty() {
        return Err("There are no events in that file".into());
    }
    Ok(events)
}

fn looks_like_event(e: &Value) -> bool {
    let text = |k: &str| e[k].is_string();
    e["ts"].is_number()
        && matches!(e["level"].as_str(), Some("error" | "warning" | "info" | "debug"))
        && matches!(e["side"].as_str(), Some("client" | "server"))
        && text("source")
        && text("title")
        && text("tag")
        && e["raw"].is_object()
}

#[cfg(test)]
mod tests {
    use super::*;

    const EVENT: &str = r#"{"id":1,"ts":5,"source":"network","side":"client","level":"error","title":"GET / → 401","tag":"API","raw":{"kind":"http"}}"#;

    #[test]
    fn reads_exports_and_plain_lists() {
        assert_eq!(parse_recording(&format!(r#"{{"tool":"stoat-lens","version":"0.7.0","events":[{EVENT}]}}"#)).unwrap().len(), 1);
        assert_eq!(parse_recording(&format!("[{EVENT},{EVENT}]")).unwrap().len(), 2);
    }

    #[test]
    fn leaves_out_junk() {
        let junk = r#"{"ts":"soon","level":"loud","title":1}"#;
        assert_eq!(parse_recording(&format!("[{EVENT},{junk},3]")).unwrap().len(), 1);
    }

    #[test]
    fn says_why_it_cant_open() {
        assert_eq!(parse_recording("not json").unwrap_err(), "That doesn't look like a Stoat Lens recording");
        assert_eq!(parse_recording(r#"{"hello":1}"#).unwrap_err(), "That doesn't look like a Stoat Lens recording");
        assert_eq!(parse_recording(r#"{"events":[]}"#).unwrap_err(), "There are no events in that file");
    }
}
