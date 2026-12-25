//! Railway token in the system keychain (Keychain on macOS)

use keyring::Entry;
use serde::{Deserialize, Serialize};

const SERVICE: &str = "Stoat Lens";
const ACCOUNT: &str = "railway";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RailwayToken {
    pub token: String,
    /// project tokens use a different header to account tokens
    pub kind: TokenKind,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum TokenKind {
    Account,
    Project,
}

fn entry() -> Result<Entry, String> {
    Entry::new(SERVICE, ACCOUNT).map_err(|e| e.to_string())
}

pub fn load() -> Option<RailwayToken> {
    let raw = entry().ok()?.get_password().ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save(token: &RailwayToken) -> Result<(), String> {
    let raw = serde_json::to_string(token).map_err(|e| e.to_string())?;
    entry()?.set_password(&raw).map_err(|e| format!("couldn't save to the keychain: {e}"))
}

pub fn forget() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
