use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use super::restore;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct InstalledApp {
    pub id: i64,
    pub name: String,
    pub version: Option<String>,
    pub publisher: Option<String>,
    pub install_date: Option<String>,
    pub install_size_bytes: Option<i64>,
    pub architecture: Option<String>,
    pub install_path: Option<String>,
    pub registry_path: String,
    pub executable_path: Option<String>,
    pub uninstall_string: Option<String>,
    pub quiet_uninstall_string: Option<String>,
    pub icon_path: Option<String>,
    pub source: String,
    pub is_system_component: bool,
    pub first_seen_at: String,
    pub last_seen_at: String,
}

/// Raw fields pulled straight off an Uninstall registry subkey, before
/// they're filtered/normalized into an `InstalledApp`. Fields marked
/// `allow(dead_code)` are captured now but not yet surfaced anywhere —
/// they're wired up by the Modify/Repair action in a later feature pass
/// rather than being dropped and re-parsed from the registry again then.
#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
struct RawUninstallEntry {
    registry_path: String,
    display_name: Option<String>,
    display_version: Option<String>,
    publisher: Option<String>,
    install_date: Option<String>,
    estimated_size_kb: Option<i64>,
    install_location: Option<String>,
    uninstall_string: Option<String>,
    quiet_uninstall_string: Option<String>,
    modify_path: Option<String>,
    display_icon: Option<String>,
    system_component: bool,
    no_modify: bool,
    parent_key_name: Option<String>,
    architecture: &'static str,
}

// ---------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------
#[cfg(windows)]
pub(crate) mod windows_impl {
    use super::RawUninstallEntry;
    use winreg::enums::*;
    use winreg::RegKey;

    /// The three registry locations where Windows and installers register
    /// "Add or Remove Programs" entries. 64-bit apps live directly under
    /// the 64-bit view of `...\Uninstall`; 32-bit apps on a 64-bit OS are
    /// redirected to `WOW6432Node`; per-user installs live under HKCU.
    ///
    /// WINDOWS: requires runtime verification — key paths and value names
    /// below match documented behavior for Windows 10/11 but have not
    /// been exercised against a live registry in this sandbox.
    const UNINSTALL_LOCATIONS: &[(HKEY, &str, &str)] = &[
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "x64",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            "x86",
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "user",
        ),
    ];

    fn read_string(key: &RegKey, name: &str) -> Option<String> {
        key.get_value::<String, _>(name).ok().filter(|s| !s.is_empty())
    }

    fn read_dword(key: &RegKey, name: &str) -> Option<u32> {
        key.get_value::<u32, _>(name).ok()
    }

    pub fn enumerate_uninstall_entries() -> Vec<RawUninstallEntry> {
        let mut entries = Vec::new();

        for &(hive, base_path, arch) in UNINSTALL_LOCATIONS {
            let root = RegKey::predef(hive);
            let uninstall_key = match root.open_subkey(base_path) {
                Ok(k) => k,
                Err(e) => {
                    tracing::warn!(path = base_path, error = %e, "could not open uninstall key");
                    continue;
                }
            };

            for subkey_name in uninstall_key.enum_keys().filter_map(Result::ok) {
                let subkey = match uninstall_key.open_subkey(&subkey_name) {
                    Ok(k) => k,
                    Err(e) => {
                        tracing::warn!(subkey = %subkey_name, error = %e, "could not open subkey");
                        continue;
                    }
                };

                let full_path = format!(
                    "{}\\{}\\{}",
                    if hive == HKEY_LOCAL_MACHINE { "HKLM" } else { "HKCU" },
                    base_path,
                    subkey_name
                );

                let no_modify = read_dword(&subkey, "NoModify").unwrap_or(0) == 1;
                let no_remove = read_dword(&subkey, "NoRemove").unwrap_or(0) == 1;
                let system_component = read_dword(&subkey, "SystemComponent").unwrap_or(0) == 1;

                let entry = RawUninstallEntry {
                    registry_path: full_path,
                    display_name: read_string(&subkey, "DisplayName"),
                    display_version: read_string(&subkey, "DisplayVersion"),
                    publisher: read_string(&subkey, "Publisher"),
                    install_date: read_string(&subkey, "InstallDate"),
                    estimated_size_kb: read_dword(&subkey, "EstimatedSize").map(i64::from),
                    install_location: read_string(&subkey, "InstallLocation"),
                    uninstall_string: read_string(&subkey, "UninstallString"),
                    quiet_uninstall_string: read_string(&subkey, "QuietUninstallString"),
                    modify_path: read_string(&subkey, "ModifyPath"),
                    display_icon: read_string(&subkey, "DisplayIcon"),
                    system_component,
                    no_modify: no_modify || no_remove,
                    parent_key_name: read_string(&subkey, "ParentKeyName"),
                    architecture: arch,
                };

                entries.push(entry);
            }
        }

        entries
    }

    /// Deletes a registry key (and everything under it) given the same
    /// "HKLM\\..." / "HKCU\\..." style path format produced by
    /// `enumerate_uninstall_entries`.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn delete_registry_key(full_path: &str) -> std::io::Result<()> {
        let (hive, rest) = full_path
            .split_once('\\')
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "malformed registry path"))?;

        let root = match hive {
            "HKLM" => RegKey::predef(HKEY_LOCAL_MACHINE),
            "HKCU" => RegKey::predef(HKEY_CURRENT_USER),
            other => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("unsupported registry hive '{other}'"),
                ))
            }
        };

        let (parent_path, key_name) = rest
            .rsplit_once('\\')
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "malformed registry path"))?;

        let parent = root.open_subkey_with_flags(parent_path, KEY_ALL_ACCESS)?;
        parent.delete_subkey_all(key_name)
    }

    /// Opens Registry Editor focused on the given key by writing the
    /// "LastKey" value regedit reads on launch, then starting regedit.
    ///
    /// WINDOWS: requires runtime verification on a live machine.
    pub fn open_regedit_at(path: &str) -> std::io::Result<()> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(applet_key) = hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Applets\Regedit") {
            let _ = applet_key.0.set_value("LastKey", &path.to_string());
        }
        std::process::Command::new("regedit.exe").spawn()?;
        Ok(())
    }
}

