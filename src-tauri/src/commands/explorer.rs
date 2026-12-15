use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use serde::Serialize;
use sysinfo::Disks;
use tauri::State;
use walkdir::WalkDir;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use crate::safety::{
    delete_path_safe, folder_size_bounded, get_setting_bool, is_protected_fs_path, log_action,
};

use super::system::DiskInfo;

const MAX_LISTING_ENTRIES: usize = 5_000;
const MAX_RAW_LISTING_SCAN: usize = 100_000;
const LIST_DIR_SIZE_MAX_ENTRIES: usize = 15_000;
const BATCH_DIR_SIZE_MAX_ENTRIES: usize = 40_000;
const SEARCH_MAX_DEPTH: usize = 6;
const SEARCH_MAX_VISITED: usize = 25_000;
const SEARCH_DEFAULT_RESULTS: usize = 200;
const SEARCH_HARD_CAP: usize = 5_000;
const CLEANUP_MAX_ITEMS_PER_CATEGORY: usize = 2_000;
const CLEANUP_DIR_SIZE_MAX_ENTRIES: usize = 20_000;
const LARGE_FILE_MAX_DEPTH: usize = 4;
const LARGE_FILE_MAX_VISITED_PER_ROOT: usize = 25_000;
const LARGE_FILE_MAX_RESULTS: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct QuickPin {
    pub label: String,
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct ExplorerRoots {
    pub drives: Vec<DiskInfo>,
    pub pins: Vec<QuickPin>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_hidden: bool,
    pub is_system: bool,
    pub size_bytes: u64,
    pub size_calculated: bool,
    pub modified_at: Option<String>,
    pub extension: Option<String>,
    pub item_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct DirectoryListing {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<FsEntry>,
    pub total_size_bytes: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct FolderSizeResult {
    pub path: String,
    pub size_bytes: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct CleanupTarget {
    pub path: String,
    pub name: String,
    pub category_id: String,
    pub size_bytes: u64,
    pub modified_at: Option<String>,
    pub is_dir: bool,
    pub safety_level: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct CleanupCategory {
    pub id: String,
    pub label: String,
    pub description: String,
    pub total_bytes: u64,
    pub item_count: usize,
    pub safety_level: String,
    pub items: Vec<CleanupTarget>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct ExplorerDeleteReport {
    pub deleted: usize,
    pub freed_bytes: u64,
    pub failed: Vec<String>,
    pub moved_to_recycle_bin: bool,
    pub dry_run: bool,
}

// ---------------------------------------------------------------------------
// Path, metadata, and environment helpers
// ---------------------------------------------------------------------------

/// Normalizes a filesystem path string for display and parent traversal.
/// On Windows, keeps drive roots formatted with a trailing backslash (e.g.
/// `C:\`) while trimming trailing separators on subdirectories.
fn normalize_path_str(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    #[cfg(windows)]
    {
        let mut s = trimmed.replace('/', "\\");
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            s = format!(r"\\{rest}");
        } else if let Some(rest) = s.strip_prefix(r"\\?\") {
            s = rest.to_string();
        }

        let is_unc = s.starts_with(r"\\");
        let without_unc = if is_unc { &s[2..] } else { &s[..] };
        let mut collapsed = String::with_capacity(s.len());
        if is_unc {
            collapsed.push_str(r"\\");
        }
        let mut prev_slash = false;
        for ch in without_unc.chars() {
            if ch == '\\' {
                if !prev_slash {
                    collapsed.push(ch);
                }
                prev_slash = true;
            } else {
                collapsed.push(ch);
                prev_slash = false;
            }
        }

        let stripped = collapsed.trim_end_matches('\\');
        let bytes = stripped.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive = (bytes[0] as char).to_ascii_uppercase();
            return format!("{drive}:\\");
        }

        if stripped.is_empty() && is_unc {
            return r"\\".to_string();
        }

        stripped.to_string()
    }

    #[cfg(not(windows))]
    {
        let mut collapsed = String::with_capacity(trimmed.len());
        let mut prev_slash = false;
        for ch in trimmed.chars() {
            if ch == '/' {
                if !prev_slash {
                    collapsed.push(ch);
                }
                prev_slash = true;
            } else {
                collapsed.push(ch);
                prev_slash = false;
            }
        }
        if collapsed == "/" {
            "/".to_string()
        } else {
            collapsed.trim_end_matches('/').to_string()
        }
    }
}

/// Canonical deduplication key for comparing filesystem paths.
fn path_dedup_key(path: &Path) -> String {
    let norm = normalize_path_str(&path.to_string_lossy());
    #[cfg(windows)]
    {
        norm.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        norm
    }
}

fn system_time_to_iso(res: std::io::Result<SystemTime>) -> Option<String> {
    res.ok().map(|st| {
        let dt: DateTime<Utc> = st.into();
        dt.to_rfc3339()
    })
}

fn detect_hidden_system(name: &str, meta: Option<&std::fs::Metadata>) -> (bool, bool) {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;

        let _ = name;
        if let Some(m) = meta {
            let attrs = m.file_attributes();
            return (
                (attrs & FILE_ATTRIBUTE_HIDDEN) != 0,
                (attrs & FILE_ATTRIBUTE_SYSTEM) != 0,
            );
        }
        (false, false)
    }

    #[cfg(not(windows))]
    {
        let _ = meta;
        (name.starts_with('.'), false)
    }
}

fn build_fs_entry(
    entry_path: &Path,
    name: String,
    is_dir: bool,
    is_symlink: bool,
    meta: Option<&std::fs::Metadata>,
    calculate_dir_sizes: bool,
) -> FsEntry {
    let (is_hidden, is_system) = detect_hidden_system(&name, meta);
    let modified_at = meta.and_then(|m| system_time_to_iso(m.modified()));

    let extension = if is_dir {
        None
    } else {
        entry_path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase())
    };

    let (size_bytes, size_calculated, item_count) = if is_dir {
        if calculate_dir_sizes {
            let (sz, _) = folder_size_bounded(entry_path, LIST_DIR_SIZE_MAX_ENTRIES);
            let direct_count = std::fs::read_dir(entry_path)
                .ok()
                .map(|rd| rd.take(50_000).count());
            (sz, true, direct_count)
        } else {
            (0, false, None)
        }
    } else {
        let sz = if is_symlink {
            0
        } else {
            meta.map(|m| m.len()).unwrap_or(0)
        };
        (sz, true, None)
    };

    FsEntry {
        name,
        path: normalize_path_str(&entry_path.to_string_lossy()),
        is_dir,
        is_hidden,
        is_system,
        size_bytes,
        size_calculated,
        modified_at,
        extension,
        item_count,
    }
}

fn sort_fs_entries(entries: &mut [FsEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| b.size_bytes.cmp(&a.size_bytes))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn env_dir(var: &str) -> Option<PathBuf> {
    std::env::var(var)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn user_profile_dir() -> Option<PathBuf> {
    env_dir("USERPROFILE").or_else(dirs::home_dir)
}

fn local_app_data_dir() -> Option<PathBuf> {
    env_dir("LOCALAPPDATA").or_else(dirs::data_local_dir)
}

fn roaming_app_data_dir() -> Option<PathBuf> {
    env_dir("APPDATA").or_else(dirs::data_dir)
}

fn system_root_dir() -> PathBuf {
    env_dir("SystemRoot")
        .or_else(|| env_dir("WINDIR"))
        .unwrap_or_else(|| {
            let sys_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
            PathBuf::from(format!("{sys_drive}\\Windows"))
        })
}

fn user_temp_dir() -> PathBuf {
    env_dir("TEMP")
        .or_else(|| env_dir("TMP"))
        .unwrap_or_else(std::env::temp_dir)
}

// ---------------------------------------------------------------------------
// Explorer Roots & Directory Listing / Search
// ---------------------------------------------------------------------------

/// Returns mounted drives and existing standard Windows Quick Access pins
/// (Desktop, Downloads, Documents, AppData Local/Roaming, Temp, Program Files,
/// ProgramData, and User Profile).
#[tauri::command]
pub fn get_explorer_roots() -> ExplorerRoots {
    tracing::debug!("get_explorer_roots invoked");

    let disks = Disks::new_with_refreshed_list();
    let mut drives: Vec<DiskInfo> = disks
        .list()
        .iter()
        .map(|d| DiskInfo {
            mount_point: normalize_path_str(&d.mount_point().to_string_lossy()),
            volume_name: d.name().to_string_lossy().to_string(),
            file_system: d.file_system().to_string_lossy().to_string(),
            total_bytes: d.total_space(),
            available_bytes: d.available_space(),
            is_removable: d.is_removable(),
        })
        .collect();
    drives.sort_by(|a, b| {
        a.mount_point
            .to_lowercase()
            .cmp(&b.mount_point.to_lowercase())
    });

    let profile = user_profile_dir();
    let candidates: Vec<(&str, &str, Option<PathBuf>)> = vec![
        (
            "Desktop",
            "desktop",
            dirs::desktop_dir().or_else(|| profile.as_ref().map(|p| p.join("Desktop"))),
        ),
        (
            "Downloads",
            "downloads",
            dirs::download_dir().or_else(|| profile.as_ref().map(|p| p.join("Downloads"))),
        ),
        (
            "Documents",
            "documents",
            dirs::document_dir().or_else(|| profile.as_ref().map(|p| p.join("Documents"))),
        ),
        ("AppData Local", "appdata_local", local_app_data_dir()),
        ("AppData Roaming", "appdata_roaming", roaming_app_data_dir()),
        ("User Temp", "temp", Some(user_temp_dir())),
        ("Program Files", "program_files", env_dir("ProgramFiles")),
        ("ProgramData", "program_data", env_dir("ProgramData")),
        ("User Profile", "user_profile", profile),
    ];

    let mut seen = HashSet::new();
    let mut pins = Vec::new();
    for (label, kind, maybe_path) in candidates {
        if let Some(p) = maybe_path {
            if p.exists() && p.is_dir() {
                let norm = normalize_path_str(&p.to_string_lossy());
                let key = path_dedup_key(&p);
                if seen.insert(key) {
                    pins.push(QuickPin {
                        label: label.to_string(),
                        path: norm,
                        kind: kind.to_string(),
                    });
                }
            }
        }
    }

    ExplorerRoots { drives, pins }
}

fn list_directory_with_limit(
    path: &str,
    show_hidden: bool,
    calculate_dir_sizes: bool,
    query: Option<&str>,
    max_entries: usize,
) -> SentinelResult<DirectoryListing> {
    let norm_input = normalize_path_str(path);
    if norm_input.is_empty() {
        return Err(SentinelError::Other(
            "Directory path cannot be empty".to_string(),
        ));
    }

    let candidate = PathBuf::from(&norm_input);
    if !candidate.exists() {
        return Err(SentinelError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("Path does not exist: {norm_input}"),
        )));
    }

    let target_dir = if candidate.is_file() {
        candidate
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or(candidate)
    } else {
        candidate
    };

    let current_path = normalize_path_str(&target_dir.to_string_lossy());
    let parent_path = Path::new(&current_path)
        .parent()
        .map(|p| normalize_path_str(&p.to_string_lossy()))
        .filter(|p| !p.is_empty() && p != &current_path);

    let query_lower = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| q.to_lowercase());

    let read_dir = std::fs::read_dir(&target_dir)?;

    let mut entries = Vec::new();
    let mut truncated = false;

    for (raw_idx, item_res) in read_dir.enumerate() {
        if raw_idx >= MAX_RAW_LISTING_SCAN {
            truncated = true;
            break;
        }

        let entry = match item_res {
            Ok(e) => e,
            Err(err) => {
                tracing::debug!(error = %err, dir = %current_path, "skipping unreadable directory entry");
                continue;
            }
        };

        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(ref q) = query_lower {
            if !name.to_lowercase().contains(q) {
                continue;
            }
        }

        let entry_path = entry.path();
        let ft = entry.file_type().ok();
        let meta = entry
            .metadata()
            .ok()
            .or_else(|| std::fs::symlink_metadata(&entry_path).ok());

        let (is_hidden, is_system) = detect_hidden_system(&name, meta.as_ref());
        if !show_hidden && (is_hidden || is_system) {
            continue;
        }

        if entries.len() >= max_entries {
            truncated = true;
            break;
        }

        let is_symlink = ft.as_ref().map(|t| t.is_symlink()).unwrap_or(false);
        let is_dir = ft
            .as_ref()
            .map(|t| t.is_dir())
            .unwrap_or_else(|| meta.as_ref().map(|m| m.is_dir()).unwrap_or(false));

        entries.push(build_fs_entry(
            &entry_path,
            name,
            is_dir,
            is_symlink,
            meta.as_ref(),
            calculate_dir_sizes,
        ));
    }

    sort_fs_entries(&mut entries);
    let total_size_bytes = entries
        .iter()
        .map(|e| e.size_bytes)
        .fold(0u64, u64::saturating_add);

    Ok(DirectoryListing {
        current_path,
        parent_path,
        entries,
        total_size_bytes,
        truncated,
    })
}

/// Lists a directory's contents. If `path` points to a file, its parent
/// directory is listed instead. Folders sort first, then descending by size
/// and ascending by name.
pub(crate) fn list_directory_sync(
    path: String,
    show_hidden: bool,
    calculate_dir_sizes: bool,
    query: Option<String>,
) -> SentinelResult<DirectoryListing> {
    tracing::debug!(
        path = %path,
        show_hidden,
        calculate_dir_sizes,
        query = ?query,
        "list_directory invoked"
    );
    list_directory_with_limit(
        &path,
        show_hidden,
        calculate_dir_sizes,
        query.as_deref(),
        MAX_LISTING_ENTRIES,
    )
}

#[tauri::command]
pub async fn list_directory(
    path: String,
    show_hidden: bool,
    calculate_dir_sizes: bool,
    query: Option<String>,
) -> SentinelResult<DirectoryListing> {
    crate::error::spawn_blocking_cmd("list_directory", move || {
        list_directory_sync(path, show_hidden, calculate_dir_sizes, query)
    })
    .await
}

/// Computes bounded directory sizes across multiple paths in parallel using
/// `std::thread::scope` with bounded worker concurrency.
pub(crate) fn calculate_folder_sizes_sync(
    paths: Vec<String>,
) -> SentinelResult<Vec<FolderSizeResult>> {
    tracing::debug!(count = paths.len(), "calculate_folder_sizes invoked");
    if paths.is_empty() {
        return Ok(Vec::new());
    }

    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8)
        .min(paths.len());

    let next_idx = AtomicUsize::new(0);
    let collected = Mutex::new(Vec::with_capacity(paths.len()));
    let paths_ref = &paths;

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| {
                let mut local = Vec::new();
                loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= paths_ref.len() {
                        break;
                    }
                    let raw = &paths_ref[idx];
                    let norm = normalize_path_str(raw);
                    let p = Path::new(&norm);
                    let (size_bytes, truncated) = if !norm.is_empty() && p.exists() {
                        folder_size_bounded(p, BATCH_DIR_SIZE_MAX_ENTRIES)
                    } else {
                        (0, false)
                    };
                    local.push((
                        idx,
                        FolderSizeResult {
                            path: raw.clone(),
                            size_bytes,
                            truncated,
                        },
                    ));
                }
                if let Ok(mut guard) = collected.lock() {
                    guard.extend(local);
                }
            });
        }
    });

    let mut items = collected.into_inner().unwrap_or_default();
    items.sort_by_key(|(idx, _)| *idx);
    Ok(items.into_iter().map(|(_, res)| res).collect())
}

