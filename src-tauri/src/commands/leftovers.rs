use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::State;

use crate::db::DbPool;
use crate::error::SentinelResult;

use super::apps::windows_impl as apps_windows_impl;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct LeftoverItem {
    pub id: i64,
    pub related_app_id: Option<i64>,
    pub category: String,
    pub path: String,
    pub severity: String,
    pub size_bytes: Option<i64>,
    pub discovered_at: String,
}

/// A candidate leftover found during a scan, before it's written to the
/// database and assigned an id.
struct NewLeftover {
    related_app_id: Option<i64>,
    category: &'static str,
    path: String,
    severity: &'static str,
    size_bytes: Option<i64>,
}

/// Folder names that are part of Windows itself or extremely common
/// shared-component containers, never flagged as leftovers even if no
/// currently-installed app claims them by name. Deliberately
/// conservative — a false negative here just means a genuine leftover
/// goes unflagged; a false positive risks someone deleting something
/// load-bearing.
const SAFE_FOLDER_NAMES: &[&str] = &[
    "common files",
    "windows defender",
    "windows defender advanced threat protection",
    "windows mail",
    "windows media player",
    "windows multimedia platform",
    "windows nt",
    "windows photo viewer",
    "windows portable devices",
    "windows security",
    "windowsapps",
    "windowspowershell",
    "internet explorer",
    "modifiablewindowsapps",
    "packagemanagement",
    "microsoft",
    "microsoft.net",
    "microsoft mpi",
    "microsoft office",
    "microsoft shared",
    "microsoft visualstudio",
    "msbuild",
    "reference assemblies",
    "uninstall information",
    "package cache",
    "installshield installation information",
    "temp",
    "temporary internet files",
    "crashdumps",
    "connecteddevicesplatform",
    "packages",
    "microsoft help viewer",
];

fn normalize(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Loose match: true if the folder name and any known app name/publisher
/// clearly refer to the same thing. Exact match, or one contains the
/// other once both are stripped to alphanumerics — enough to catch
/// "Google\Chrome" against app name "Google Chrome" without being so
/// fuzzy it matches unrelated short names.
fn matches_known_name(folder_name: &str, known: &HashSet<String>) -> bool {
    let f = normalize(folder_name);
    if known.contains(&f) {
        return true;
    }
    let f_alnum: String = f.chars().filter(|c| c.is_alphanumeric()).collect();
    if f_alnum.len() < 3 {
        // Too short to fuzzy-match reliably (e.g. "7z", "vc") — treat as
        // known-safe by requiring an exact hit only, already checked above.
        return false;
    }
    known.iter().any(|k| {
        let k_alnum: String = k.chars().filter(|c| c.is_alphanumeric()).collect();
        k_alnum.len() >= 3 && (f_alnum.contains(&k_alnum) || k_alnum.contains(&f_alnum))
    })
}

fn folder_size_bytes(path: &Path) -> i64 {
    walkdir::WalkDir::new(path)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len() as i64)
        .sum()
}

/// Scans a fixed set of well-known "app data" locations for top-level
/// subfolders that don't correspond to any currently-installed program.
/// Intentionally scoped to Program Files / Program Files (x86) /
/// ProgramData / AppData(Local/Roaming/LocalLow) — plain Temp cleanup is
/// handled by the separate Junk Cleaner feature, which targets it with
/// age/pattern rules rather than "does an app own this" heuristics.
///
/// WINDOWS: requires runtime verification — env var resolution and the
/// exact folder set match documented Windows behavior but haven't been
/// exercised against a live filesystem in this sandbox.
fn scan_file_leftovers(known_names: &HashSet<String>) -> Vec<NewLeftover> {
    let mut candidates: Vec<(PathBuf, &'static str)> = Vec::new();

    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push((PathBuf::from(pf), "warning"));
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        candidates.push((PathBuf::from(pf86), "warning"));
    }
    if let Ok(pd) = std::env::var("ProgramData") {
        candidates.push((PathBuf::from(pd), "warning"));
    }
    if let Ok(local) = std::env::var("LocalAppData") {
        candidates.push((PathBuf::from(&local), "safe"));
        // %LocalAppData% is ".../AppData/Local"; LocalLow is its sibling.
        if let Some(appdata) = Path::new(&local).parent() {
            candidates.push((appdata.join("LocalLow"), "safe"));
        }
    }
    if let Ok(roaming) = std::env::var("AppData") {
        candidates.push((PathBuf::from(roaming), "safe"));
    }

    let mut results = Vec::new();

    for (root, severity) in candidates {
        let entries = match std::fs::read_dir(&root) {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!(path = %root.display(), error = %e, "could not read directory during leftover scan");
                continue;
            }
        };

        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let folder_name = match path.file_name().and_then(|n| n.to_str()) {
                Some(n) => n,
                None => continue,
            };

            if SAFE_FOLDER_NAMES.contains(&normalize(folder_name).as_str()) {
                continue;
            }
            if matches_known_name(folder_name, known_names) {
                continue;
            }

            let size = folder_size_bytes(&path);
            results.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: path.to_string_lossy().to_string(),
                severity,
                size_bytes: Some(size),
            });
        }
    }

    results
}

