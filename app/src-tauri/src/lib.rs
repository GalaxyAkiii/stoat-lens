mod bridge;
mod docker;
mod files;
mod railway;
mod secrets;
mod serverlog;
mod store;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use store::{Session, Store};

/// Most events sent to the window at once when it opens a session
const MAX_LOAD: usize = 20_000;

/// Set if the database couldn't be opened, so the window can say so
#[derive(Default)]
pub struct StorageProblem(Option<String>);

/// Save an event and pass it to the window
pub fn publish(app: &AppHandle, event: Value) {
    publish_many(app, vec![event]);
}

pub fn publish_many(app: &AppHandle, events: Vec<Value>) {
    if let Err(e) = app.state::<Store>().add(&events) {
        eprintln!("{e}");
    }
    for event in events {
        let _ = app.emit("lens-event", event);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageInfo {
    current: i64,
    problem: Option<String>,
}

#[tauri::command]
fn storage_status(store: tauri::State<Store>, problem: tauri::State<StorageProblem>) -> StorageInfo {
    StorageInfo { current: store.current(), problem: problem.0.clone() }
}

#[tauri::command]
fn sessions_list(store: tauri::State<Store>) -> Result<Vec<Session>, String> {
    store.list()
}

/// Events of a saved session, or the current one if `id` is left out
#[tauri::command]
fn session_events(store: tauri::State<Store>, id: Option<i64>) -> Result<Vec<Value>, String> {
    store.events(id.unwrap_or_else(|| store.current()), MAX_LOAD)
}

#[tauri::command]
fn session_new(app: AppHandle, store: tauri::State<Store>) -> Result<i64, String> {
    let id = store.new_session()?;
    let _ = app.emit("sessions-changed", ());
    Ok(id)
}

#[tauri::command]
fn session_rename(app: AppHandle, store: tauri::State<Store>, id: i64, name: String) -> Result<(), String> {
    store.rename(id, &name)?;
    let _ = app.emit("sessions-changed", ());
    Ok(())
}

#[tauri::command]
fn session_delete(app: AppHandle, store: tauri::State<Store>, id: i64) -> Result<(), String> {
    store.delete(id)?;
    let _ = app.emit("sessions-changed", ());
    Ok(())
}

fn open_store(app: &AppHandle) -> (Store, Option<String>) {
    let path = app.path().app_data_dir().map(|d| d.join("sessions.db"));
    let opened = path.map_err(|e| e.to_string()).and_then(|p| Store::open(&p));
    match opened {
        Ok(store) => {
            if let Err(e) = store.tidy(store::KEEP_SESSIONS) {
                eprintln!("{e}");
            }
            (store, None)
        }
        // still work, just without keeping anything
        Err(e) => (Store::in_memory().expect("in-memory database"), Some(format!("Sessions won't be saved: {e}"))),
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(railway::Railway::default())
        .manage(docker::Docker::default())
        .manage(bridge::BridgeStatus::default())
        .setup(|app| {
            let (store, problem) = open_store(app.handle());
            app.manage(store);
            app.manage(StorageProblem(problem));
            tauri::async_runtime::spawn(bridge::serve(app.handle().clone()));
            railway::resume(app.handle());
            docker::resume(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            storage_status,
            sessions_list,
            session_events,
            session_new,
            session_rename,
            session_delete,
            bridge::bridge_status,
            bridge::page_command,
            railway::railway_status,
            railway::railway_set_token,
            railway::railway_forget_token,
            railway::railway_projects,
            railway::railway_start,
            railway::railway_stop,
            files::export_recording,
            files::import_recording,
            docker::docker_status,
            docker::docker_containers,
            docker::docker_start,
            docker::docker_stop,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Stoat Lens");
}