#[tauri::command]
pub async fn calculate_folder_sizes(paths: Vec<String>) -> SentinelResult<Vec<FolderSizeResult>> {
    crate::error::spawn_blocking_cmd("calculate_folder_sizes", move || {
        calculate_folder_sizes_sync(paths)
    })
    .await
}

/// Performs a bounded recursive filename/folder-name search inside `root_path`
/// (`follow_links(false)`, `max_depth(6)`, visited cap 25,000).
pub(crate) fn search_directory_sync(
    root_path: String,
    query: String,
    max_results: Option<usize>,
) -> SentinelResult<Vec<FsEntry>> {
    tracing::debug!(root_path = %root_path, query = %query, max_results = ?max_results, "search_directory invoked");

    let query_lower = query.trim().to_lowercase();
    if query_lower.is_empty() {
        return Ok(Vec::new());
    }

    let cap = max_results
        .unwrap_or(SEARCH_DEFAULT_RESULTS)
        .min(SEARCH_HARD_CAP);
    if cap == 0 {
        return Ok(Vec::new());
    }

    let norm_root = normalize_path_str(&root_path);
    if norm_root.is_empty() {
        return Err(SentinelError::Other(
            "Root path cannot be empty".to_string(),
        ));
    }

    let candidate = PathBuf::from(&norm_root);
    if !candidate.exists() {
        return Err(SentinelError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("Root path does not exist: {norm_root}"),
        )));
    }

    let search_root = if candidate.is_file() {
        candidate
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or(candidate)
    } else {
        candidate
    };

    let mut results = Vec::new();
    for (visited, entry_res) in WalkDir::new(&search_root)
        .follow_links(false)
        .max_depth(SEARCH_MAX_DEPTH)
        .min_depth(1)
        .into_iter()
        .enumerate()
    {
        if visited >= SEARCH_MAX_VISITED {
            break;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };

        let name = entry.file_name().to_string_lossy().to_string();
        if !name.to_lowercase().contains(&query_lower) {
            continue;
        }

        let ft = entry.file_type();
        let meta = entry.metadata().ok();
        results.push(build_fs_entry(
            entry.path(),
            name,
            ft.is_dir(),
            ft.is_symlink(),
            meta.as_ref(),
            false,
        ));

        if results.len() >= cap {
            break;
        }
    }

    sort_fs_entries(&mut results);
    Ok(results)
}