#[cfg(windows)]
mod windows_scan {
    use super::*;
    use winreg::enums::*;
    use winreg::RegKey;

    /// Orphaned `App Paths` registry entries — these register a friendly
    /// name (e.g. `chrome.exe`) that resolves to a full executable path
    /// via `ShellExecute`/`Start-Process`; when the target no longer
    /// exists the entry is dead weight.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn scan_app_paths_leftovers() -> Vec<NewLeftover> {
        let mut results = Vec::new();
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let base = match hklm.open_subkey(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths") {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error = %e, "could not open App Paths key");
                return results;
            }
        };

        for subkey_name in base.enum_keys().filter_map(Result::ok) {
            let subkey = match base.open_subkey(&subkey_name) {
                Ok(k) => k,
                Err(_) => continue,
            };
            let target: Option<String> = subkey.get_value("").ok();
            if let Some(target) = target {
                let cleaned = target.trim().trim_matches('"');
                if !cleaned.is_empty() && !Path::new(cleaned).exists() {
                    results.push(NewLeftover {
                        related_app_id: None,
                        category: "registry",
                        path: format!(
                            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{subkey_name}"
                        ),
                        severity: "warning",
                        size_bytes: None,
                    });
                }
            }
        }

        results
    }

    /// Services whose registered binary no longer exists on disk. NT
    /// namespace paths (`\??\...`) and unexpandable tokens are skipped
    /// rather than guessed at, to avoid false positives on legitimate
    /// kernel-mode drivers this heuristic can't safely resolve.
    ///
    /// WINDOWS: requires runtime verification.
    pub fn scan_orphaned_services() -> Vec<NewLeftover> {
        let mut results = Vec::new();
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let base = match hklm.open_subkey(r"SYSTEM\CurrentControlSet\Services") {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error = %e, "could not open Services key");
                return results;
            }
        };

        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());

        for service_name in base.enum_keys().filter_map(Result::ok) {
            let subkey = match base.open_subkey(&service_name) {
                Ok(k) => k,
                Err(_) => continue,
            };
            let image_path: Option<String> = subkey.get_value("ImagePath").ok();
            let Some(raw) = image_path else { continue };
            let trimmed = raw.trim();

            if trimmed.is_empty() || trimmed.starts_with(r"\??\") {
                continue; // NT namespace path — not safely resolvable here.
            }

            // Strip a leading quoted or unquoted executable token, dropping
            // any trailing arguments.
            let exe_token = if let Some(rest) = trimmed.strip_prefix('"') {
                rest.split('"').next().unwrap_or(rest)
            } else {
                trimmed.split(" -").next().unwrap_or(trimmed).trim()
            };

            let expanded = exe_token
                .replace("\\SystemRoot\\", &format!("{system_root}\\"))
                .replace("%SystemRoot%", &system_root);

            let lower = expanded.to_lowercase();
            if !(lower.ends_with(".exe") || lower.ends_with(".sys") || lower.ends_with(".dll")) {
                continue;
            }

            if !Path::new(&expanded).exists() {
                results.push(NewLeftover {
                    related_app_id: None,
                    category: "service",
                    path: format!(r"HKLM\SYSTEM\CurrentControlSet\Services\{service_name} (image: {expanded})"),
                    severity: "critical",
                    size_bytes: None,
                });
            }
        }

        results
    }
}

#[cfg(not(windows))]
mod windows_scan {
    use super::NewLeftover;

    pub fn scan_app_paths_leftovers() -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn scan_orphaned_services() -> Vec<NewLeftover> {
        Vec::new()
    }
}