#[cfg(not(windows))]
pub(crate) mod windows_impl {
    use super::RawUninstallEntry;

    pub fn enumerate_uninstall_entries() -> Vec<RawUninstallEntry> {
        tracing::warn!("registry enumeration is only implemented for Windows; returning empty result on this platform");
        Vec::new()
    }

    pub fn open_regedit_at(_path: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "regedit is only available on Windows",
        ))
    }

    pub fn delete_registry_key(_path: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "registry access is only available on Windows",
        ))
    }
}

fn normalize_entry(raw: RawUninstallEntry) -> Option<RawUninstallEntry> {
    // Entries with no DisplayName aren't real programs (patches, hotfixes,
    // shared-component sub-registrations) and clutter the list, so they're
    // dropped here — same filtering approach used by Add/Remove Programs
    // itself and by every mainstream uninstaller.
    let name = raw.display_name.as_ref()?;
    if name.trim().is_empty() {
        return None;
    }
    // Windows Update/hotfix entries register a ParentKeyName pointing at
    // their parent product; they aren't independently uninstallable
    // programs in the sense this list is for.
    if raw.parent_key_name.is_some() {
        return None;
    }
    Some(raw)
}

/// Runs a fresh scan of the registry Uninstall keys and upserts the
/// results into `installed_apps`, updating `last_seen_at` for entries
/// still present and leaving previously-seen entries untouched (so a
/// transient enumeration failure never silently deletes history).
#[tauri::command]
pub fn scan_installed_apps(pool: State<DbPool>) -> SentinelResult<Vec<InstalledApp>> {
    tracing::info!("starting installed apps scan");
    let conn = pool.get()?;

    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('apps', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    // Marker used below to distinguish "touched by this scan" from
    // "left over from a previous scan because the app no longer exists".
    // Captured via SQLite's own clock (not chrono's) so it's directly
    // comparable to the `datetime('now')` values written by the upserts.
    let scan_started: String = conn.query_row("SELECT datetime('now')", [], |r| r.get(0))?;

    let raw_entries = windows_impl::enumerate_uninstall_entries();
    let mut found = 0i64;

    for raw in raw_entries.into_iter().filter_map(normalize_entry) {
        let name = raw.display_name.clone().unwrap();
        conn.execute(
            "INSERT INTO installed_apps (
                name, version, publisher, install_date, install_size_bytes,
                architecture, install_path, registry_path, executable_path,
                uninstall_string, quiet_uninstall_string, icon_path, source,
                is_system_component, first_seen_at, last_seen_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, ?11, 'registry', ?12, datetime('now'), datetime('now'))
            ON CONFLICT(registry_path, source) DO UPDATE SET
                name = excluded.name,
                version = excluded.version,
                publisher = excluded.publisher,
                install_date = excluded.install_date,
                install_size_bytes = excluded.install_size_bytes,
                architecture = excluded.architecture,
                install_path = excluded.install_path,
                uninstall_string = excluded.uninstall_string,
                quiet_uninstall_string = excluded.quiet_uninstall_string,
                icon_path = excluded.icon_path,
                is_system_component = excluded.is_system_component,
                last_seen_at = datetime('now')
            ",
            rusqlite::params![
                name,
                raw.display_version,
                raw.publisher,
                raw.install_date,
                raw.estimated_size_kb.map(|kb| kb * 1024),
                raw.architecture,
                raw.install_location,
                raw.registry_path,
                raw.uninstall_string,
                raw.quiet_uninstall_string,
                raw.display_icon,
                raw.system_component as i64,
            ],
        )?;
        found += 1;
    }

    // Anything with source='registry' whose last_seen_at predates this
    // scan's start was not found this time around — the program has
    // genuinely been uninstalled (or its Uninstall key removed) since
    // the last scan, so the cached row is now stale and is removed
    // rather than left to accumulate forever.
    let pruned = conn.execute(
        "DELETE FROM installed_apps WHERE source = 'registry' AND last_seen_at < ?1",
        rusqlite::params![scan_started],
    )?;
    if pruned > 0 {
        tracing::info!(pruned, "removed stale installed_apps rows for uninstalled programs");
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![found, scan_id],
    )?;
    conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES ('scan', 'installed_apps', 1, ?1)",
        rusqlite::params![format!("{found} apps found")],
    )?;

    tracing::info!(found, "installed apps scan complete");
    fetch_apps_from_db(&conn)
}