#[tauri::command]
pub async fn search_directory(
    root_path: String,
    query: String,
    max_results: Option<usize>,
) -> SentinelResult<Vec<FsEntry>> {
    crate::error::spawn_blocking_cmd("search_directory", move || {
        search_directory_sync(root_path, query, max_results)
    })
    .await
}

/// Opens `path` in Windows File Explorer, selecting the target if it is a file.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn open_in_native_explorer(path: String) -> SentinelResult<()> {
    let norm = normalize_path_str(&path);
    if norm.is_empty() {
        return Err(SentinelError::Other("Path cannot be empty".to_string()));
    }
    let p = Path::new(&norm);
    if !p.exists() {
        return Err(SentinelError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("Path does not exist: {norm}"),
        )));
    }

    #[cfg(windows)]
    {
        tracing::info!(path = %norm, "opening in native explorer");
        let mut cmd = std::process::Command::new("explorer.exe");
        if p.is_file() {
            cmd.arg(format!("/select,{norm}"));
        } else {
            cmd.arg(&norm);
        }
        cmd.spawn().map_err(SentinelError::from)?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        Err(SentinelError::NotImplemented(
            "Native Explorer is only available on Windows".to_string(),
        ))
    }
}

/// Launches or opens a file using the default Windows shell association
/// (`cmd /C start "" "<path>"`).
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn launch_file(path: String) -> SentinelResult<()> {
    let norm = normalize_path_str(&path);
    if norm.is_empty() {
        return Err(SentinelError::Other(
            "File path cannot be empty".to_string(),
        ));
    }
    if norm.contains('"') || norm.contains('\r') || norm.contains('\n') {
        return Err(SentinelError::Other(
            "Invalid characters in file path".to_string(),
        ));
    }

    let p = Path::new(&norm);
    if !p.exists() {
        return Err(SentinelError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("File does not exist: {norm}"),
        )));
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        tracing::info!(path = %norm, "launching file");
        std::process::Command::new("cmd")
            .creation_flags(CREATE_NO_WINDOW)
            .raw_arg(format!("/C start \"\" \"{norm}\""))
            .spawn()
            .map_err(SentinelError::from)?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        Err(SentinelError::NotImplemented(
            "Launching files via Windows shell is only available on Windows".to_string(),
        ))
    }
}