/// Flags currently-installed apps whose registered `install_path` no
/// longer exists on disk — the Uninstall registry key is still there,
/// but whatever it points at is gone, which usually means an installer
/// removed its files without cleaning up its own registration.
fn scan_dangling_install_paths(conn: &rusqlite::Connection) -> SentinelResult<Vec<NewLeftover>> {
    let mut stmt = conn.prepare(
        "SELECT id, install_path, registry_path FROM installed_apps WHERE install_path IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;

    let mut results = Vec::new();
    for row in rows {
        let (app_id, install_path, registry_path) = row?;
        if !install_path.is_empty() && !Path::new(&install_path).exists() {
            results.push(NewLeftover {
                related_app_id: Some(app_id),
                category: "registry",
                path: registry_path,
                severity: "warning",
                size_bytes: None,
            });
        }
    }
    Ok(results)
}

fn load_known_app_names(conn: &rusqlite::Connection) -> SentinelResult<HashSet<String>> {
    let mut stmt = conn.prepare("SELECT name, publisher FROM installed_apps")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;

    let mut set = HashSet::new();
    for row in rows {
        let (name, publisher) = row?;
        set.insert(normalize(&name));
        if let Some(p) = publisher {
            set.insert(normalize(&p));
        }
    }
    Ok(set)
}

/// Runs the full leftover sweep across the categories implemented so
/// far (files/folders, orphaned registry entries, orphaned services)
/// and replaces the current set of unresolved leftovers with the fresh
/// results. Categories not yet implemented — scheduled tasks, firewall
/// rules, environment variables, shell extensions, context menu
/// entries, file associations — are intentionally absent rather than
/// faked; the schema already reserves space for them (see
/// `leftover_items.category` in the migration) so this scan can be
/// extended without another migration.
#[tauri::command]
pub fn scan_leftovers(pool: State<DbPool>) -> SentinelResult<Vec<LeftoverItem>> {
    tracing::info!("starting leftover scan");
    let conn = pool.get()?;

    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('leftovers', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    let known_names = load_known_app_names(&conn)?;

    let mut found: Vec<NewLeftover> = Vec::new();
    found.extend(scan_file_leftovers(&known_names));
    found.extend(windows_scan::scan_app_paths_leftovers());
    found.extend(windows_scan::scan_orphaned_services());
    found.extend(scan_dangling_install_paths(&conn)?);

    // Fresh sweep: unresolved leftovers from the previous scan are
    // superseded by this run's results. Already-resolved (deleted) rows
    // are untouched and remain as history in the table / action_log.
    conn.execute("DELETE FROM leftover_items WHERE resolved_at IS NULL", [])?;

    for item in &found {
        conn.execute(
            "INSERT INTO leftover_items (related_app_id, category, path, severity, size_bytes)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![item.related_app_id, item.category, item.path, item.severity, item.size_bytes],
        )?;
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![found.len() as i64, scan_id],
    )?;

    tracing::info!(found = found.len(), "leftover scan complete");
    fetch_leftovers_from_db(&conn)
}

#[tauri::command]
pub fn get_leftovers(pool: State<DbPool>) -> SentinelResult<Vec<LeftoverItem>> {
    let conn = pool.get()?;
    fetch_leftovers_from_db(&conn)
}

fn fetch_leftovers_from_db(conn: &rusqlite::Connection) -> SentinelResult<Vec<LeftoverItem>> {
    let mut stmt = conn.prepare(
        "SELECT id, related_app_id, category, path, severity, size_bytes, discovered_at
         FROM leftover_items
         WHERE resolved_at IS NULL
         ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, path ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(LeftoverItem {
            id: row.get(0)?,
            related_app_id: row.get(1)?,
            category: row.get(2)?,
            path: row.get(3)?,
            severity: row.get(4)?,
            size_bytes: row.get(5)?,
            discovered_at: row.get(6)?,
        })
    })?;

    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct DeleteLeftoversReport {
    pub deleted: i64,
    pub failed: Vec<String>,
}

/// Deletes the given leftover items by id. `files` entries are removed
/// recursively from disk; `registry` and `service` entries have their
/// registry key removed. Every attempt — success or failure — is written
/// to `action_log`, and a row is only marked `resolved_at` once its
/// underlying resource was actually confirmed gone.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn delete_leftover_items(pool: State<DbPool>, ids: Vec<i64>) -> SentinelResult<DeleteLeftoversReport> {
    let conn = pool.get()?;
    let mut deleted = 0i64;
    let mut failed = Vec::new();

    for id in ids {
        let item = conn.query_row(
            "SELECT category, path FROM leftover_items WHERE id = ?1 AND resolved_at IS NULL",
            rusqlite::params![id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        );

        let (category, path) = match item {
            Ok(v) => v,
            Err(_) => {
                failed.push(format!("leftover id {id} not found"));
                continue;
            }
        };

        let result: Result<(), String> = match category.as_str() {
            "files" => std::fs::remove_dir_all(&path).map_err(|e| e.to_string()),
            "registry" => {
                // The App Paths / dangling-install-path scans store a
                // human-readable "HKLM\...\Key" or "HKLM\...(image: ...)"
                // string; only the first token up to a space-parenthesis
                // is a real registry path we can delete.
                let reg_path = path.split(" (").next().unwrap_or(&path);
                apps_windows_impl::delete_registry_key(reg_path).map_err(|e| e.to_string())
            }
            "service" => {
                let reg_path = path.split(" (").next().unwrap_or(&path);
                apps_windows_impl::delete_registry_key(reg_path).map_err(|e| e.to_string())
            }
            other => Err(format!("no delete handler implemented for category '{other}' yet")),
        };

        match result {
            Ok(()) => {
                conn.execute(
                    "UPDATE leftover_items SET resolved_at = datetime('now') WHERE id = ?1",
                    rusqlite::params![id],
                )?;
                conn.execute(
                    "INSERT INTO action_log (action_type, target, success, detail) VALUES ('delete_leftover', ?1, 1, ?2)",
                    rusqlite::params![path, category],
                )?;
                deleted += 1;
            }
            Err(e) => {
                conn.execute(
                    "INSERT INTO action_log (action_type, target, success, detail) VALUES ('delete_leftover', ?1, 0, ?2)",
                    rusqlite::params![path, e],
                )?;
                failed.push(format!("{path}: {e}"));
            }
        }
    }

    tracing::info!(deleted, failed = failed.len(), "leftover deletion batch complete");
    Ok(DeleteLeftoversReport { deleted, failed })
}
