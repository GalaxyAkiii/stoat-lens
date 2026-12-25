//! Every recording is kept in a small SQLite database so it can be reopened later

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;

/// Older sessions than this get deleted on startup
pub const KEEP_SESSIONS: usize = 100;

pub struct Store {
    conn: Mutex<Connection>,
    current: Mutex<i64>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: i64,
    pub name: Option<String>,
    pub started_at: i64,
    /// time of the last event, or the start if there weren't any
    pub last_at: i64,
    pub events: i64,
    pub errors: i64,
    pub warnings: i64,
    pub current: bool,
}

type Result<T> = std::result::Result<T, String>;

fn err(e: rusqlite::Error) -> String {
    format!("session storage: {e}")
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("couldn't create {}: {e}", dir.display()))?;
        }
        Self::setup(Connection::open(path).map_err(err)?)
    }

    pub fn in_memory() -> Result<Store> {
        Self::setup(Connection::open_in_memory().map_err(err)?)
    }

    fn setup(conn: Connection) -> Result<Store> {
        // auto_vacuum only takes effect if it's set before the tables exist
        conn.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(err)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)?;
        if version < 1 {
            conn.execute_batch(
                "CREATE TABLE sessions (
                    id INTEGER PRIMARY KEY,
                    name TEXT,
                    started_at INTEGER NOT NULL,
                    last_at INTEGER NOT NULL,
                    events INTEGER NOT NULL DEFAULT 0,
                    errors INTEGER NOT NULL DEFAULT 0,
                    warnings INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE events (
                    id INTEGER PRIMARY KEY,
                    session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    ts INTEGER NOT NULL,
                    level TEXT NOT NULL,
                    source TEXT NOT NULL,
                    side TEXT NOT NULL,
                    data TEXT NOT NULL
                 );
                 CREATE INDEX events_by_session ON events(session_id, ts);
                 PRAGMA user_version = 1;",
            )
            .map_err(err)?;
        }
        let store = Store { conn: Mutex::new(conn), current: Mutex::new(0) };
        store.new_session()?;
        Ok(store)
    }

    pub fn current(&self) -> i64 {
        *self.current.lock().unwrap()
    }

    /// Starts recording into a fresh session, the old one stays saved
    pub fn new_session(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = now_ms();
        conn.execute("INSERT INTO sessions (started_at, last_at) VALUES (?1, ?1)", params![now]).map_err(err)?;
        let id = conn.last_insert_rowid();
        *self.current.lock().unwrap() = id;
        Ok(id)
    }

    /// Adds events to the current session
    pub fn add(&self, events: &[Value]) -> Result<()> {
        self.add_to(self.current(), events)
    }

    /// A recording from a file becomes a saved session of its own
    pub fn import(&self, name: &str, events: &[Value]) -> Result<i64> {
        let times = events.iter().filter_map(|e| e["ts"].as_f64()).map(|t| t as i64);
        let started = times.clone().min().unwrap_or_else(now_ms);
        let id = {
            let conn = self.conn.lock().unwrap();
            conn.execute("INSERT INTO sessions (name, started_at, last_at) VALUES (?1, ?2, ?2)", params![name, started]).map_err(err)?;
            conn.last_insert_rowid()
        };
        self.add_to(id, events)?;
        Ok(id)
    }

    fn add_to(&self, session: i64, events: &[Value]) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let (mut errors, mut warnings, mut last) = (0, 0, 0);
        {
            let mut insert = tx
                .prepare_cached("INSERT INTO events (session_id, ts, level, source, side, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                .map_err(err)?;
            for e in events {
                let ts = e["ts"].as_f64().map(|t| t as i64).unwrap_or_else(now_ms);
                let level = e["level"].as_str().unwrap_or("info");
                match level {
                    "error" => errors += 1,
                    "warning" => warnings += 1,
                    _ => {}
                }
                last = last.max(ts);
                insert
                    .execute(params![session, ts, level, e["source"].as_str().unwrap_or(""), e["side"].as_str().unwrap_or("client"), e.to_string()])
                    .map_err(err)?;
            }
        }
        tx.execute(
            "UPDATE sessions SET events = events + ?2, errors = errors + ?3, warnings = warnings + ?4, last_at = MAX(last_at, ?5) WHERE id = ?1",
            params![session, events.len() as i64, errors, warnings, last],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// The newest `limit` events of a session, oldest first
    pub fn events(&self, session: i64, limit: usize) -> Result<Vec<Value>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT data FROM (SELECT data, ts, id FROM events WHERE session_id = ?1 ORDER BY ts DESC, id DESC LIMIT ?2) ORDER BY ts, id")
            .map_err(err)?;
        let rows = stmt
            .query_map(params![session, limit as i64], |r| r.get::<_, String>(0))
            .map_err(err)?;
        Ok(rows.filter_map(|r| r.ok()).filter_map(|s| serde_json::from_str(&s).ok()).collect())
    }

    pub fn list(&self) -> Result<Vec<Session>> {
        let current = self.current();
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT id, name, started_at, last_at, events, errors, warnings FROM sessions ORDER BY started_at DESC, id DESC")
            .map_err(err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Session {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    started_at: r.get(2)?,
                    last_at: r.get(3)?,
                    events: r.get(4)?,
                    errors: r.get(5)?,
                    warnings: r.get(6)?,
                    current: r.get::<_, i64>(0)? == current,
                })
            })
            .map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }

    pub fn rename(&self, session: i64, name: &str) -> Result<()> {
        let name = name.trim();
        let name = if name.is_empty() { None } else { Some(name) };
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE sessions SET name = ?2 WHERE id = ?1", params![session, name]).map_err(err)?;
        Ok(())
    }

    pub fn delete(&self, session: i64) -> Result<()> {
        if session == self.current() {
            return Err("can't delete the session that's recording, start a new one first".into());
        }
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sessions WHERE id = ?1", params![session]).map_err(err)?;
        conn.execute_batch("PRAGMA incremental_vacuum;").map_err(err)?;
        Ok(())
    }

    /// Drops empty sessions and anything past the newest `keep`
    pub fn tidy(&self, keep: usize) -> Result<()> {
        let current = self.current();
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sessions WHERE events = 0 AND id != ?1", params![current]).map_err(err)?;
        // by id rather than time, sessions can start in the same millisecond
        conn.execute(
            "DELETE FROM sessions WHERE id != ?2 AND id NOT IN (SELECT id FROM sessions ORDER BY started_at DESC, id DESC LIMIT ?1)",
            params![keep as i64, current],
        )
        .map_err(err)?;
        conn.execute_batch("PRAGMA incremental_vacuum;").map_err(err)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(ts: i64, level: &str) -> Value {
        json!({ "id": 1, "ts": ts, "level": level, "source": "network", "side": "client", "title": format!("at {ts}") })
    }

    #[test]
    fn records_into_the_current_session() {
        let store = Store::in_memory().unwrap();
        store.add(&[event(10, "info"), event(30, "error"), event(20, "warning")]).unwrap();
        let events = store.events(store.current(), 100).unwrap();
        let times: Vec<i64> = events.iter().map(|e| e["ts"].as_i64().unwrap()).collect();
        assert_eq!(times, [10, 20, 30]);
        assert_eq!(events[0]["title"], "at 10");

        let list = store.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].events, list[0].errors, list[0].warnings), (3, 1, 1));
        assert!(list[0].current);
    }

    #[test]
    fn a_new_session_keeps_the_old_one() {
        let store = Store::in_memory().unwrap();
        let first = store.current();
        store.add(&[event(1, "info")]).unwrap();
        let second = store.new_session().unwrap();
        store.add(&[event(2, "error"), event(3, "info")]).unwrap();

        assert_eq!(store.events(first, 100).unwrap().len(), 1);
        assert_eq!(store.events(second, 100).unwrap().len(), 2);
        let list = store.list().unwrap();
        assert_eq!(list.iter().map(|s| s.current).collect::<Vec<_>>(), [true, false]);
    }

    #[test]
    fn limit_keeps_the_newest() {
        let store = Store::in_memory().unwrap();
        store.add(&(0..10).map(|t| event(t, "info")).collect::<Vec<_>>()).unwrap();
        let times: Vec<i64> = store.events(store.current(), 3).unwrap().iter().map(|e| e["ts"].as_i64().unwrap()).collect();
        assert_eq!(times, [7, 8, 9]);
    }

    #[test]
    fn rename_and_delete() {
        let store = Store::in_memory().unwrap();
        let old = store.current();
        store.add(&[event(1, "info")]).unwrap();
        store.new_session().unwrap();

        store.rename(old, "  logout bug  ").unwrap();
        assert_eq!(store.list().unwrap()[1].name.as_deref(), Some("logout bug"));
        store.rename(old, "").unwrap();
        assert_eq!(store.list().unwrap()[1].name, None);

        assert!(store.delete(store.current()).is_err());
        store.delete(old).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(store.events(old, 100).unwrap().is_empty());
    }

    #[test]
    fn tidy_drops_empty_and_old_sessions() {
        let store = Store::in_memory().unwrap();
        for _ in 0..5 {
            store.add(&[event(1, "info")]).unwrap();
            store.new_session().unwrap();
        }
        // one empty one in the middle that should go
        store.new_session().unwrap();
        store.add(&[event(1, "info")]).unwrap();
        assert_eq!(store.list().unwrap().len(), 7);

        store.tidy(3).unwrap();
        let list = store.list().unwrap();
        assert_eq!(list.len(), 3);
        assert!(list[0].current);
        assert!(list.iter().all(|s| s.events > 0));
    }

    #[test]
    fn imports_into_a_session_of_its_own() {
        let store = Store::in_memory().unwrap();
        store.add(&[event(1, "info")]).unwrap();
        let id = store.import("from Sam", &[event(500, "error"), event(200, "info")]).unwrap();
        assert_ne!(id, store.current());
        assert_eq!(store.events(store.current(), 10).unwrap().len(), 1);
        let s = store.list().unwrap().into_iter().find(|s| s.id == id).unwrap();
        assert_eq!((s.name.as_deref(), s.started_at, s.last_at, s.events, s.errors), (Some("from Sam"), 200, 500, 2, 1));
        assert!(!s.current);
    }

    #[test]
    fn survives_reopening() {
        let dir = std::env::temp_dir().join(format!("lens-store-{}", now_ms()));
        let path = dir.join("sessions.db");
        let first = {
            let store = Store::open(&path).unwrap();
            store.add(&[event(5, "error")]).unwrap();
            store.current()
        };
        let store = Store::open(&path).unwrap();
        assert_ne!(store.current(), first);
        assert_eq!(store.events(first, 10).unwrap().len(), 1);
        // windows won't delete a file that's still open
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