// ---------------------------------------------------------------------------
// Safe Deletion & Audit Logging
// ---------------------------------------------------------------------------

pub(crate) fn delete_paths_with_pool(
    pool: &DbPool,
    paths: Vec<String>,
    use_recycle_bin: Option<bool>,
    dry_run: Option<bool>,
    action_type: &str,
) -> SentinelResult<ExplorerDeleteReport> {
    let conn = pool.get()?;
    let recycle =
        use_recycle_bin.unwrap_or_else(|| get_setting_bool(&conn, "use_recycle_bin", true));
    let is_dry_run = dry_run.unwrap_or_else(|| get_setting_bool(&conn, "dry_run_mode", false));

    let mut seen = HashSet::new();
    let mut deleted: usize = 0;
    let mut freed_bytes: u64 = 0;
    let mut failed: Vec<String> = Vec::new();

    for raw in paths {
        let norm = normalize_path_str(&raw);
        if norm.is_empty() {
            failed.push("empty path".to_string());
            continue;
        }

        let path = Path::new(&norm);
        if !seen.insert(path_dedup_key(path)) {
            continue;
        }

        if is_protected_fs_path(path) {
            let reason = "refused to delete protected system path";
            log_action(&conn, action_type, &norm, false, Some(reason));
            failed.push(format!("{norm}: {reason}"));
            continue;
        }

        if std::fs::symlink_metadata(path).is_err() {
            let reason = "path does not exist";
            log_action(&conn, action_type, &norm, false, Some(reason));
            failed.push(format!("{norm}: {reason}"));
            continue;
        }

        let (bytes, _) = folder_size_bounded(path, 50_000);

        if is_dry_run {
            deleted += 1;
            freed_bytes = freed_bytes.saturating_add(bytes);
            let detail = format!("dry_run; estimated_bytes={bytes}, recycle_bin={recycle}");
            log_action(&conn, action_type, &norm, true, Some(&detail));
            continue;
        }

        match delete_path_safe(path, recycle) {
            Ok(()) => {
                deleted += 1;
                freed_bytes = freed_bytes.saturating_add(bytes);
                let detail = format!("freed_bytes={bytes}, recycle_bin={recycle}");
                log_action(&conn, action_type, &norm, true, Some(&detail));
            }
            Err(err) => {
                let msg = err.to_string();
                log_action(&conn, action_type, &norm, false, Some(&msg));
                failed.push(format!("{norm}: {msg}"));
            }
        }
    }

    tracing::info!(
        action_type,
        deleted,
        freed_bytes,
        failed = failed.len(),
        dry_run = is_dry_run,
        recycle,
        "explorer deletion batch complete"
    );

    Ok(ExplorerDeleteReport {
        deleted,
        freed_bytes,
        failed,
        moved_to_recycle_bin: recycle && cfg!(windows),
        dry_run: is_dry_run,
    })
}

/// Safely deletes selected explorer paths (moving to Recycle Bin or deleting
/// permanently depending on arguments / `app_settings`), rejecting protected
/// OS paths and recording every result in `action_log`.
#[tauri::command]
pub async fn delete_explorer_paths(
    pool: State<'_, DbPool>,
    paths: Vec<String>,
    use_recycle_bin: Option<bool>,
    dry_run: Option<bool>,
) -> SentinelResult<ExplorerDeleteReport> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("delete_explorer_paths", move || {
        delete_paths_with_pool(&pool, paths, use_recycle_bin, dry_run, "delete_explorer")
    })
    .await
}

/// Safely cleans disk cleanup targets, delegating through `delete_path_safe`
/// and `is_protected_fs_path` with `action_type = "cleanup"`.
#[tauri::command]
pub async fn clean_disk_targets(
    pool: State<'_, DbPool>,
    paths: Vec<String>,
    use_recycle_bin: Option<bool>,
    dry_run: Option<bool>,
) -> SentinelResult<ExplorerDeleteReport> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("clean_disk_targets", move || {
        delete_paths_with_pool(&pool, paths, use_recycle_bin, dry_run, "cleanup")
    })
    .await
}

// ---------------------------------------------------------------------------
// Disk Cleanup Scanner
// ---------------------------------------------------------------------------

fn sort_cleanup_targets(items: &mut [CleanupTarget]) {
    items.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn build_cleanup_category(
    id: &str,
    label: &str,
    description: &str,
    safety_level: &str,
    mut items: Vec<CleanupTarget>,
) -> CleanupCategory {
    sort_cleanup_targets(&mut items);
    let total_bytes = items
        .iter()
        .map(|i| i.size_bytes)
        .fold(0u64, u64::saturating_add);
    let item_count = items.len();

    CleanupCategory {
        id: id.to_string(),
        label: label.to_string(),
        description: description.to_string(),
        total_bytes,
        item_count,
        safety_level: safety_level.to_string(),
        items,
    }
}

fn target_from_path(
    path: &Path,
    display_name: String,
    category_id: &str,
    safety_level: &str,
    skip_zero_byte_dirs: bool,
) -> Option<CleanupTarget> {
    if is_protected_fs_path(path) {
        return None;
    }

    let meta = std::fs::symlink_metadata(path).ok()?;
    let is_symlink = meta.file_type().is_symlink();
    if is_symlink {
        return None;
    }

    let is_dir = meta.is_dir();
    let size_bytes = if is_dir {
        let (sz, _) = folder_size_bounded(path, CLEANUP_DIR_SIZE_MAX_ENTRIES);
        if skip_zero_byte_dirs && sz == 0 {
            return None;
        }
        sz
    } else {
        meta.len()
    };

    Some(CleanupTarget {
        path: normalize_path_str(&path.to_string_lossy()),
        name: display_name,
        category_id: category_id.to_string(),
        size_bytes,
        modified_at: system_time_to_iso(meta.modified()),
        is_dir,
        safety_level: safety_level.to_string(),
    })
}

fn collect_top_level_cleanup_targets(
    dir: &Path,
    category_id: &str,
    safety_level: &str,
    max_items: usize,
) -> Vec<CleanupTarget> {
    if !dir.exists() || !dir.is_dir() {
        return Vec::new();
    }

    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut targets = Vec::new();
    for entry in rd.flatten().take(max_items) {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(target) = target_from_path(&p, name, category_id, safety_level, false) {
            targets.push(target);
        }
    }
    targets
}

fn collect_thumbnail_targets_in(dir: &Path) -> Vec<CleanupTarget> {
    if !dir.exists() || !dir.is_dir() {
        return Vec::new();
    }

    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut targets = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if lower.starts_with("thumbcache_") && lower.ends_with(".db") {
            let p = entry.path();
            if p.is_file() {
                if let Some(target) = target_from_path(&p, name, "thumbnail_cache", "safe", false) {
                    targets.push(target);
                }
            }
        }
    }
    targets
}