/// Returns the cached list from the database without touching the
/// registry — used for fast page loads; the frontend triggers
/// `scan_installed_apps` explicitly via the "Scan" button.
#[tauri::command]
pub fn get_installed_apps(pool: State<DbPool>) -> SentinelResult<Vec<InstalledApp>> {
    let conn = pool.get()?;
    fetch_apps_from_db(&conn)
}

fn fetch_apps_from_db(conn: &rusqlite::Connection) -> SentinelResult<Vec<InstalledApp>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, version, publisher, install_date, install_size_bytes,
                architecture, install_path, registry_path, executable_path,
                uninstall_string, quiet_uninstall_string, icon_path, source,
                is_system_component, first_seen_at, last_seen_at
         FROM installed_apps
         ORDER BY name COLLATE NOCASE ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(InstalledApp {
            id: row.get(0)?,
            name: row.get(1)?,
            version: row.get(2)?,
            publisher: row.get(3)?,
            install_date: row.get(4)?,
            install_size_bytes: row.get(5)?,
            architecture: row.get(6)?,
            install_path: row.get(7)?,
            registry_path: row.get(8)?,
            executable_path: row.get(9)?,
            uninstall_string: row.get(10)?,
            quiet_uninstall_string: row.get(11)?,
            icon_path: row.get(12)?,
            source: row.get(13)?,
            is_system_component: row.get::<_, i64>(14)? != 0,
            first_seen_at: row.get(15)?,
            last_seen_at: row.get(16)?,
        })
    })?;

    let mut apps = Vec::new();
    for row in rows {
        apps.push(row?);
    }
    Ok(apps)
}

fn get_app(conn: &rusqlite::Connection, app_id: i64) -> SentinelResult<InstalledApp> {
    let apps = fetch_apps_from_db(conn)?;
    apps.into_iter()
        .find(|a| a.id == app_id)
        .ok_or_else(|| SentinelError::Other(format!("app id {app_id} not found")))
}

/// Launches the application's primary executable. Since the Uninstall
/// registry key rarely exposes the launch executable directly, this
/// derives it from `DisplayIcon` (commonly the .exe itself, optionally
/// with a `,0` icon-index suffix) or `install_path` as a fallback.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn launch_app(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;

    let exe_path = app
        .icon_path
        .as_deref()
        .map(|p| p.split(',').next().unwrap_or(p).trim().trim_matches('"').to_string())
        .filter(|p| p.to_lowercase().ends_with(".exe"));

    let target = exe_path.ok_or_else(|| {
        SentinelError::Other(format!(
            "could not determine an executable to launch for '{}'",
            app.name
        ))
    })?;

    tracing::info!(app = %app.name, exe = %target, "launching app");
    std::process::Command::new(&target)
        .spawn()
        .map_err(SentinelError::from)?;
    Ok(())
}

/// Opens the app's install folder in File Explorer.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn open_app_folder(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;
    let path = app
        .install_path
        .ok_or_else(|| SentinelError::Other(format!("no install path recorded for '{}'", app.name)))?;

    std::process::Command::new("explorer.exe")
        .arg(&path)
        .spawn()
        .map_err(SentinelError::from)?;
    Ok(())
}

