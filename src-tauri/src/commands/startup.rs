use serde::Serialize;
use tauri::State;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct StartupItem {
    pub id: i64,
    pub name: String,
    pub command: Option<String>,
    pub location_type: String,
    pub location_path: String,
    pub enabled: bool,
    pub impact_score: Option<i64>,
    pub last_seen_at: String,
}

struct RawStartupEntry {
    name: String,
    command: Option<String>,
    location_type: &'static str,
    location_path: String,
    enabled: bool,
}

fn sanitize_key_segment(s: &str) -> String {
    s.chars()
        .map(|c| if c == '\\' || c == '/' { '_' } else { c })
        .collect()
}

// ---------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------
#[cfg(windows)]
pub(crate) mod windows_impl {
    use super::*;
    use winreg::enums::*;
    use winreg::RegKey;

    /// Registry `Run`/`RunOnce` locations Explorer executes at logon.
    /// WOW6432Node is included so 32-bit apps that wrote their Run entry
    /// there aren't missed on a 64-bit OS.
    ///
    /// WINDOWS: requires runtime verification.
    const RUN_LOCATIONS: &[(HKEY, &str, &str, bool)] = &[
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", "HKLM", false),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce", "HKLM", true),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run", "HKLM", false),
        (HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", "HKCU", false),
        (HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce", "HKCU", true),
    ];

    const BACKUP_KEY: &str = r"SOFTWARE\Sentinel\DisabledStartupItems";

    fn full_location_path(hive_label: &str, base_path: &str) -> String {
        format!("{hive_label}\\{base_path}")
    }

    fn open_hive(hive_label: &str) -> RegKey {
        match hive_label {
            "HKLM" => RegKey::predef(HKEY_LOCAL_MACHINE),
            _ => RegKey::predef(HKEY_CURRENT_USER),
        }
    }

    /// Enumerates every live Run/RunOnce value, plus every entry
    /// currently parked in Sentinel's own disabled-items backup key (see
    /// module docs on `disable_registry_item` for why a backup key is
    /// used instead of trying to replicate Explorer's proprietary
    /// StartupApproved binary flag format).
    pub fn enumerate_registry_startup_entries() -> Vec<RawStartupEntry> {
        let mut entries = Vec::new();

        for &(hive, base_path, hive_label, is_run_once) in RUN_LOCATIONS {
            let root = RegKey::predef(hive);
            let key = match root.open_subkey(base_path) {
                Ok(k) => k,
                Err(e) => {
                    tracing::warn!(path = base_path, error = %e, "could not open Run key");
                    continue;
                }
            };

            for (name, _) in key.enum_values().filter_map(Result::ok) {
                if let Ok(command) = key.get_value::<String, _>(&name) {
                    entries.push(RawStartupEntry {
                        name,
                        command: Some(command),
                        location_type: if is_run_once { "run_once" } else { "registry_run" },
                        location_path: full_location_path(hive_label, base_path),
                        enabled: true,
                    });
                }
            }
        }

        // Disabled items parked in the backup key, one subkey per item.
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(backup_root) = hkcu.open_subkey(BACKUP_KEY) {
            for subkey_name in backup_root.enum_keys().filter_map(Result::ok) {
                if let Ok(subkey) = backup_root.open_subkey(&subkey_name) {
                    let name: Option<String> = subkey.get_value("Name").ok();
                    let command: Option<String> = subkey.get_value("Command").ok();
                    let location_path: Option<String> = subkey.get_value("LocationPath").ok();
                    let location_type: Option<String> = subkey.get_value("LocationType").ok();
                    if let (Some(name), Some(location_path), Some(location_type)) =
                        (name, location_path, location_type)
                    {
                        entries.push(RawStartupEntry {
                            name,
                            command,
                            location_type: match location_type.as_str() {
                                "run_once" => "run_once",
                                _ => "registry_run",
                            },
                            location_path,
                            enabled: false,
                        });
                    }
                }
            }
        }

        entries
    }

    /// Disables a live Run/RunOnce entry.
    ///
    /// Design note: Windows 10/11's own Task Manager "disables" a
    /// startup item by writing a 12-byte flag to a
    /// `...\Explorer\StartupApproved\Run` value rather than removing the
    /// entry — but Explorer itself still *reads* the Run key at logon and
    /// only skips execution because it separately consults that
    /// undocumented flag format. Replicating that exact byte layout
    /// without being able to verify it against a live Windows install in
    /// this sandbox would be guessing at a binary format, which is worse
    /// than not implementing it. Instead, this moves the value out of
    /// the real Run key into `HKCU\SOFTWARE\Sentinel\DisabledStartupItems`
    /// and deletes the original — which reliably prevents execution
    /// (nothing runs what isn't in the Run key) and is fully reversible.
    /// The tradeoff: Task Manager's own UI won't show it as "disabled"
    /// (it will simply be absent), which is consistent with removing it.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn disable_registry_item(location_path: &str, location_type: &str, name: &str) -> std::io::Result<()> {
        let (hive_label, base_path) = location_path
            .split_once('\\')
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "malformed location path"))?;

        let root = open_hive(hive_label);
        let key = root.open_subkey_with_flags(base_path, KEY_ALL_ACCESS)?;
        let command: String = key.get_value(name).unwrap_or_default();
        key.delete_value(name)?;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (backup, _) = hkcu.create_subkey(BACKUP_KEY)?;
        let segment = sanitize_key_segment(&format!("{location_path}___{name}"));
        let (entry_key, _) = backup.create_subkey(segment)?;
        entry_key.set_value("Name", &name)?;
        entry_key.set_value("Command", &command)?;
        entry_key.set_value("LocationPath", &location_path)?;
        entry_key.set_value("LocationType", &location_type)?;

        Ok(())
    }

    /// Reverses `disable_registry_item`: writes the value back to its
    /// original Run/RunOnce key and removes the backup entry.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn enable_registry_item(location_path: &str, name: &str) -> std::io::Result<()> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let backup = hkcu.open_subkey_with_flags(BACKUP_KEY, KEY_ALL_ACCESS)?;
        let segment = sanitize_key_segment(&format!("{location_path}___{name}"));
        let entry_key = backup.open_subkey_with_flags(&segment, KEY_ALL_ACCESS)?;
        let command: String = entry_key.get_value("Command").unwrap_or_default();

        let (hive_label, base_path) = location_path
            .split_once('\\')
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "malformed location path"))?;
        let root = open_hive(hive_label);
        let target_key = root.open_subkey_with_flags(base_path, KEY_ALL_ACCESS)?;
        target_key.set_value(name, &command)?;

        backup.delete_subkey_all(&segment)?;
        Ok(())
    }

    /// Permanently removes an entry, whether it's currently live or
    /// currently parked in the backup key.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn delete_registry_item(location_path: &str, name: &str, enabled: bool) -> std::io::Result<()> {
        if enabled {
            let (hive_label, base_path) = location_path
                .split_once('\\')
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "malformed location path"))?;
            let root = open_hive(hive_label);
            let key = root.open_subkey_with_flags(base_path, KEY_ALL_ACCESS)?;
            key.delete_value(name)
        } else {
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let backup = hkcu.open_subkey_with_flags(BACKUP_KEY, KEY_ALL_ACCESS)?;
            let segment = sanitize_key_segment(&format!("{location_path}___{name}"));
            backup.delete_subkey_all(&segment)
        }
    }
}