fn scan_browser_caches_in(local_app_data: &Path) -> Vec<CleanupTarget> {
    let mut targets = Vec::new();
    let chromium_browsers: &[(&str, PathBuf)] = &[
        (
            "Chrome",
            local_app_data
                .join("Google")
                .join("Chrome")
                .join("User Data"),
        ),
        (
            "Edge",
            local_app_data
                .join("Microsoft")
                .join("Edge")
                .join("User Data"),
        ),
        (
            "Brave",
            local_app_data
                .join("BraveSoftware")
                .join("Brave-Browser")
                .join("User Data"),
        ),
    ];

    const CHROMIUM_CACHE_SUBDIRS: &[&str] = &["Cache", "Code Cache", "GPUCache"];

    for (browser_name, user_data_dir) in chromium_browsers {
        if !user_data_dir.exists() || !user_data_dir.is_dir() {
            continue;
        }
        let Ok(profiles) = std::fs::read_dir(user_data_dir) else {
            continue;
        };
        for profile_entry in profiles.flatten() {
            let profile_path = profile_entry.path();
            if !profile_path.is_dir() {
                continue;
            }
            let profile_name = profile_entry.file_name().to_string_lossy().to_string();
            for cache_sub in CHROMIUM_CACHE_SUBDIRS {
                let cache_dir = profile_path.join(cache_sub);
                if cache_dir.exists() && cache_dir.is_dir() {
                    let display = format!("{browser_name} ({profile_name}) — {cache_sub}");
                    if let Some(target) =
                        target_from_path(&cache_dir, display, "browser_cache", "safe", true)
                    {
                        targets.push(target);
                    }
                }
            }
        }
    }

    let firefox_profiles = local_app_data
        .join("Mozilla")
        .join("Firefox")
        .join("Profiles");
    if firefox_profiles.exists() && firefox_profiles.is_dir() {
        if let Ok(profiles) = std::fs::read_dir(&firefox_profiles) {
            for profile_entry in profiles.flatten() {
                let profile_path = profile_entry.path();
                if !profile_path.is_dir() {
                    continue;
                }
                let profile_name = profile_entry.file_name().to_string_lossy().to_string();
                let cache2 = profile_path.join("cache2");
                if cache2.exists() && cache2.is_dir() {
                    let display = format!("Firefox ({profile_name}) — cache2");
                    if let Some(target) =
                        target_from_path(&cache2, display, "browser_cache", "safe", true)
                    {
                        targets.push(target);
                    }
                }
            }
        }
    }

    targets
}

fn scan_large_files_in_roots(
    roots: &[PathBuf],
    min_bytes: u64,
    max_depth: usize,
    max_visited_per_root: usize,
    max_results: usize,
) -> Vec<CleanupTarget> {
    let mut seen_roots = HashSet::new();
    let mut seen_files = HashSet::new();
    let mut items = Vec::new();

    for root in roots {
        if !root.exists() || !root.is_dir() {
            continue;
        }
        if !seen_roots.insert(path_dedup_key(root)) {
            continue;
        }

        for (visited, entry_res) in WalkDir::new(root)
            .follow_links(false)
            .max_depth(max_depth)
            .min_depth(1)
            .into_iter()
            .enumerate()
        {
            if visited >= max_visited_per_root {
                break;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };

            if !entry.file_type().is_file() {
                continue;
            }

            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() < min_bytes {
                continue;
            }

            let p = entry.path();
            if is_protected_fs_path(p) {
                continue;
            }
            if !seen_files.insert(path_dedup_key(p)) {
                continue;
            }

            let name = entry.file_name().to_string_lossy().to_string();
            items.push(CleanupTarget {
                path: normalize_path_str(&p.to_string_lossy()),
                name,
                category_id: "large_files".to_string(),
                size_bytes: meta.len(),
                modified_at: system_time_to_iso(meta.modified()),
                is_dir: false,
                safety_level: "caution".to_string(),
            });
        }
    }

    sort_cleanup_targets(&mut items);
    items.truncate(max_results);
    items
}

/// Scans standard Windows temporary, cache, crash dump, Windows Update,
/// optional developer cache, and large user file categories.
#[tauri::command]
pub async fn scan_disk_cleanup(
    include_dev_caches: Option<bool>,
    min_large_file_mb: Option<u64>,
) -> SentinelResult<Vec<CleanupCategory>> {
    crate::error::spawn_blocking_cmd("scan_disk_cleanup", move || {
        scan_disk_cleanup_sync(include_dev_caches, min_large_file_mb)
    })
    .await
}