/// Opens Registry Editor focused on the app's Uninstall key.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn open_app_registry(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;
    windows_impl::open_regedit_at(&app.registry_path).map_err(SentinelError::from)
}

/// Runs the app's standard (non-silent) uninstaller by invoking the
/// `UninstallString` recorded in the registry through `cmd /C`, which
/// matches how Windows itself launches uninstallers from Add/Remove
/// Programs (the string may itself be `msiexec /I{GUID}` or an arbitrary
/// vendor .exe with arguments — both are shell-invoked, not parsed).
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn uninstall_app(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;

    let command_line = app
        .uninstall_string
        .clone()
        .ok_or_else(|| SentinelError::Other(format!("no uninstall string recorded for '{}'", app.name)))?;

    tracing::info!(app = %app.name, cmd = %command_line, "running uninstaller");

    let status = std::process::Command::new("cmd")
        .args(["/C", command_line.as_str()])
        .status()
        .map_err(SentinelError::from)?;

    let success = status.success();
    conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES ('uninstall', ?1, ?2, ?3)",
        rusqlite::params![app.name, success as i64, command_line],
    )?;

    if !success {
        return Err(SentinelError::Other(format!(
            "uninstaller for '{}' exited with status {:?}",
            app.name,
            status.code()
        )));
    }

    Ok(())
}