#[cfg(not(windows))]
pub(crate) mod windows_impl {
    use super::RawStartupEntry;

    pub fn enumerate_registry_startup_entries() -> Vec<RawStartupEntry> {
        Vec::new()
    }

    pub fn disable_registry_item(_location_path: &str, _location_type: &str, _name: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "Windows only"))
    }

    pub fn enable_registry_item(_location_path: &str, _name: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "Windows only"))
    }

    pub fn delete_registry_item(_location_path: &str, _name: &str, _enabled: bool) -> std::io::Result<()> {
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "Windows only"))
    }
}

const DISABLED_SUFFIX: &str = ".sentinel_disabled";

/// Enumerates the per-user and all-users Startup folders. Shortcut
/// (.lnk) targets are not resolved here — that requires the
/// `IShellLink` COM interface — so `command` for these entries is the
/// shortcut file's own path rather than the program it launches. Listing
/// and enable/disable/delete all work correctly regardless; only the
/// displayed "command" is a known simplification.
fn scan_startup_folder_entries() -> Vec<RawStartupEntry> {
    let mut entries = Vec::new();
    let mut folders: Vec<(std::path::PathBuf, &'static str)> = Vec::new();

    if let Ok(appdata) = std::env::var("AppData") {
        folders.push((
            std::path::Path::new(&appdata).join(r"Microsoft\Windows\Start Menu\Programs\Startup"),
            "startup_folder",
        ));
    }
    if let Ok(programdata) = std::env::var("ProgramData") {
        folders.push((
            std::path::Path::new(&programdata).join(r"Microsoft\Windows\Start Menu\Programs\Startup"),
            "startup_folder",
        ));
    }

    for (folder, location_type) in folders {
        let read_dir = match std::fs::read_dir(&folder) {
            Ok(r) => r,
            Err(_) => continue, // Folder may not exist on this system; not an error.
        };

        for entry in read_dir.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let file_name = match path.file_name().and_then(|n| n.to_str()) {
                Some(n) => n.to_string(),
                None => continue,
            };
            if file_name == "desktop.ini" {
                continue;
            }

            let enabled = !file_name.ends_with(DISABLED_SUFFIX);
            let display_name = file_name.trim_end_matches(DISABLED_SUFFIX).to_string();

            entries.push(RawStartupEntry {
                name: display_name,
                command: Some(path.to_string_lossy().to_string()),
                location_type,
                location_path: folder.to_string_lossy().to_string(),
                enabled,
            });
        }
    }

    entries
}