pub(crate) fn scan_disk_cleanup_sync(
    include_dev_caches: Option<bool>,
    min_large_file_mb: Option<u64>,
) -> SentinelResult<Vec<CleanupCategory>> {
    let include_dev = include_dev_caches.unwrap_or(false);
    let min_mb = min_large_file_mb.unwrap_or(100);
    tracing::info!(
        include_dev_caches = include_dev,
        min_large_file_mb = min_mb,
        "scan_disk_cleanup started"
    );

    let sys_root = system_root_dir();
    let temp_dir = user_temp_dir();
    let win_temp_dir = sys_root.join("Temp");
    let local_app_data = local_app_data_dir();
    let profile = user_profile_dir();

    let mut categories = Vec::new();

    // 1. user_temp
    let user_temp_items = collect_top_level_cleanup_targets(
        &temp_dir,
        "user_temp",
        "safe",
        CLEANUP_MAX_ITEMS_PER_CATEGORY,
    );
    categories.push(build_cleanup_category(
        "user_temp",
        "User Temporary Files",
        "Temporary files and installer scratch directories in %TEMP%.",
        "safe",
        user_temp_items,
    ));

    // 2. windows_temp (skip duplicate scan if %TEMP% already points here)
    let win_temp_items = if path_dedup_key(&win_temp_dir) != path_dedup_key(&temp_dir) {
        collect_top_level_cleanup_targets(
            &win_temp_dir,
            "windows_temp",
            "safe",
            CLEANUP_MAX_ITEMS_PER_CATEGORY,
        )
    } else {
        Vec::new()
    };
    categories.push(build_cleanup_category(
        "windows_temp",
        "Windows Temporary Files",
        "System temporary files stored in %SystemRoot%\\Temp.",
        "safe",
        win_temp_items,
    ));

    // 3. browser_cache
    let browser_items = local_app_data
        .as_deref()
        .map(scan_browser_caches_in)
        .unwrap_or_default();
    categories.push(build_cleanup_category(
        "browser_cache",
        "Browser Caches",
        "Web, script, and GPU caches for Chrome, Edge, Brave, and Firefox.",
        "safe",
        browser_items,
    ));

    // 4. crash_dumps
    let mut crash_items = Vec::new();
    if let Some(ref local) = local_app_data {
        crash_items.extend(collect_top_level_cleanup_targets(
            &local.join("CrashDumps"),
            "crash_dumps",
            "safe",
            CLEANUP_MAX_ITEMS_PER_CATEGORY,
        ));
    }
    crash_items.extend(collect_top_level_cleanup_targets(
        &sys_root.join("Minidump"),
        "crash_dumps",
        "safe",
        CLEANUP_MAX_ITEMS_PER_CATEGORY,
    ));
    categories.push(build_cleanup_category(
        "crash_dumps",
        "Crash Dumps & Minidumps",
        "Application crash dumps and Windows kernel minidump files.",
        "safe",
        crash_items,
    ));

    // 5. thumbnail_cache
    let thumb_items = local_app_data
        .as_ref()
        .map(|local| {
            collect_thumbnail_targets_in(&local.join("Microsoft").join("Windows").join("Explorer"))
        })
        .unwrap_or_default();
    categories.push(build_cleanup_category(
        "thumbnail_cache",
        "Windows Thumbnail Cache",
        "Explorer thumbnail cache databases (thumbcache_*.db), rebuilt automatically on demand.",
        "safe",
        thumb_items,
    ));

    // 6. windows_update_cache
    let wu_items = collect_top_level_cleanup_targets(
        &sys_root.join("SoftwareDistribution").join("Download"),
        "windows_update_cache",
        "caution",
        CLEANUP_MAX_ITEMS_PER_CATEGORY,
    );
    categories.push(build_cleanup_category(
        "windows_update_cache",
        "Windows Update Download Cache",
        "Downloaded update packages in SoftwareDistribution\\Download. Clear only when updates are not pending.",
        "caution",
        wu_items,
    ));

    // 7. dev_caches (optional)
    if include_dev {
        let mut dev_items = Vec::new();
        let mut dev_candidates: Vec<(&str, PathBuf)> = Vec::new();
        if let Some(ref local) = local_app_data {
            dev_candidates.push(("npm Cache", local.join("npm-cache")));
            dev_candidates.push(("pip Cache", local.join("pip").join("cache")));
            dev_candidates.push(("Yarn Cache", local.join("Yarn").join("Cache")));
        }
        if let Some(ref prof) = profile {
            dev_candidates.push((
                "Cargo Registry Cache",
                prof.join(".cargo").join("registry").join("cache"),
            ));
        }

        for (label, path) in dev_candidates {
            if path.exists() && path.is_dir() {
                if let Some(target) =
                    target_from_path(&path, label.to_string(), "dev_caches", "caution", true)
                {
                    dev_items.push(target);
                }
            }
        }

        categories.push(build_cleanup_category(
            "dev_caches",
            "Developer Package Caches",
            "Local package caches for npm, Cargo, pip, and Yarn. Packages re-download on next build.",
            "caution",
            dev_items,
        ));
    }

    // 8. large_files
    let mut large_roots = Vec::new();
    if let Some(d) = dirs::download_dir().or_else(|| profile.as_ref().map(|p| p.join("Downloads")))
    {
        large_roots.push(d);
    }
    if let Some(d) = dirs::desktop_dir().or_else(|| profile.as_ref().map(|p| p.join("Desktop"))) {
        large_roots.push(d);
    }
    if let Some(d) = dirs::document_dir().or_else(|| profile.as_ref().map(|p| p.join("Documents")))
    {
        large_roots.push(d);
    }
    if let Some(d) = dirs::video_dir().or_else(|| profile.as_ref().map(|p| p.join("Videos"))) {
        large_roots.push(d);
    }

    let min_bytes = min_mb.saturating_mul(1024 * 1024);
    let large_items = scan_large_files_in_roots(
        &large_roots,
        min_bytes,
        LARGE_FILE_MAX_DEPTH,
        LARGE_FILE_MAX_VISITED_PER_ROOT,
        LARGE_FILE_MAX_RESULTS,
    );
    categories.push(build_cleanup_category(
        "large_files",
        "Large User Files",
        &format!("Files >= {min_mb} MB in Downloads, Desktop, Documents, and Videos."),
        "caution",
        large_items,
    ));

    tracing::info!(categories = categories.len(), "scan_disk_cleanup completed");
    Ok(categories)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;
    use crate::safety::set_setting;

    struct TempSandbox {
        path: PathBuf,
    }

    impl TempSandbox {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "sentinel_explorer_test_{label}_{}_{}",
                std::process::id(),
                id
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create test sandbox dir");
            Self { path: dir }
        }
    }

    impl Drop for TempSandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn normalize_path_handles_roots_slashes_and_unc() {
        #[cfg(windows)]
        {
            assert_eq!(normalize_path_str("c:"), r"C:\");
            assert_eq!(normalize_path_str("C:\\"), r"C:\");
            assert_eq!(normalize_path_str("c:/"), r"C:\");
            assert_eq!(normalize_path_str("C:/Users/tanu/"), r"C:\Users\tanu");
            assert_eq!(
                normalize_path_str(r"\\?\C:\Windows\Temp\"),
                r"C:\Windows\Temp"
            );
            assert_eq!(
                normalize_path_str(r"\\server\share\folder\"),
                r"\\server\share\folder"
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(normalize_path_str("/"), "/");
            assert_eq!(normalize_path_str("/tmp/foo/"), "/tmp/foo");
        }
    }

    #[test]
    fn list_directory_sorts_folders_first_then_size_desc_name_asc() {
        let sandbox = TempSandbox::new("list_sorted");
        let dir_small = sandbox.path.join("alpha_dir");
        let dir_large = sandbox.path.join("zeta_dir");
        std::fs::create_dir_all(&dir_small).unwrap();
        std::fs::create_dir_all(&dir_large).unwrap();
        std::fs::write(dir_small.join("a.bin"), vec![1u8; 5]).unwrap();
        std::fs::write(dir_large.join("b.bin"), vec![2u8; 25]).unwrap();
        std::fs::write(dir_large.join("c.bin"), vec![3u8; 10]).unwrap();

        std::fs::write(sandbox.path.join("small.txt"), vec![0u8; 4]).unwrap();
        std::fs::write(sandbox.path.join("big.log"), vec![0u8; 100]).unwrap();
        std::fs::write(sandbox.path.join("also_small.txt"), vec![0u8; 4]).unwrap();

        let listing = list_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            false,
            true,
            None,
        )
        .unwrap();

        assert!(!listing.truncated);
        assert_eq!(listing.entries.len(), 5);
        assert_eq!(listing.total_size_bytes, 5 + 35 + 4 + 100 + 4);
        assert!(listing.parent_path.is_some());

        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "zeta_dir",
                "alpha_dir",
                "big.log",
                "also_small.txt",
                "small.txt"
            ]
        );

        assert!(listing.entries[0].is_dir);
        assert!(listing.entries[0].size_calculated);
        assert_eq!(listing.entries[0].size_bytes, 35);
        assert_eq!(listing.entries[0].item_count, Some(2));
        assert_eq!(listing.entries[2].extension.as_deref(), Some("log"));
    }

    #[test]
    fn list_directory_without_dir_sizes_skips_dir_size_calculation() {
        let sandbox = TempSandbox::new("list_fast");
        std::fs::create_dir_all(sandbox.path.join("beta")).unwrap();
        std::fs::create_dir_all(sandbox.path.join("alpha")).unwrap();
        std::fs::write(sandbox.path.join("alpha").join("inside.txt"), b"12345678").unwrap();
        std::fs::write(sandbox.path.join("file.txt"), b"abcd").unwrap();

        let listing = list_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            false,
            false,
            None,
        )
        .unwrap();

        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "beta", "file.txt"]);
        assert_eq!(listing.entries[0].size_bytes, 0);
        assert!(!listing.entries[0].size_calculated);
        assert_eq!(listing.entries[0].item_count, None);
        assert_eq!(listing.entries[2].size_bytes, 4);
        assert!(listing.entries[2].size_calculated);
    }

    #[test]
    fn list_directory_file_path_lists_parent_and_query_filters_case_insensitively() {
        let sandbox = TempSandbox::new("list_file_parent");
        let file_path = sandbox.path.join("Quarterly_Report.pdf");
        std::fs::write(&file_path, b"pdf-bytes").unwrap();
        std::fs::write(sandbox.path.join("notes.txt"), b"notes").unwrap();
        std::fs::create_dir_all(sandbox.path.join("Report_Archive")).unwrap();

        let listing = list_directory_sync(
            file_path.to_string_lossy().to_string(),
            false,
            false,
            Some("rEpOrT".to_string()),
        )
        .unwrap();

        assert_eq!(
            listing.current_path,
            normalize_path_str(&sandbox.path.to_string_lossy())
        );
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["Report_Archive", "Quarterly_Report.pdf"]);
    }

    #[test]
    fn list_directory_truncates_when_limit_exceeded() {
        let sandbox = TempSandbox::new("list_truncate");
        for i in 0..6 {
            std::fs::write(sandbox.path.join(format!("item_{i}.txt")), b"x").unwrap();
        }

        let listing =
            list_directory_with_limit(&sandbox.path.to_string_lossy(), false, false, None, 4)
                .unwrap();

        assert!(listing.truncated);
        assert_eq!(listing.entries.len(), 4);
    }

    #[test]
    fn list_directory_respects_show_hidden_flag() {
        let sandbox = TempSandbox::new("list_hidden");
        let visible = sandbox.path.join("visible.txt");
        std::fs::write(&visible, b"ok").unwrap();

        #[cfg(windows)]
        let hidden_path = {
            let p = sandbox.path.join("secret.txt");
            std::fs::write(&p, b"hidden").unwrap();
            let status = std::process::Command::new("attrib")
                .arg("+H")
                .arg(&p)
                .status()
                .expect("run attrib +H");
            assert!(status.success());
            p
        };

        #[cfg(not(windows))]
        let hidden_path = {
            let p = sandbox.path.join(".secret");
            std::fs::write(&p, b"hidden").unwrap();
            p
        };

        let without_hidden = list_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            false,
            false,
            None,
        )
        .unwrap();
        assert_eq!(without_hidden.entries.len(), 1);
        assert_eq!(without_hidden.entries[0].name, "visible.txt");

        let with_hidden = list_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            true,
            false,
            None,
        )
        .unwrap();
        assert_eq!(with_hidden.entries.len(), 2);
        let hidden_entry = with_hidden
            .entries
            .iter()
            .find(|e| e.path == normalize_path_str(&hidden_path.to_string_lossy()))
            .expect("hidden entry present when show_hidden is true");
        assert!(hidden_entry.is_hidden);

        #[cfg(windows)]
        let _ = std::process::Command::new("attrib")
            .arg("-H")
            .arg(&hidden_path)
            .status();
    }

    #[test]
    fn calculate_folder_sizes_computes_multiple_dirs_and_handles_missing() {
        let sandbox = TempSandbox::new("calc_sizes");
        let d1 = sandbox.path.join("dir_one");
        let d2 = sandbox.path.join("dir_two");
        let missing = sandbox.path.join("does_not_exist");
        std::fs::create_dir_all(d1.join("sub")).unwrap();
        std::fs::create_dir_all(&d2).unwrap();
        std::fs::write(d1.join("sub").join("a.bin"), vec![1u8; 40]).unwrap();
        std::fs::write(d2.join("b.bin"), vec![2u8; 15]).unwrap();

        let results = calculate_folder_sizes_sync(vec![
            d1.to_string_lossy().to_string(),
            missing.to_string_lossy().to_string(),
            d2.to_string_lossy().to_string(),
        ])
        .unwrap();

        assert_eq!(results.len(), 3);
        assert_eq!(results[0].size_bytes, 40);
        assert!(!results[0].truncated);
        assert_eq!(results[1].size_bytes, 0);
        assert!(!results[1].truncated);
        assert_eq!(results[2].size_bytes, 15);
        assert!(!results[2].truncated);
    }

    #[test]
    fn search_directory_respects_depth_query_and_max_results() {
        let sandbox = TempSandbox::new("search_dir");
        // Depth 1..5 -> files at depth 3 and 6 (within max_depth=6), plus depth 7 (excluded)
        let d2 = sandbox.path.join("l1").join("l2");
        let d5 = d2.join("l3").join("l4").join("l5");
        let d6 = d5.join("l6");
        std::fs::create_dir_all(&d6).unwrap();

        std::fs::write(d2.join("Target_Alpha.txt"), b"aa").unwrap();
        std::fs::write(d5.join("Target_Beta.txt"), b"bbb").unwrap();
        std::fs::write(d6.join("Target_TooDeep.txt"), b"cccc").unwrap();
        std::fs::write(d2.join("unrelated.txt"), b"zzz").unwrap();

        let hits = search_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            "target".to_string(),
            None,
        )
        .unwrap();
        let names: Vec<&str> = hits.iter().map(|h| h.name.as_str()).collect();
        assert!(names.contains(&"Target_Alpha.txt"));
        assert!(names.contains(&"Target_Beta.txt"));
        assert!(!names.contains(&"Target_TooDeep.txt"));
        assert!(!names.contains(&"unrelated.txt"));

        let capped = search_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            "target".to_string(),
            Some(1),
        )
        .unwrap();
        assert_eq!(capped.len(), 1);

        let empty = search_directory_sync(
            sandbox.path.to_string_lossy().to_string(),
            "   ".to_string(),
            None,
        )
        .unwrap();
        assert!(empty.is_empty());
    }

    #[test]
    fn delete_paths_supports_dry_run_protected_rejection_and_actual_deletion() {
        let sandbox = TempSandbox::new("delete_paths");
        let db_path = sandbox.path.join("sentinel_test.db");
        let pool = init_pool_at(&db_path).expect("init sqlite pool");

        let file_a = sandbox.path.join("junk_a.txt");
        let dir_b = sandbox.path.join("junk_dir");
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::write(&file_a, vec![1u8; 12]).unwrap();
        std::fs::write(dir_b.join("nested.bin"), vec![2u8; 7]).unwrap();

        #[cfg(windows)]
        let protected = r"C:\Windows\System32".to_string();
        #[cfg(not(windows))]
        let protected = "/".to_string();

        let missing = sandbox
            .path
            .join("missing.txt")
            .to_string_lossy()
            .to_string();

        // 1. Dry-run leaves valid files untouched while counting bytes & rejecting protected/missing.
        let dry_report = delete_paths_with_pool(
            &pool,
            vec![
                file_a.to_string_lossy().to_string(),
                dir_b.to_string_lossy().to_string(),
                protected.clone(),
                missing,
            ],
            Some(false),
            Some(true),
            "delete_explorer",
        )
        .unwrap();

        assert!(dry_report.dry_run);
        assert_eq!(dry_report.deleted, 2);
        assert_eq!(dry_report.freed_bytes, 19);
        assert_eq!(dry_report.failed.len(), 2);
        assert!(file_a.exists());
        assert!(dir_b.exists());

        // 2. Falls back to `dry_run_mode` setting in SQLite when `dry_run` is None.
        {
            let conn = pool.get().unwrap();
            set_setting(&conn, "dry_run_mode", "true").unwrap();
        }
        let settings_dry_report = delete_paths_with_pool(
            &pool,
            vec![file_a.to_string_lossy().to_string()],
            None,
            None,
            "delete_explorer",
        )
        .unwrap();
        assert!(settings_dry_report.dry_run);
        assert!(file_a.exists());

        // 3. Actual deletion removes valid paths, blocks protected path, and records audit logs.
        let real_report = delete_paths_with_pool(
            &pool,
            vec![
                file_a.to_string_lossy().to_string(),
                dir_b.to_string_lossy().to_string(),
                protected,
            ],
            Some(false),
            Some(false),
            "cleanup",
        )
        .unwrap();

        assert!(!real_report.dry_run);
        assert!(!real_report.moved_to_recycle_bin);
        assert_eq!(real_report.deleted, 2);
        assert_eq!(real_report.freed_bytes, 19);
        assert_eq!(real_report.failed.len(), 1);
        assert!(!file_a.exists());
        assert!(!dir_b.exists());

        let conn = pool.get().unwrap();
        let cleanup_success_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE action_type = 'cleanup' AND success = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let cleanup_fail_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE action_type = 'cleanup' AND success = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cleanup_success_count, 2);
        assert_eq!(cleanup_fail_count, 1);
    }

    #[test]
    fn cleanup_helpers_scan_temp_thumbnails_browsers_and_large_files() {
        let sandbox = TempSandbox::new("cleanup_helpers");

        // Temp folder items
        let temp_root = sandbox.path.join("temp");
        std::fs::create_dir_all(temp_root.join("stale_dir")).unwrap();
        std::fs::write(temp_root.join("stale_dir").join("a.tmp"), vec![1u8; 20]).unwrap();
        std::fs::write(temp_root.join("orphan.tmp"), vec![2u8; 8]).unwrap();
        let temp_targets = collect_top_level_cleanup_targets(&temp_root, "user_temp", "safe", 100);
        let temp_cat =
            build_cleanup_category("user_temp", "User Temp", "desc", "safe", temp_targets);
        assert_eq!(temp_cat.item_count, 2);
        assert_eq!(temp_cat.total_bytes, 28);
        assert_eq!(temp_cat.items[0].name, "stale_dir");

        // Thumbnail cache files
        let explorer_dir = sandbox.path.join("Explorer");
        std::fs::create_dir_all(&explorer_dir).unwrap();
        std::fs::write(explorer_dir.join("thumbcache_256.db"), vec![0u8; 32]).unwrap();
        std::fs::write(explorer_dir.join("thumbcache_32.db"), vec![0u8; 16]).unwrap();
        std::fs::write(explorer_dir.join("iconcache_32.db"), vec![0u8; 64]).unwrap();
        let thumbs = collect_thumbnail_targets_in(&explorer_dir);
        assert_eq!(thumbs.len(), 2);
        assert!(thumbs.iter().all(|t| t.name.starts_with("thumbcache_")));

        // Browser caches (Chrome + Firefox)
        let local = sandbox.path.join("LocalAppData");
        let chrome_cache = local
            .join("Google")
            .join("Chrome")
            .join("User Data")
            .join("Default")
            .join("Cache");
        let chrome_gpu = local
            .join("Google")
            .join("Chrome")
            .join("User Data")
            .join("Default")
            .join("GPUCache");
        let ff_cache = local
            .join("Mozilla")
            .join("Firefox")
            .join("Profiles")
            .join("user.default-release")
            .join("cache2");
        std::fs::create_dir_all(&chrome_cache).unwrap();
        std::fs::create_dir_all(&chrome_gpu).unwrap();
        std::fs::create_dir_all(&ff_cache).unwrap();
        std::fs::write(chrome_cache.join("data_0"), vec![7u8; 50]).unwrap();
        std::fs::write(ff_cache.join("index"), vec![8u8; 25]).unwrap();
        let browser_targets = scan_browser_caches_in(&local);
        assert_eq!(browser_targets.len(), 2); // GPUCache is empty (0 bytes) so skipped

        // Large files with depth & size threshold
        let dl = sandbox.path.join("Downloads");
        let deep = dl.join("a").join("b").join("c").join("d");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(dl.join("small.zip"), vec![0u8; 50]).unwrap();
        std::fs::write(dl.join("iso_image.iso"), vec![0u8; 200]).unwrap();
        std::fs::write(dl.join("a").join("video.mp4"), vec![0u8; 350]).unwrap();
        std::fs::write(deep.join("too_deep.bin"), vec![0u8; 900]).unwrap();

        let large =
            scan_large_files_in_roots(&[dl.clone(), dl], 150, LARGE_FILE_MAX_DEPTH, 1_000, 50);
        assert_eq!(large.len(), 2);
        assert_eq!(large[0].name, "video.mp4");
        assert_eq!(large[0].size_bytes, 350);
        assert_eq!(large[1].name, "iso_image.iso");
        assert_eq!(large[1].size_bytes, 200);
    }

    #[test]
    fn get_explorer_roots_returns_existing_pins() {
        let roots = get_explorer_roots();
        for pin in &roots.pins {
            let p = Path::new(&pin.path);
            assert!(p.exists() && p.is_dir(), "pin should exist: {}", pin.path);
        }
    }
}