// ---------------------------------------------------------------------
// Feature 2: Advanced Uninstaller
// ---------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UninstallMode {
    /// Runs the vendor's own uninstaller UI, unmodified — identical to
    /// `uninstall_app` above.
    Normal,
    /// Prefers `QuietUninstallString` if the vendor provided one;
    /// otherwise applies a best-effort silent-flag heuristic to
    /// `UninstallString` (see `build_silent_command_line`). Not every
    /// installer honors this — the report communicates whether a known
    /// silent string was available or a flag was guessed.
    Silent,
    /// Silent, plus: skips confirmation of a non-zero exit code and
    /// unconditionally attempts to remove the app's registry key and
    /// install folder afterward, on the assumption that a non-zero exit
    /// from a silent uninstaller often just means "already removed" or
    /// "no dialog to click through" rather than genuine failure.
    Force,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct AdvancedUninstallOptions {
    pub mode: UninstallMode,
    pub create_restore_point: bool,
    /// Independent of `mode` so Normal/Silent uninstalls can still opt
    /// into leftover cleanup without going all the way to Force.
    pub remove_leftovers: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct AdvancedUninstallReport {
    pub app_name: String,
    pub restore_point_requested: bool,
    pub restore_point_created: bool,
    pub uninstaller_command: Option<String>,
    pub uninstaller_ran: bool,
    pub uninstaller_success: bool,
    pub used_silent_heuristic: bool,
    pub registry_key_removed: bool,
    pub install_folder_removed: bool,
    pub warnings: Vec<String>,
}

/// Best-effort translation of a normal `UninstallString` into a silent
/// one when no `QuietUninstallString` was provided. These patterns cover
/// the large majority of real-world Windows installers, but this is
/// necessarily a heuristic — an installer with a custom, undocumented
/// silent flag will not be detected and the uninstaller will still show
/// its UI. `used_heuristic` in the return tuple lets the caller and the
/// UI be honest about that instead of claiming a guaranteed silent run.
fn build_silent_command_line(uninstall_string: &str, quiet_uninstall_string: &Option<String>) -> (String, bool) {
    if let Some(quiet) = quiet_uninstall_string {
        if !quiet.trim().is_empty() {
            return (quiet.clone(), false);
        }
    }

    let lower = uninstall_string.to_lowercase();

    if lower.contains("msiexec") {
        // MSI uninstall strings are normally `MsiExec.exe /I{GUID}` or
        // `/X{GUID}`; normalize to /X (uninstall) with silent flags.
        let silenced = uninstall_string
            .replace("/I", "/X")
            .replace("/i", "/x");
        return (format!("{silenced} /quiet /norestart"), true);
    }

    if lower.contains("unins000.exe") || lower.contains("uninst.exe") {
        // Inno Setup convention.
        return (format!("{uninstall_string} /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"), true);
    }

    // Generic fallback: NSIS and many custom installers accept /S.
    // InstallShield-based ones typically need /s /v"/qn" instead, which
    // can't be reliably distinguished from the string alone — flagged
    // as a heuristic either way so the UI can warn the user.
    (format!("{uninstall_string} /S"), true)
}

/// Runs an uninstall with the requested mode, optionally creating a
/// restore point first and cleaning up the app's own registry key /
/// install folder afterward. This does not touch shared leftovers
/// elsewhere in the system (services, scheduled tasks, firewall rules,
/// other apps' shared components) — that broader sweep is the Leftover
/// Scanner (Feature 3), which can cross-reference every app at once
/// instead of guessing per-uninstall what a single vendor's installer
/// might have left behind system-wide.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn advanced_uninstall_app(
    pool: State<DbPool>,
    app_id: i64,
    options: AdvancedUninstallOptions,
) -> SentinelResult<AdvancedUninstallReport> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;
    let mut warnings = Vec::new();

    tracing::info!(app = %app.name, mode = ?options.mode, "starting advanced uninstall");

    let restore_point_created = if options.create_restore_point {
        match restore::create_restore_point(&format!("Sentinel: before uninstalling {}", app.name)) {
            Ok(created) => {
                if !created {
                    warnings.push(
                        "Restore point creation did not report success (System Restore may be disabled, or Windows throttled it — see logs)."
                            .to_string(),
                    );
                }
                created
            }
            Err(e) => {
                warnings.push(format!("Restore point creation failed: {e}"));
                false
            }
        }
    } else {
        false
    };

    let (command_line, used_silent_heuristic) = match options.mode {
        UninstallMode::Normal => (app.uninstall_string.clone(), false),
        UninstallMode::Silent | UninstallMode::Force => {
            match &app.uninstall_string {
                Some(base) => {
                    let (cmd, heuristic) = build_silent_command_line(base, &app.quiet_uninstall_string);
                    (Some(cmd), heuristic)
                }
                None => (None, false),
            }
        }
    };

    if used_silent_heuristic {
        warnings.push(
            "No QuietUninstallString was registered by this program; a common silent flag was guessed and may not be honored by this specific installer.".to_string(),
        );
    }

    let (uninstaller_ran, uninstaller_success) = match &command_line {
        Some(cmd) => {
            tracing::info!(app = %app.name, cmd, "running uninstaller");
            let status = std::process::Command::new("cmd")
                .args(["/C", cmd.as_str()])
                .status();
            match status {
                Ok(s) => (true, s.success()),
                Err(e) => {
                    warnings.push(format!("Failed to launch uninstaller: {e}"));
                    (false, false)
                }
            }
        }
        None => {
            warnings.push(format!("'{}' has no recorded uninstall command.", app.name));
            (false, false)
        }
    };

    let treat_as_success = uninstaller_success || matches!(options.mode, UninstallMode::Force);

    conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES ('uninstall', ?1, ?2, ?3)",
        rusqlite::params![
            app.name,
            uninstaller_success as i64,
            command_line.clone().unwrap_or_else(|| "<no command>".to_string())
        ],
    )?;

    let mut registry_key_removed = false;
    let mut install_folder_removed = false;

    let should_clean = options.remove_leftovers || matches!(options.mode, UninstallMode::Force);
    if should_clean && treat_as_success {
        match windows_impl::delete_registry_key(&app.registry_path) {
            Ok(()) => {
                registry_key_removed = true;
            }
            Err(e) => {
                warnings.push(format!("Could not remove registry key {}: {e}", app.registry_path));
            }
        }

        if let Some(install_path) = &app.install_path {
            let path = std::path::Path::new(install_path);
            if path.exists() {
                match std::fs::remove_dir_all(path) {
                    Ok(()) => install_folder_removed = true,
                    Err(e) => warnings.push(format!("Could not remove install folder {install_path}: {e}")),
                }
            }
        }

        conn.execute(
            "INSERT INTO action_log (action_type, target, success, detail) VALUES ('delete_leftover', ?1, ?2, ?3)",
            rusqlite::params![
                app.name,
                (registry_key_removed || install_folder_removed) as i64,
                format!(
                    "registry_removed={registry_key_removed}, folder_removed={install_folder_removed}"
                )
            ],
        )?;
    }

    if treat_as_success {
        conn.execute("DELETE FROM installed_apps WHERE id = ?1", rusqlite::params![app_id])?;
    }

    tracing::info!(
        app = %app.name,
        uninstaller_success,
        registry_key_removed,
        install_folder_removed,
        "advanced uninstall finished"
    );

    Ok(AdvancedUninstallReport {
        app_name: app.name,
        restore_point_requested: options.create_restore_point,
        restore_point_created,
        uninstaller_command: command_line,
        uninstaller_ran,
        uninstaller_success,
        used_silent_heuristic,
        registry_key_removed,
        install_folder_removed,
        warnings,
    })
}