#[tauri::command]
pub fn scan_startup_items(pool: State<DbPool>) -> SentinelResult<Vec<StartupItem>> {
    tracing::info!("starting startup items scan");
    let conn = pool.get()?;

    conn.execute("INSERT INTO scan_history (scan_type, status) VALUES ('startup', 'running')", [])?;
    let scan_id = conn.last_insert_rowid();
    let scan_started: String = conn.query_row("SELECT datetime('now')", [], |r| r.get(0))?;

    let mut all = windows_impl::enumerate_registry_startup_entries();
    all.extend(scan_startup_folder_entries());

    for entry in &all {
        conn.execute(
            "INSERT INTO startup_items (name, command, location_type, location_path, enabled, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
             ON CONFLICT(location_type, location_path, name) DO UPDATE SET
                command = excluded.command,
                enabled = excluded.enabled,
                last_seen_at = datetime('now')",
            rusqlite::params![entry.name, entry.command, entry.location_type, entry.location_path, entry.enabled as i64],
        )?;
    }

    // Startup-folder items removed since the last scan (file deleted
    // outside Sentinel) are pruned the same way stale installed_apps
    // rows are — anything not touched this run is gone.
    let pruned = conn.execute(
        "DELETE FROM startup_items WHERE last_seen_at < ?1",
        rusqlite::params![scan_started],
    )?;
    if pruned > 0 {
        tracing::info!(pruned, "removed stale startup_items rows");
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![all.len() as i64, scan_id],
    )?;

    tracing::info!(found = all.len(), "startup items scan complete");
    fetch_startup_items_from_db(&conn)
}

#[tauri::command]
pub fn get_startup_items(pool: State<DbPool>) -> SentinelResult<Vec<StartupItem>> {
    let conn = pool.get()?;
    fetch_startup_items_from_db(&conn)
}

fn fetch_startup_items_from_db(conn: &rusqlite::Connection) -> SentinelResult<Vec<StartupItem>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, command, location_type, location_path, enabled, impact_score, last_seen_at
         FROM startup_items ORDER BY name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(StartupItem {
            id: row.get(0)?,
            name: row.get(1)?,
            command: row.get(2)?,
            location_type: row.get(3)?,
            location_path: row.get(4)?,
            enabled: row.get::<_, i64>(5)? != 0,
            impact_score: row.get(6)?,
            last_seen_at: row.get(7)?,
        })
    })?;

    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn get_startup_item(conn: &rusqlite::Connection, id: i64) -> SentinelResult<StartupItem> {
    fetch_startup_items_from_db(conn)?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or_else(|| SentinelError::Other(format!("startup item id {id} not found")))
}

/// Flips an item's enabled state. See `windows_impl::disable_registry_item`
/// for why registry items are moved to a backup key rather than using
/// Explorer's undocumented StartupApproved flag format. Startup-folder
/// items are toggled by renaming the file with/without a
/// `.sentinel_disabled` suffix.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn toggle_startup_item(pool: State<DbPool>, id: i64) -> SentinelResult<StartupItem> {
    let conn = pool.get()?;
    let item = get_startup_item(&conn, id)?;

    let new_enabled = match item.location_type.as_str() {
        "registry_run" | "run_once" => {
            if item.enabled {
                windows_impl::disable_registry_item(&item.location_path, &item.location_type, &item.name)
                    .map_err(SentinelError::from)?;
                false
            } else {
                windows_impl::enable_registry_item(&item.location_path, &item.name).map_err(SentinelError::from)?;
                true
            }
        }
        "startup_folder" => {
            let current_path = item
                .command
                .clone()
                .ok_or_else(|| SentinelError::Other("startup folder item has no file path".to_string()))?;
            let path = std::path::Path::new(&current_path);
            let new_path = if item.enabled {
                path.with_file_name(format!("{}{}", path.file_name().unwrap().to_string_lossy(), DISABLED_SUFFIX))
            } else {
                let stripped = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.trim_end_matches(DISABLED_SUFFIX).to_string())
                    .unwrap_or_default();
                path.with_file_name(stripped)
            };
            std::fs::rename(path, &new_path).map_err(SentinelError::from)?;
            !item.enabled
        }
        other => return Err(SentinelError::NotImplemented(format!("toggle not supported for '{other}'"))),
    };

    conn.execute(
        "UPDATE startup_items SET enabled = ?1 WHERE id = ?2",
        rusqlite::params![new_enabled as i64, id],
    )?;
    conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES ('toggle_startup', ?1, 1, ?2)",
        rusqlite::params![item.name, if new_enabled { "enabled" } else { "disabled" }],
    )?;

    get_startup_item(&conn, id)
}

/// Permanently removes a startup entry (registry value deleted, or
/// startup-folder file deleted from disk).
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn delete_startup_item(pool: State<DbPool>, id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let item = get_startup_item(&conn, id)?;

    match item.location_type.as_str() {
        "registry_run" | "run_once" => {
            windows_impl::delete_registry_item(&item.location_path, &item.name, item.enabled)
                .map_err(SentinelError::from)?;
        }
        "startup_folder" => {
            if let Some(path) = &item.command {
                std::fs::remove_file(path).map_err(SentinelError::from)?;
            }
        }
        other => return Err(SentinelError::NotImplemented(format!("delete not supported for '{other}'"))),
    }

    conn.execute("DELETE FROM startup_items WHERE id = ?1", rusqlite::params![id])?;
    conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES ('delete_leftover', ?1, 1, 'startup item removed')",
        rusqlite::params![item.name],
    )?;

    Ok(())
}
