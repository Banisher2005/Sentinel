use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::State;

use crate::db::DbPool;
use crate::error::SentinelResult;
use crate::safety;

const MAX_BOUNDED_SIZE_ENTRIES: usize = 15_000;
const STALE_TEMP_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct LeftoverItem {
    pub id: i64,
    pub related_app_id: Option<i64>,
    pub category: String,
    pub path: String,
    pub severity: String,
    pub size_bytes: Option<i64>,
    pub detail: Option<String>,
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
    detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct DeleteLeftoversReport {
    pub deleted: i64,
    pub failed: Vec<String>,
    pub backup_files: Vec<String>,
    pub moved_to_recycle_bin: bool,
    pub dry_run: bool,
}

/// Folder names that are part of Windows itself, Sentinel's own storage, or
/// extremely common shared-component containers, never flagged as leftovers
/// even if no currently-installed app claims them by name.
const SAFE_FOLDER_NAMES: &[&str] = &[
    "common files",
    "windows",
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
    "sentinel",
    "application data",
    "history",
    "usoprivate",
    "usoshared",
];

/// Additional internal/OS temp directory names never flagged as stale app caches.
const SAFE_TEMP_FOLDER_NAMES: &[&str] = &[
    "low",
    "diagnostics",
    "elevateddiagnostics",
    "msdtadmin",
    "fontcache",
    "clr_optimization",
    "chocolatey",
    "winhttp",
    "acrord32_sbx",
];

/// Conservative allowlist of system/runtime/Sentinel keys directly under
/// `HKCU\Software` that are never flagged as orphaned vendor keys.
#[cfg_attr(not(windows), allow(dead_code))]
const SAFE_HKCU_SOFTWARE_KEYS: &[&str] = &[
    "microsoft",
    "windows",
    "classes",
    "policies",
    "registeredapplications",
    "appdatalow",
    "clients",
    "odbc",
    "inetstp",
    "wow6432node",
    "sentinel",
    "internet explorer",
    "sysinternals",
    "dotnet",
    "khronos",
    "vulkan",
    "opengl",
    "directx",
    "wine",
    "gnu",
    "imsi",
    "intel",
    "amd",
    "nvidia",
    "realtek",
    "qualcomm",
    "broadcom",
    "synaptics",
    "python",
    "rust",
    "nodejs",
    "git",
    "cmake",
    "llvm",
];

/// Generic corporate/installer words filtered when building targeted app
/// match tokens so words like "software" or "updater" never trigger false positives.
const GENERIC_APP_STOP_WORDS: &[&str] = &[
    "microsoft",
    "windows",
    "corporation",
    "corp",
    "company",
    "limited",
    "software",
    "systems",
    "solutions",
    "technologies",
    "technology",
    "interactive",
    "entertainment",
    "international",
    "foundation",
    "installer",
    "setup",
    "install",
    "updater",
    "update",
    "edition",
    "version",
    "program",
    "programs",
    "application",
    "applications",
    "client",
    "server",
    "desktop",
    "helper",
    "service",
    "services",
    "runtime",
    "driver",
    "drivers",
    "data",
    "core",
    "tool",
    "tools",
    "file",
    "files",
    "user",
    "users",
    "local",
    "cache",
    "temp",
    "logs",
    "common",
    "shared",
    "plus",
    "free",
    "home",
    "64bit",
    "32bit",
    "game",
    "games",
    "launcher",
    "player",
    "viewer",
    "editor",
    "studio",
    "studios",
    "labs",
    "media",
    "cloud",
    "code",
    "note",
    "notes",
    "line",
    "mail",
    "work",
    "play",
    "view",
    "sync",
    "link",
    "pack",
    "lite",
    "mini",
    "open",
    "auto",
    "fast",
    "easy",
    "smart",
    "dark",
    "blue",
    "test",
    "demo",
    "online",
];

const IGNORED_PATH_SEGMENTS: &[&str] = &[
    "users",
    "public",
    "program files",
    "program files (x86)",
    "programdata",
    "appdata",
    "local",
    "roaming",
    "locallow",
    "downloads",
    "desktop",
    "documents",
    "programs",
    "portable",
    "windows",
    "system32",
    "syswow64",
    "bin",
    "bin64",
    "x64",
    "x86",
    "win64",
    "win32",
    "release",
    "app",
    "live",
    "client",
];

fn normalize(name: &str) -> String {
    name.trim().to_lowercase()
}

fn alnum_lower(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Splits strings on non-alphanumeric delimiters and CamelCase boundaries
/// (e.g., `"RiotGames"` -> `["riot", "games"]`, `"Riot Client"` -> `["riot", "client"]`).
fn split_brand_words(phrase: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;

    for ch in phrase.chars() {
        if !ch.is_alphanumeric() {
            if !cur.is_empty() {
                words.push(cur.to_ascii_lowercase());
                cur.clear();
            }
            prev_lower = false;
            continue;
        }
        if prev_lower && ch.is_uppercase() && !cur.is_empty() {
            words.push(cur.to_ascii_lowercase());
            cur.clear();
        }
        prev_lower = ch.is_lowercase();
        cur.push(ch);
    }
    if !cur.is_empty() {
        words.push(cur.to_ascii_lowercase());
    }
    words
}

/// Cross-referenced index of installed, downloaded, shortcut-backed, and
/// running software so active apps (e.g. Riot Client -> Riot Games folders)
/// are never misclassified as uninstalled leftovers.
#[derive(Default)]
struct KnownSoftwareIndex {
    names: HashSet<String>,
    brand_tokens: HashSet<String>,
    active_paths: Vec<String>,
}

impl KnownSoftwareIndex {
    fn add_label(&mut self, raw: &str) {
        let norm = normalize(raw);
        if norm.is_empty() {
            return;
        }
        self.names.insert(norm);

        for word in split_brand_words(raw) {
            if word.len() >= 4
                && !GENERIC_APP_STOP_WORDS.contains(&word.as_str())
                && !word.chars().all(|c| c.is_ascii_digit())
            {
                self.brand_tokens.insert(word);
            }
        }
    }

    fn add_path(&mut self, raw_path: &str) {
        let cleaned = expand_env_vars(raw_path.trim().trim_matches('"').trim())
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        if cleaned.is_empty() {
            return;
        }
        let lower = cleaned.to_lowercase();
        if !self.active_paths.contains(&lower) {
            self.active_paths.push(lower);
        }

        let p = Path::new(&cleaned);
        let dir_for_segments = if p.extension().is_some() {
            p.parent().unwrap_or(p)
        } else {
            p
        };
        for comp in dir_for_segments.components() {
            if let std::path::Component::Normal(seg) = comp {
                if let Some(s) = seg.to_str() {
                    let s_norm = normalize(s);
                    if s_norm.len() >= 3
                        && !IGNORED_PATH_SEGMENTS.contains(&s_norm.as_str())
                        && !SAFE_FOLDER_NAMES.contains(&s_norm.as_str())
                    {
                        self.add_label(s);
                    }
                }
            }
        }
    }

    fn add_app(
        &mut self,
        name: &str,
        publisher: Option<&str>,
        install_path: Option<&str>,
        executable_path: Option<&str>,
    ) {
        self.add_label(name);
        if let Some(p) = publisher {
            self.add_label(p);
        }
        if let Some(inst) = install_path {
            self.add_path(inst);
        }
        if let Some(exe) = executable_path {
            self.add_path(exe);
        }
    }

    fn is_empty(&self) -> bool {
        self.names.is_empty() && self.active_paths.is_empty()
    }

    fn matches_name(&self, candidate_name: &str) -> bool {
        if matches_known_name(candidate_name, &self.names) {
            return true;
        }
        split_brand_words(candidate_name)
            .into_iter()
            .any(|w| w.len() >= 4 && self.brand_tokens.contains(&w))
    }

    fn covers_directory(&self, dir_path: &Path) -> bool {
        let dir_norm = dir_path
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase();
        if dir_norm.is_empty() {
            return false;
        }
        let dir_prefix = format!("{dir_norm}\\");
        self.active_paths.iter().any(|active| {
            *active == dir_norm
                || active.starts_with(&dir_prefix)
                || dir_norm.starts_with(&format!("{active}\\"))
        })
    }

    #[cfg(test)]
    fn from_names(names: &HashSet<String>) -> Self {
        let mut idx = Self::default();
        for name in names {
            idx.add_label(name);
        }
        idx
    }
}

/// Loose match: true if the folder/key name and any known app name/publisher
/// clearly refer to the same thing. Exact match, or one contains the
/// other once both are stripped to alphanumerics — enough to catch
/// "Google\Chrome" against app name "Google Chrome" without being so
/// fuzzy it matches unrelated short names.
fn matches_known_name(folder_name: &str, known: &HashSet<String>) -> bool {
    let f = normalize(folder_name);
    if known.contains(&f) {
        return true;
    }
    let f_alnum = alnum_lower(&f);
    if f_alnum.len() < 3 {
        // Too short to fuzzy-match reliably (e.g. "7z", "vc") — treat as
        // requiring an exact hit only, already checked above.
        return false;
    }
    known.iter().any(|k| {
        let k_alnum = alnum_lower(k);
        k_alnum.len() >= 3 && (f_alnum.contains(&k_alnum) || k_alnum.contains(&f_alnum))
    })
}

/// Expands Windows-style `%ENV_VAR%` tokens using the current process environment.
fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if !var_name.is_empty() && !var_name.contains('\\') && !var_name.contains('/') {
                if let Ok(val) = std::env::var(var_name) {
                    out.push_str(&val);
                    rest = &after_start[end + 1..];
                    continue;
                }
            }
            out.push('%');
            rest = after_start;
        } else {
            out.push('%');
            rest = after_start;
            break;
        }
    }
    out.push_str(rest);
    out
}

/// Returns `true` for absolute local paths that can safely be checked with
/// `Path::exists()` without risking SMB/UNC network timeouts or false-positive
/// CWD-relative lookups.
fn is_checkable_local_path(p: &str) -> bool {
    if p.is_empty() {
        return false;
    }
    if p.starts_with(r"\\") && !p.starts_with(r"\\?\") {
        return false;
    }
    Path::new(p).is_absolute()
}

fn find_ascii_ext_boundary(s: &str, exts: &[&[u8]]) -> Option<usize> {
    let bytes = s.as_bytes();
    for (i, _) in bytes.iter().enumerate() {
        for ext in exts {
            let end = i + ext.len();
            if end <= bytes.len() && bytes[i..end].eq_ignore_ascii_case(ext) {
                let boundary_ok =
                    end == bytes.len() || bytes[end].is_ascii_whitespace() || bytes[end] == b',';
                if boundary_ok {
                    return Some(end);
                }
            }
        }
    }
    None
}

fn extract_exe_token(expanded: &str) -> Option<String> {
    let trimmed = expanded.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('"') {
        let inner = trimmed.trim_start_matches('"');
        let end = inner.find('"').unwrap_or(inner.len());
        let candidate = inner[..end].trim();
        return if candidate.is_empty() {
            None
        } else {
            Some(candidate.to_string())
        };
    }

    if let Some(end) = find_ascii_ext_boundary(trimmed, &[b".exe", b".sys", b".dll"]) {
        return Some(trimmed[..end].trim().to_string());
    }

    Some(trimmed.to_string())
}

#[cfg_attr(not(windows), allow(dead_code))]
fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn ends_with_any_ext_ci(s: &str, exts: &[&str]) -> bool {
    let lower = s.to_ascii_lowercase();
    exts.iter().any(|ext| lower.ends_with(ext))
}

/// Resolves a Windows service `ImagePath` string into a concrete local binary
/// path when possible, returning `None` for NT namespace paths (`\??\...`),
/// non-binary commands, or unresolvable bare filenames.
#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_service_image_path(raw: &str, system_root: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with(r"\??\") {
        return None;
    }

    let extracted = extract_exe_token(trimmed)?;
    let mut expanded = expand_env_vars(&extracted);
    let clean_sys_root = system_root.trim_end_matches('\\');

    if starts_with_ignore_ascii_case(&expanded, r"\SystemRoot\") {
        expanded = format!("{clean_sys_root}\\{}", &expanded[r"\SystemRoot\".len()..]);
    } else if starts_with_ignore_ascii_case(&expanded, r"system32\")
        || starts_with_ignore_ascii_case(&expanded, r"syswow64\")
    {
        expanded = format!("{clean_sys_root}\\{expanded}");
    } else if starts_with_ignore_ascii_case(&expanded, r"drivers\") {
        expanded = format!("{clean_sys_root}\\System32\\{expanded}");
    }

    if !ends_with_any_ext_ci(&expanded, &[".exe", ".sys", ".dll"]) {
        return None;
    }

    if !is_checkable_local_path(&expanded) {
        return None;
    }

    Some(expanded)
}

fn bounded_size_i64(path: &Path) -> (i64, bool) {
    let (bytes, truncated) = safety::folder_size_bounded(path, MAX_BOUNDED_SIZE_ENTRIES);
    (i64::try_from(bytes).unwrap_or(i64::MAX), truncated)
}

fn deduplicate_paths_ci(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let key = p
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if !key.is_empty() && seen.insert(key) {
            out.push(p);
        }
    }
    out
}

fn collect_app_data_roots() -> Vec<(PathBuf, &'static str)> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |path: PathBuf, severity: &'static str| {
        let key = path
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if !key.is_empty() && seen.insert(key) {
            candidates.push((path, severity));
        }
    };

    if let Ok(pf) = std::env::var("ProgramFiles") {
        push_unique(PathBuf::from(pf), "warning");
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        push_unique(PathBuf::from(pf86), "warning");
    }
    if let Ok(pd) = std::env::var("ProgramData") {
        push_unique(PathBuf::from(pd), "warning");
    }
    if let Ok(local) = std::env::var("LocalAppData") {
        let local_path = PathBuf::from(&local);
        if let Some(appdata) = local_path.parent() {
            push_unique(appdata.join("LocalLow"), "safe");
        }
        push_unique(local_path, "safe");
    }
    if let Ok(roaming) = std::env::var("AppData") {
        push_unique(PathBuf::from(roaming), "safe");
    }

    candidates
}

fn collect_temp_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for var in ["TEMP", "TMP"] {
        if let Ok(val) = std::env::var(var) {
            if !val.trim().is_empty() {
                roots.push(PathBuf::from(val));
            }
        }
    }
    if let Ok(sys_root) = std::env::var("SystemRoot") {
        if !sys_root.trim().is_empty() {
            roots.push(PathBuf::from(sys_root).join("Temp"));
        }
    } else if cfg!(windows) {
        roots.push(PathBuf::from(r"C:\Windows\Temp"));
    }
    deduplicate_paths_ci(roots)
}

fn collect_shortcut_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();

    if let Some(desktop) = dirs::desktop_dir() {
        roots.push(desktop);
    } else if let Ok(profile) = std::env::var("USERPROFILE") {
        roots.push(PathBuf::from(profile).join("Desktop"));
    }

    if let Ok(public_dir) = std::env::var("PUBLIC") {
        roots.push(PathBuf::from(public_dir).join("Desktop"));
    } else if cfg!(windows) {
        roots.push(PathBuf::from(r"C:\Users\Public\Desktop"));
    }

    if let Ok(appdata) = std::env::var("AppData") {
        roots.push(PathBuf::from(appdata).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    if let Ok(program_data) = std::env::var("ProgramData") {
        roots.push(PathBuf::from(program_data).join(r"Microsoft\Windows\Start Menu\Programs"));
    }

    deduplicate_paths_ci(roots)
}

/// Scans the given `(root_dir, severity)` pairs for top-level subfolders
/// that do not correspond to any currently-installed app or protected OS folder.
fn scan_dirs_for_unmatched(
    roots: &[(PathBuf, &'static str)],
    known: &KnownSoftwareIndex,
) -> Vec<NewLeftover> {
    let mut results = Vec::new();

    for (root, severity) in roots {
        let entries = match std::fs::read_dir(root) {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!(path = %root.display(), error = %e, "could not read directory during leftover scan");
                continue;
            }
        };

        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_dir() || safety::is_protected_fs_path(&path) {
                continue;
            }
            let Some(folder_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };

            if SAFE_FOLDER_NAMES.contains(&normalize(folder_name).as_str()) {
                continue;
            }
            if known.covers_directory(&path) || known.matches_name(folder_name) {
                continue;
            }

            let (size, truncated) = bounded_size_i64(&path);
            let detail = if truncated {
                format!(
                    "Unmatched folder '{folder_name}' (size estimate truncated at 15,000 entries)"
                )
            } else {
                format!("Unmatched folder '{folder_name}'")
            };

            results.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: path.to_string_lossy().to_string(),
                severity,
                size_bytes: Some(size),
                detail: Some(detail),
            });
        }
    }

    results
}

/// Heuristic to distinguish plausible app cache directories (e.g. `"OldAppCache"`)
/// from ephemeral installer/browser scratch directories (e.g. `"{GUID}"`,
/// `"scoped_dir1234"`, `"tmpAB12.tmp"`).
fn is_plausible_app_cache_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.starts_with('{') || trimmed.starts_with('.') {
        return false;
    }

    let lower = trimmed.to_lowercase();
    if SAFE_FOLDER_NAMES.contains(&lower.as_str())
        || SAFE_TEMP_FOLDER_NAMES.contains(&lower.as_str())
    {
        return false;
    }

    const TRANSIENT_PREFIXES: &[&str] = &[
        "tmp",
        "temp",
        "scoped_dir",
        "is-",
        "ns",
        "msi",
        "cargo",
        "rust",
        "pip-",
        "npm-",
        "yarn-",
        "vcredist",
        "chocolatey",
    ];
    if TRANSIENT_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return false;
    }
    if lower.ends_with(".tmp") {
        return false;
    }

    // Must contain at least 4 alphanumeric characters and start with a letter,
    // and not look like a pure hex/hash blob.
    let alnum_count = trimmed.chars().filter(|c| c.is_alphanumeric()).count();
    let starts_with_alpha = trimmed.chars().next().is_some_and(char::is_alphabetic);
    let is_hex_blob = alnum_count >= 8
        && trimmed
            .chars()
            .filter(|c| c.is_alphanumeric())
            .all(|c| c.is_ascii_hexdigit());

    starts_with_alpha && alnum_count >= 4 && !is_hex_blob
}

/// Scans temporary directories for stale cache folders (> `max_age` old or
/// matching non-installed app names).
fn scan_temp_dirs_for_stale(
    roots: &[PathBuf],
    known: &KnownSoftwareIndex,
    max_age: Duration,
) -> Vec<NewLeftover> {
    let mut results = Vec::new();
    let now = SystemTime::now();

    for root in roots {
        let entries = match std::fs::read_dir(root) {
            Ok(e) => e,
            Err(e) => {
                tracing::debug!(path = %root.display(), error = %e, "skipping unreadable temp directory");
                continue;
            }
        };

        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_dir() || safety::is_protected_fs_path(&path) {
                continue;
            }
            let Some(folder_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let norm = normalize(folder_name);
            if SAFE_FOLDER_NAMES.contains(&norm.as_str())
                || SAFE_TEMP_FOLDER_NAMES.contains(&norm.as_str())
            {
                continue;
            }

            let is_older_than_max_age = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|mtime| now.duration_since(mtime).ok())
                .is_some_and(|age| age >= max_age);

            let is_non_installed_app_cache = !known.is_empty()
                && !known.matches_name(folder_name)
                && is_plausible_app_cache_name(folder_name);

            if !is_older_than_max_age && !is_non_installed_app_cache {
                continue;
            }

            let (size, _) = bounded_size_i64(&path);
            let detail = if is_older_than_max_age {
                "Stale temporary cache folder (>24h old)".to_string()
            } else {
                format!("Temporary cache folder matching non-installed app '{folder_name}'")
            };

            results.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: path.to_string_lossy().to_string(),
                severity: "safe",
                size_bytes: Some(size),
                detail: Some(detail),
            });
        }
    }

    results
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ResolvedShortcut {
    shortcut_path: String,
    target_path: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawScheduledTask {
    task_path: String,
    task_name: String,
    execute: String,
    #[serde(default)]
    arguments: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_json_array_or_single<T: DeserializeOwned>(raw: &str) -> Result<Vec<T>, serde_json::Error> {
    let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed)?;
    match val {
        serde_json::Value::Null => Ok(Vec::new()),
        serde_json::Value::Array(_) => serde_json::from_value(val),
        serde_json::Value::Object(_) => Ok(vec![serde_json::from_value(val)?]),
        _ => Ok(Vec::new()),
    }
}

fn collect_lnk_files(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut lnk_files = Vec::new();
    for root in roots {
        if !root.exists() {
            continue;
        }
        for entry in walkdir::WalkDir::new(root)
            .follow_links(false)
            .max_depth(6)
            .into_iter()
            .filter_map(Result::ok)
        {
            let path = entry.path();
            if path.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
            {
                lnk_files.push(path.to_path_buf());
            }
        }
    }
    lnk_files
}

fn filter_broken_shortcuts(resolved: Vec<ResolvedShortcut>) -> Vec<NewLeftover> {
    let mut results = Vec::new();
    for item in resolved {
        let shortcut = item.shortcut_path.trim();
        let target_raw = item.target_path.trim().trim_matches('"').trim();
        if shortcut.is_empty() || target_raw.is_empty() {
            continue;
        }
        let target = expand_env_vars(target_raw);
        if !is_checkable_local_path(&target) {
            continue;
        }
        let shortcut_path = Path::new(shortcut);
        if safety::is_protected_fs_path(shortcut_path) {
            continue;
        }
        if !Path::new(&target).exists() {
            let size = std::fs::metadata(shortcut_path)
                .ok()
                .map(|m| i64::try_from(m.len()).unwrap_or(i64::MAX));
            results.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: shortcut.to_string(),
                severity: "safe",
                size_bytes: size,
                detail: Some(format!("Broken shortcut -> {target}")),
            });
        }
    }
    results
}

#[cfg(test)]
fn scan_broken_shortcuts_in_roots(roots: &[PathBuf]) -> Vec<NewLeftover> {
    let lnk_files = collect_lnk_files(roots);
    if lnk_files.is_empty() {
        return Vec::new();
    }
    let resolved = windows_scan::resolve_shortcuts_batch(&lnk_files);
    filter_broken_shortcuts(resolved)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn build_full_task_path(task_path: &str, task_name: &str) -> String {
    let tp = task_path.trim();
    let tn = task_name.trim().trim_start_matches('\\');
    if tp.is_empty() || tp == "\\" {
        format!("\\{tn}")
    } else if tp.ends_with('\\') {
        format!("{tp}{tn}")
    } else {
        format!("{tp}\\{tn}")
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn filter_broken_scheduled_tasks(tasks: Vec<RawScheduledTask>) -> Vec<NewLeftover> {
    let mut results = Vec::new();
    for task in tasks {
        let full_task_path = build_full_task_path(&task.task_path, &task.task_name);
        if full_task_path.to_lowercase().starts_with(r"\microsoft\") {
            continue;
        }
        let raw_exec = task.execute.trim().trim_matches('"').trim();
        if raw_exec.is_empty() {
            continue;
        }
        let expanded = expand_env_vars(raw_exec);
        let exe_candidate = extract_exe_token(&expanded).unwrap_or(expanded);
        let exe_clean = exe_candidate.trim().trim_matches('"').trim();
        if !is_checkable_local_path(exe_clean) {
            continue;
        }
        if !Path::new(exe_clean).exists() {
            let detail = if task.arguments.trim().is_empty() {
                format!("Scheduled task executable missing on disk: {exe_clean}")
            } else {
                format!(
                    "Scheduled task executable missing on disk: {exe_clean} (args: {})",
                    task.arguments.trim()
                )
            };
            results.push(NewLeftover {
                related_app_id: None,
                category: "scheduled_task",
                path: full_task_path,
                severity: "warning",
                size_bytes: None,
                detail: Some(detail),
            });
        }
    }
    results
}

fn scan_file_leftovers_with_shortcuts(
    known: &KnownSoftwareIndex,
    resolved_shortcuts: &[ResolvedShortcut],
) -> Vec<NewLeftover> {
    let mut results = Vec::new();
    let app_roots = collect_app_data_roots();
    results.extend(scan_dirs_for_unmatched(&app_roots, known));

    let temp_roots = collect_temp_roots();
    results.extend(scan_temp_dirs_for_stale(&temp_roots, known, STALE_TEMP_AGE));

    results.extend(filter_broken_shortcuts(resolved_shortcuts.to_vec()));

    results
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_hkcu_software_allowlisted(subkey_name: &str) -> bool {
    let norm = normalize(subkey_name);
    SAFE_HKCU_SOFTWARE_KEYS.contains(&norm.as_str())
}

#[cfg(windows)]
mod windows_scan {
    use super::*;
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use winreg::enums::*;
    use winreg::{RegKey, HKEY};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Batch-resolves `.lnk` files via `WScript.Shell` COM in a single hidden
    /// PowerShell invocation, reading JSON paths from stdin so arbitrary path
    /// lengths and Unicode/special characters are handled safely.
    pub fn resolve_shortcuts_batch(lnk_paths: &[PathBuf]) -> Vec<ResolvedShortcut> {
        if lnk_paths.is_empty() {
            return Vec::new();
        }
        let path_strings: Vec<String> = lnk_paths
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        let Ok(payload) = serde_json::to_string(&path_strings) else {
            return Vec::new();
        };

        const SCRIPT: &str = r#"
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$raw = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($raw)) { '[]'; exit 0 }
$paths = $raw | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
$out = @()
foreach ($p in @($paths)) {
    try {
        $sc = $sh.CreateShortcut([string]$p)
        $out += [PSCustomObject]@{
            ShortcutPath = [string]$p
            TargetPath   = [string]$sc.TargetPath
        }
    } catch {}
}
ConvertTo-Json -InputObject @($out) -Compress
"#;

        let mut child = match Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                SCRIPT,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(error = %e, "failed to spawn PowerShell for shortcut resolution");
                return Vec::new();
            }
        };

        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = stdin.write_all(payload.as_bytes()) {
                tracing::warn!(error = %e, "failed writing shortcut batch to PowerShell stdin");
            }
        }

        let output = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(error = %e, "failed waiting for shortcut resolution PowerShell");
                return Vec::new();
            }
        };

        if !output.status.success() {
            tracing::warn!(
                code = ?output.status.code(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "PowerShell shortcut resolution exited with error"
            );
            return Vec::new();
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        match parse_json_array_or_single::<ResolvedShortcut>(&stdout) {
            Ok(parsed) => parsed,
            Err(e) => {
                tracing::warn!(error = %e, "failed to parse PowerShell shortcut JSON output");
                Vec::new()
            }
        }
    }

    /// Queries non-Microsoft scheduled tasks via `Get-ScheduledTask` and flags
    /// tasks whose action executable path is local and missing on disk.
    pub fn scan_scheduled_task_leftovers() -> Vec<NewLeftover> {
        const SCRIPT: &str = r#"
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$tasks = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    $_.TaskPath -notlike '\Microsoft\*' -and ([string]$_.Author -notmatch 'Microsoft')
}
$out = @()
foreach ($t in $tasks) {
    foreach ($a in @($t.Actions)) {
        if ($a.Execute) {
            $out += [PSCustomObject]@{
                TaskPath  = [string]$t.TaskPath
                TaskName  = [string]$t.TaskName
                Execute   = [string]$a.Execute
                Arguments = [string]$a.Arguments
            }
        }
    }
}
ConvertTo-Json -InputObject @($out) -Compress
"#;

        let output = match Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                SCRIPT,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(error = %e, "failed to query scheduled tasks via PowerShell");
                return Vec::new();
            }
        };

        if !output.status.success() {
            tracing::warn!(
                code = ?output.status.code(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "Get-ScheduledTask PowerShell command failed"
            );
            return Vec::new();
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        match parse_json_array_or_single::<RawScheduledTask>(&stdout) {
            Ok(tasks) => filter_broken_scheduled_tasks(tasks),
            Err(e) => {
                tracing::warn!(error = %e, "failed to parse Get-ScheduledTask JSON output");
                Vec::new()
            }
        }
    }

    /// Orphaned `App Paths` registry entries in HKLM & HKCU whose target
    /// executable no longer exists on disk.
    pub fn scan_app_paths_leftovers() -> Vec<NewLeftover> {
        let mut results = Vec::new();
        let roots = [
            (
                HKEY_LOCAL_MACHINE,
                "HKLM",
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            ),
            (
                HKEY_CURRENT_USER,
                "HKCU",
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            ),
        ];

        for (hive, hive_label, rel_path) in roots {
            let root = RegKey::predef(hive);
            let Ok(base) = root.open_subkey(rel_path) else {
                continue;
            };

            for subkey_name in base.enum_keys().filter_map(Result::ok) {
                let Ok(subkey) = base.open_subkey(&subkey_name) else {
                    continue;
                };
                let Ok(raw_target) = subkey.get_value::<String, _>("") else {
                    continue;
                };
                let cleaned = expand_env_vars(raw_target.trim().trim_matches('"').trim());
                if cleaned.is_empty() {
                    continue;
                }

                let mut candidate = extract_exe_token(&cleaned).unwrap_or(cleaned);
                if !candidate.contains('\\') && !candidate.contains('/') && !candidate.contains(':')
                {
                    if let Ok(path_dir) = subkey.get_value::<String, _>("Path") {
                        if let Some(first_dir) =
                            path_dir.split(';').map(str::trim).find(|d| !d.is_empty())
                        {
                            let dir_expanded = expand_env_vars(first_dir.trim_matches('"').trim());
                            candidate = Path::new(&dir_expanded)
                                .join(&candidate)
                                .to_string_lossy()
                                .to_string();
                        }
                    }
                }

                if !is_checkable_local_path(&candidate) {
                    continue;
                }

                let reg_path = format!(r"{hive_label}\{rel_path}\{subkey_name}");
                if safety::is_protected_registry_path(&reg_path) {
                    continue;
                }

                if !Path::new(&candidate).exists() {
                    results.push(NewLeftover {
                        related_app_id: None,
                        category: "registry",
                        path: reg_path,
                        severity: "warning",
                        size_bytes: None,
                        detail: Some(format!(
                            "Orphaned App Paths executable missing: {candidate}"
                        )),
                    });
                }
            }
        }

        results
    }

    /// Scans direct subkeys under `HKCU\Software` for empty or orphaned
    /// third-party vendor keys that do not match any installed app and are not
    /// in Sentinel's conservative system allowlist.
    pub fn scan_hkcu_software_leftovers(known: &KnownSoftwareIndex) -> Vec<NewLeftover> {
        let mut results = Vec::new();
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let base = match hkcu.open_subkey("Software") {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error = %e, "could not open HKCU\\Software");
                return results;
            }
        };

        for subkey_name in base.enum_keys().filter_map(Result::ok) {
            if is_hkcu_software_allowlisted(&subkey_name) {
                continue;
            }
            if known.matches_name(&subkey_name) {
                continue;
            }

            let full_path = format!(r"HKCU\Software\{subkey_name}");
            if safety::is_protected_registry_path(&full_path) {
                continue;
            }

            let Ok(subkey) = base.open_subkey(&subkey_name) else {
                continue;
            };

            let is_empty =
                subkey.enum_keys().next().is_none() && subkey.enum_values().next().is_none();

            if is_empty {
                results.push(NewLeftover {
                    related_app_id: None,
                    category: "registry",
                    path: full_path,
                    severity: "safe",
                    size_bytes: None,
                    detail: Some(format!(
                        "Empty registry key under HKCU\\Software ('{subkey_name}')"
                    )),
                });
            } else if !known.is_empty() && alnum_lower(&subkey_name).len() >= 3 {
                results.push(NewLeftover {
                    related_app_id: None,
                    category: "registry",
                    path: full_path,
                    severity: "warning",
                    size_bytes: None,
                    detail: Some(format!(
                        "Orphaned vendor registry key under HKCU\\Software (no installed app matches '{subkey_name}')"
                    )),
                });
            }
        }

        results
    }

    /// Services whose registered binary no longer exists on disk.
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
            let Ok(subkey) = base.open_subkey(&service_name) else {
                continue;
            };
            let Ok(raw_image) = subkey.get_value::<String, _>("ImagePath") else {
                continue;
            };
            let Some(resolved) = resolve_service_image_path(&raw_image, &system_root) else {
                continue;
            };

            let reg_path = format!(r"HKLM\SYSTEM\CurrentControlSet\Services\{service_name}");
            if safety::is_protected_registry_path(&reg_path) {
                continue;
            }

            if !Path::new(&resolved).exists() {
                results.push(NewLeftover {
                    related_app_id: None,
                    category: "service",
                    path: reg_path,
                    severity: "critical",
                    size_bytes: None,
                    detail: Some(format!("Service binary missing on disk: {resolved}")),
                });
            }
        }

        results
    }

    /// Searches registry hives (`HKCU\Software`, `HKLM\SOFTWARE`, `WOW6432Node`,
    /// and `App Paths`) for keys matching an uninstalled app's tokens.
    pub fn scan_registry_leftovers_for_app(
        app_tokens: &[String],
        pub_tokens: &[String],
        publisher_shared: bool,
        install_path: Option<&str>,
    ) -> Vec<NewLeftover> {
        let mut results = Vec::new();
        let software_roots: &[(HKEY, &str, &str)] = &[
            (HKEY_CURRENT_USER, "HKCU", "Software"),
            (HKEY_LOCAL_MACHINE, "HKLM", "SOFTWARE"),
            (HKEY_LOCAL_MACHINE, "HKLM", r"SOFTWARE\WOW6432Node"),
        ];

        for &(hive, hive_label, base_rel) in software_roots {
            let root = RegKey::predef(hive);
            let Ok(base) = root.open_subkey(base_rel) else {
                continue;
            };

            for subkey_name in base.enum_keys().filter_map(Result::ok) {
                if is_hkcu_software_allowlisted(&subkey_name) {
                    continue;
                }
                let full_path = format!(r"{hive_label}\{base_rel}\{subkey_name}");
                if safety::is_protected_registry_path(&full_path) {
                    continue;
                }

                if name_matches_tokens(&subkey_name, app_tokens) {
                    results.push(NewLeftover {
                        related_app_id: None,
                        category: "registry",
                        path: full_path,
                        severity: "warning",
                        size_bytes: None,
                        detail: None,
                    });
                } else if !pub_tokens.is_empty() && name_matches_tokens(&subkey_name, pub_tokens) {
                    if !publisher_shared {
                        results.push(NewLeftover {
                            related_app_id: None,
                            category: "registry",
                            path: full_path,
                            severity: "warning",
                            size_bytes: None,
                            detail: None,
                        });
                    } else if let Ok(vendor_key) = base.open_subkey(&subkey_name) {
                        for child_name in vendor_key.enum_keys().filter_map(Result::ok) {
                            let child_full = format!(r"{full_path}\{child_name}");
                            if !safety::is_protected_registry_path(&child_full)
                                && name_matches_tokens(&child_name, app_tokens)
                            {
                                results.push(NewLeftover {
                                    related_app_id: None,
                                    category: "registry",
                                    path: child_full,
                                    severity: "warning",
                                    size_bytes: None,
                                    detail: None,
                                });
                            }
                        }
                    }
                }
            }
        }

        // Also check App Paths matching the app name or pointing inside install_path
        let app_paths_roots: &[(HKEY, &str, &str)] = &[
            (
                HKEY_LOCAL_MACHINE,
                "HKLM",
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            ),
            (
                HKEY_CURRENT_USER,
                "HKCU",
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            ),
        ];
        let norm_install = install_path
            .map(|p| {
                p.trim()
                    .replace('/', "\\")
                    .trim_end_matches('\\')
                    .to_lowercase()
            })
            .filter(|p| !p.is_empty());

        for &(hive, hive_label, rel) in app_paths_roots {
            let root = RegKey::predef(hive);
            let Ok(base) = root.open_subkey(rel) else {
                continue;
            };
            for subkey_name in base.enum_keys().filter_map(Result::ok) {
                let stem = Path::new(&subkey_name)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&subkey_name);
                let full_path = format!(r"{hive_label}\{rel}\{subkey_name}");
                if safety::is_protected_registry_path(&full_path) {
                    continue;
                }

                let mut matched = name_matches_tokens(stem, app_tokens);
                if !matched {
                    if let (Some(inst), Ok(subkey)) =
                        (&norm_install, base.open_subkey(&subkey_name))
                    {
                        if let Ok(raw_target) = subkey.get_value::<String, _>("") {
                            let cleaned =
                                expand_env_vars(raw_target.trim().trim_matches('"').trim())
                                    .replace('/', "\\")
                                    .to_lowercase();
                            if cleaned == *inst || cleaned.starts_with(&format!("{inst}\\")) {
                                matched = true;
                            }
                        }
                    }
                }

                if matched {
                    results.push(NewLeftover {
                        related_app_id: None,
                        category: "registry",
                        path: full_path,
                        severity: "warning",
                        size_bytes: None,
                        detail: None,
                    });
                }
            }
        }

        results
    }

    pub fn registry_key_exists(full_path: &str) -> bool {
        let Some((hive_label, rest)) = full_path.split_once('\\') else {
            return false;
        };
        let root = match hive_label.to_uppercase().as_str() {
            "HKLM" | "HKEY_LOCAL_MACHINE" => RegKey::predef(HKEY_LOCAL_MACHINE),
            "HKCU" | "HKEY_CURRENT_USER" => RegKey::predef(HKEY_CURRENT_USER),
            "HKCR" | "HKEY_CLASSES_ROOT" => RegKey::predef(HKEY_CLASSES_ROOT),
            "HKU" | "HKEY_USERS" => RegKey::predef(HKEY_USERS),
            _ => return false,
        };
        root.open_subkey(rest).is_ok()
    }

    pub fn query_scheduled_task_exists(task_path: &str) -> Result<(), String> {
        let output = Command::new("schtasks.exe")
            .args(["/Query", "/TN", task_path])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("failed to invoke schtasks.exe: {e}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let msg = if !err.is_empty() { err } else { out };
            Err(if msg.is_empty() {
                format!("scheduled task '{task_path}' not found")
            } else {
                msg
            })
        }
    }

    pub fn delete_scheduled_task(task_path: &str) -> Result<(), String> {
        let output = Command::new("schtasks.exe")
            .args(["/Delete", "/TN", task_path, "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("failed to invoke schtasks.exe: {e}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let msg = if !err.is_empty() { err } else { out };
            Err(if msg.is_empty() {
                format!(
                    "schtasks.exe /Delete exited with code {:?}",
                    output.status.code()
                )
            } else {
                msg
            })
        }
    }
}

#[cfg(not(windows))]
mod windows_scan {
    use super::*;

    pub fn resolve_shortcuts_batch(_lnk_paths: &[PathBuf]) -> Vec<ResolvedShortcut> {
        Vec::new()
    }

    pub fn scan_scheduled_task_leftovers() -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn scan_app_paths_leftovers() -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn scan_hkcu_software_leftovers(_known: &KnownSoftwareIndex) -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn scan_orphaned_services() -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn scan_registry_leftovers_for_app(
        _app_tokens: &[String],
        _pub_tokens: &[String],
        _publisher_shared: bool,
        _install_path: Option<&str>,
    ) -> Vec<NewLeftover> {
        Vec::new()
    }

    pub fn registry_key_exists(_full_path: &str) -> bool {
        false
    }

    pub fn query_scheduled_task_exists(_task_path: &str) -> Result<(), String> {
        Err("scheduled task inspection is only available on Windows".to_string())
    }

    pub fn delete_scheduled_task(_task_path: &str) -> Result<(), String> {
        Err("scheduled task deletion is only available on Windows".to_string())
    }
}

/// Flags currently-installed apps whose registered `install_path` no
/// longer exists on disk.
fn scan_dangling_install_paths(conn: &rusqlite::Connection) -> SentinelResult<Vec<NewLeftover>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, install_path, registry_path FROM installed_apps WHERE install_path IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;

    let mut results = Vec::new();
    for row in rows {
        let (app_id, app_name, install_path, registry_path) = row?;
        let cleaned = expand_env_vars(install_path.trim().trim_matches('"').trim());
        if !is_checkable_local_path(&cleaned) || safety::is_protected_registry_path(&registry_path)
        {
            continue;
        }
        if !Path::new(&cleaned).exists() {
            results.push(NewLeftover {
                related_app_id: Some(app_id),
                category: "registry",
                path: registry_path,
                severity: "warning",
                size_bytes: None,
                detail: Some(format!(
                    "Registered install path for '{app_name}' no longer exists: {cleaned}"
                )),
            });
        }
    }
    Ok(results)
}

fn build_known_software_index(
    conn: &rusqlite::Connection,
    resolved_shortcuts: &[ResolvedShortcut],
) -> SentinelResult<KnownSoftwareIndex> {
    let mut index = KnownSoftwareIndex::default();

    // 1. Persisted installed_apps (Registry, MSI, Store, WinGet, Portable)
    let mut stmt =
        conn.prepare("SELECT name, publisher, install_path, executable_path FROM installed_apps")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    for row in rows {
        let (name, publisher, install_path, exe_path) = row?;
        index.add_app(
            &name,
            publisher.as_deref(),
            install_path.as_deref(),
            exe_path.as_deref(),
        );
    }

    // 2. Fast live Registry + Portable app signals so newly installed or
    //    downloaded software is recognized even before Installed Apps is re-scanned.
    for (name, publisher, install_path, exe_path) in super::apps::collect_fast_live_app_signals() {
        index.add_app(
            &name,
            publisher.as_deref(),
            install_path.as_deref(),
            exe_path.as_deref(),
        );
    }

    // 3. Valid existing Desktop / Start Menu shortcuts
    for sc in resolved_shortcuts {
        let target_raw = sc.target_path.trim().trim_matches('"').trim();
        if target_raw.is_empty() {
            continue;
        }
        let target = expand_env_vars(target_raw);
        if is_checkable_local_path(&target) && Path::new(&target).exists() {
            if let Some(stem) = Path::new(&sc.shortcut_path)
                .file_stem()
                .and_then(|s| s.to_str())
            {
                index.add_label(stem);
            }
            index.add_path(&target);
        }
    }

    // 4. Currently running processes on the host
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All);
    for proc_info in sys.processes().values() {
        let proc_name = proc_info.name().to_string_lossy();
        let stem = Path::new(proc_name.as_ref())
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(proc_name.as_ref());
        index.add_label(stem);
        if let Some(exe) = proc_info.exe() {
            index.add_path(&exe.to_string_lossy());
        }
    }

    Ok(index)
}

fn deduplicate_new_leftovers(items: Vec<NewLeftover>) -> Vec<NewLeftover> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let key = format!("{}\0{}", item.category, item.path.to_lowercase());
        if seen.insert(key) {
            out.push(item);
        }
    }
    out
}

/// Runs the full leftover & cache sweep across files/folders, temp caches,
/// broken `.lnk` shortcuts, registry entries (`App Paths`, dangling install
/// paths, empty/orphaned `HKCU\Software` vendor keys), orphaned services, and
/// broken non-Microsoft scheduled tasks.
#[tauri::command]
pub async fn scan_leftovers(pool: State<'_, DbPool>) -> SentinelResult<Vec<LeftoverItem>> {
    tracing::info!("starting leftover scan");
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("scan_leftovers", move || {
        let conn = pool.get()?;
        scan_leftovers_conn(&conn)
    })
    .await
}

pub(crate) fn scan_leftovers_conn(
    conn: &rusqlite::Connection,
) -> SentinelResult<Vec<LeftoverItem>> {
    // Ensure installed_apps is populated before sweeping for leftovers so
    // first-run users never get active programs flagged as unmatched folders.
    let cached_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM installed_apps", [], |r| r.get(0))
        .unwrap_or(0);
    if cached_count == 0 {
        tracing::info!("installed_apps cache empty; running app discovery before leftover sweep");
        if let Err(err) = super::apps::scan_installed_apps_with_sources(
            conn,
            super::apps::collect_all_system_apps,
        ) {
            tracing::warn!(error = %err, "pre-leftover app scan failed; continuing with live signals");
        }
    }

    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('leftovers', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    let shortcut_roots = collect_shortcut_roots();
    let lnk_files = collect_lnk_files(&shortcut_roots);
    let resolved_shortcuts = windows_scan::resolve_shortcuts_batch(&lnk_files);

    let known = build_known_software_index(conn, &resolved_shortcuts)?;

    let mut found: Vec<NewLeftover> = Vec::new();
    found.extend(scan_file_leftovers_with_shortcuts(
        &known,
        &resolved_shortcuts,
    ));
    found.extend(windows_scan::scan_app_paths_leftovers());
    found.extend(windows_scan::scan_hkcu_software_leftovers(&known));
    found.extend(windows_scan::scan_orphaned_services());
    found.extend(windows_scan::scan_scheduled_task_leftovers());
    found.extend(scan_dangling_install_paths(conn)?);

    let found = deduplicate_new_leftovers(found);

    // Fresh sweep: unresolved leftovers from the previous scan are superseded by
    // this run's results. Already-resolved rows remain as history.
    conn.execute("DELETE FROM leftover_items WHERE resolved_at IS NULL", [])?;

    for item in &found {
        conn.execute(
            "INSERT INTO leftover_items (related_app_id, category, path, severity, size_bytes, detail)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                item.related_app_id,
                item.category,
                item.path,
                item.severity,
                item.size_bytes,
                item.detail,
            ],
        )?;
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![found.len() as i64, scan_id],
    )?;

    tracing::info!(found = found.len(), "leftover scan complete");
    fetch_leftovers_from_db(conn)
}

// ---------------------------------------------------------------------
// Targeted per-app leftover scan
// ---------------------------------------------------------------------

fn extract_tokens_from_phrase(phrase: &str, out: &mut Vec<String>) {
    let joined = alnum_lower(phrase);
    if joined.len() >= 4 && !GENERIC_APP_STOP_WORDS.contains(&joined.as_str()) {
        out.push(joined);
    }

    for word in phrase.split(|c: char| !c.is_alphanumeric()) {
        let token = word.to_ascii_lowercase();
        if token.len() >= 4 && !GENERIC_APP_STOP_WORDS.contains(&token.as_str()) {
            out.push(token);
        }
    }
}

fn extract_app_match_tokens(
    app_name: &str,
    publisher: Option<&str>,
    install_path: Option<&str>,
) -> (Vec<String>, Vec<String>) {
    let mut app_tokens = Vec::new();
    extract_tokens_from_phrase(app_name, &mut app_tokens);

    if let Some(inst) = install_path {
        let cleaned = expand_env_vars(inst.trim().trim_matches('"').trim());
        if let Some(leaf) = Path::new(&cleaned).file_name().and_then(|n| n.to_str()) {
            let norm_leaf = normalize(leaf);
            if !SAFE_FOLDER_NAMES.contains(&norm_leaf.as_str()) {
                extract_tokens_from_phrase(leaf, &mut app_tokens);
            }
        }
    }

    let mut seen_app = HashSet::new();
    app_tokens.retain(|t| seen_app.insert(t.clone()));

    let mut pub_tokens = Vec::new();
    if let Some(p) = publisher {
        extract_tokens_from_phrase(p, &mut pub_tokens);
    }
    let mut seen_pub = HashSet::new();
    pub_tokens.retain(|t| seen_pub.insert(t.clone()) && !seen_app.contains(t));

    (app_tokens, pub_tokens)
}

fn name_matches_tokens(candidate: &str, tokens: &[String]) -> bool {
    if tokens.is_empty() {
        return false;
    }
    let cand_alnum = alnum_lower(candidate);
    if cand_alnum.len() < 4 {
        return tokens.iter().any(|t| t == &cand_alnum);
    }
    tokens.iter().any(|t| {
        cand_alnum == *t
            || cand_alnum.contains(t)
            || (cand_alnum.len() >= 5 && t.contains(&cand_alnum))
    })
}

fn is_publisher_shared_with_other_apps(
    conn: &rusqlite::Connection,
    app_name: &str,
    pub_tokens: &[String],
) -> SentinelResult<bool> {
    if pub_tokens.is_empty() {
        return Ok(false);
    }
    let mut stmt =
        conn.prepare("SELECT name, publisher FROM installed_apps WHERE lower(name) != lower(?1)")?;
    let rows = stmt.query_map(rusqlite::params![app_name], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for row in rows {
        let (other_name, other_pub) = row?;
        if let Some(op) = other_pub {
            if name_matches_tokens(&op, pub_tokens) {
                return Ok(true);
            }
        }
        if name_matches_tokens(&other_name, pub_tokens) {
            return Ok(true);
        }
    }
    Ok(false)
}

struct AppSearchRoots {
    dir_roots: Vec<(PathBuf, &'static str)>,
    shortcut_roots: Vec<PathBuf>,
}

fn collect_targeted_search_roots() -> AppSearchRoots {
    let mut dir_roots = Vec::new();
    let mut seen = HashSet::new();
    let mut push_dir = |p: PathBuf, severity: &'static str| {
        let key = p
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if !key.is_empty() && seen.insert(key) {
            dir_roots.push((p, severity));
        }
    };

    if let Ok(local) = std::env::var("LocalAppData") {
        let local_path = PathBuf::from(&local);
        if let Some(appdata) = local_path.parent() {
            push_dir(appdata.join("LocalLow"), "safe");
        }
        push_dir(local_path, "safe");
    }
    if let Ok(roaming) = std::env::var("AppData") {
        push_dir(PathBuf::from(roaming), "safe");
    }
    if let Ok(pd) = std::env::var("ProgramData") {
        push_dir(PathBuf::from(pd), "warning");
    }
    for var in ["TEMP", "TMP"] {
        if let Ok(tmp) = std::env::var(var) {
            push_dir(PathBuf::from(tmp), "safe");
        }
    }

    AppSearchRoots {
        dir_roots,
        shortcut_roots: collect_shortcut_roots(),
    }
}

fn scan_leftovers_for_app_in_roots(
    conn: &rusqlite::Connection,
    app_name: &str,
    publisher: Option<&str>,
    install_path: Option<&str>,
    roots: &AppSearchRoots,
    include_registry: bool,
) -> SentinelResult<Vec<LeftoverItem>> {
    let (app_tokens, pub_tokens) = extract_app_match_tokens(app_name, publisher, install_path);
    let publisher_shared = is_publisher_shared_with_other_apps(conn, app_name, &pub_tokens)?;

    let mut found: Vec<NewLeftover> = Vec::new();
    let cleaned_install = install_path
        .map(|p| expand_env_vars(p.trim().trim_matches('"').trim()))
        .filter(|p| !p.is_empty());

    if let Some(ref inst) = cleaned_install {
        let inst_path = Path::new(inst);
        if inst_path.exists() && !safety::is_protected_fs_path(inst_path) {
            let (size, _) = bounded_size_i64(inst_path);
            found.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: inst.clone(),
                severity: "warning",
                size_bytes: Some(size),
                detail: None,
            });
        }
    }

    // Search AppData (Local/Roaming/LocalLow), ProgramData, and %TEMP%
    for (root, severity) in &roots.dir_roots {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_dir() || safety::is_protected_fs_path(&path) {
                continue;
            }
            let Some(folder_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if SAFE_FOLDER_NAMES.contains(&normalize(folder_name).as_str()) {
                continue;
            }

            if name_matches_tokens(folder_name, &app_tokens) {
                let (size, _) = bounded_size_i64(&path);
                found.push(NewLeftover {
                    related_app_id: None,
                    category: "files",
                    path: path.to_string_lossy().to_string(),
                    severity,
                    size_bytes: Some(size),
                    detail: None,
                });
            } else if !pub_tokens.is_empty() && name_matches_tokens(folder_name, &pub_tokens) {
                if !publisher_shared {
                    let (size, _) = bounded_size_i64(&path);
                    found.push(NewLeftover {
                        related_app_id: None,
                        category: "files",
                        path: path.to_string_lossy().to_string(),
                        severity,
                        size_bytes: Some(size),
                        detail: None,
                    });
                } else if let Ok(sub_entries) = std::fs::read_dir(&path) {
                    for sub in sub_entries.filter_map(Result::ok) {
                        let sub_path = sub.path();
                        if !sub_path.is_dir() || safety::is_protected_fs_path(&sub_path) {
                            continue;
                        }
                        let Some(sub_name) = sub_path.file_name().and_then(|n| n.to_str()) else {
                            continue;
                        };
                        if name_matches_tokens(sub_name, &app_tokens) {
                            let (size, _) = bounded_size_i64(&sub_path);
                            found.push(NewLeftover {
                                related_app_id: None,
                                category: "files",
                                path: sub_path.to_string_lossy().to_string(),
                                severity,
                                size_bytes: Some(size),
                                detail: None,
                            });
                        }
                    }
                }
            }
        }
    }

    // Search Desktop & Start Menu .lnk shortcuts
    let lnk_files = collect_lnk_files(&roots.shortcut_roots);
    let mut unresolved_lnks = Vec::new();
    for lnk_path in lnk_files {
        if safety::is_protected_fs_path(&lnk_path) {
            continue;
        }
        let stem = lnk_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if name_matches_tokens(stem, &app_tokens) {
            let size = std::fs::metadata(&lnk_path)
                .ok()
                .map(|m| i64::try_from(m.len()).unwrap_or(i64::MAX));
            found.push(NewLeftover {
                related_app_id: None,
                category: "files",
                path: lnk_path.to_string_lossy().to_string(),
                severity: "safe",
                size_bytes: size,
                detail: None,
            });
        } else {
            unresolved_lnks.push(lnk_path);
        }
    }

    if !unresolved_lnks.is_empty() {
        let norm_install = cleaned_install
            .as_deref()
            .map(|p| p.replace('/', "\\").trim_end_matches('\\').to_lowercase());
        for resolved in windows_scan::resolve_shortcuts_batch(&unresolved_lnks) {
            let shortcut_path = Path::new(&resolved.shortcut_path);
            if safety::is_protected_fs_path(shortcut_path) {
                continue;
            }
            let target_raw = resolved.target_path.trim().trim_matches('"').trim();
            if target_raw.is_empty() {
                continue;
            }
            let target = expand_env_vars(target_raw);
            let target_lower = target.replace('/', "\\").to_lowercase();
            let points_into_install = norm_install.as_deref().is_some_and(|inst| {
                target_lower == inst || target_lower.starts_with(&format!("{inst}\\"))
            });
            let target_matches_tokens = is_checkable_local_path(&target)
                && !Path::new(&target).exists()
                && name_matches_tokens(&target, &app_tokens);

            if points_into_install || target_matches_tokens {
                let size = std::fs::metadata(shortcut_path)
                    .ok()
                    .map(|m| i64::try_from(m.len()).unwrap_or(i64::MAX));
                found.push(NewLeftover {
                    related_app_id: None,
                    category: "files",
                    path: resolved.shortcut_path,
                    severity: "safe",
                    size_bytes: size,
                    detail: None,
                });
            }
        }
    }

    // Search HKCU\Software & HKLM\SOFTWARE (+ App Paths)
    if include_registry {
        found.extend(windows_scan::scan_registry_leftovers_for_app(
            &app_tokens,
            &pub_tokens,
            publisher_shared,
            cleaned_install.as_deref(),
        ));
    }

    let found = deduplicate_new_leftovers(found);
    if found.is_empty() {
        return Ok(Vec::new());
    }

    let related_app_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM installed_apps WHERE lower(name) = lower(?1) LIMIT 1",
            rusqlite::params![app_name],
            |row| row.get(0),
        )
        .ok();

    let mut existing_unresolved = HashSet::new();
    {
        let mut stmt =
            conn.prepare("SELECT lower(path) FROM leftover_items WHERE resolved_at IS NULL")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            existing_unresolved.insert(row?);
        }
    }

    let detail = format!("Leftover matching '{app_name}'");
    let mut target_paths = HashSet::new();

    for item in found {
        let lower_path = item.path.to_lowercase();
        target_paths.insert(lower_path.clone());
        if existing_unresolved.contains(&lower_path) {
            continue;
        }
        conn.execute(
            "INSERT INTO leftover_items (related_app_id, category, path, severity, size_bytes, detail)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                related_app_id,
                item.category,
                item.path,
                item.severity,
                item.size_bytes,
                detail,
            ],
        )?;
        existing_unresolved.insert(lower_path);
    }

    let all_unresolved = fetch_leftovers_from_db(conn)?;
    Ok(all_unresolved
        .into_iter()
        .filter(|item| target_paths.contains(&item.path.to_lowercase()))
        .collect())
}

/// Scans AppData (`Local`, `Roaming`, `LocalLow`), `ProgramData`, `%TEMP%`,
/// Desktop/Start Menu `.lnk` files, and `HKCU\Software` / `HKLM\SOFTWARE` for
/// leftovers matching `app_name`, `publisher`, or `install_path`, persists new
/// findings into `leftover_items` (deduplicating unresolved paths), and returns them.
pub(crate) fn scan_leftovers_for_app_conn(
    conn: &rusqlite::Connection,
    app_name: &str,
    publisher: Option<&str>,
    install_path: Option<&str>,
) -> SentinelResult<Vec<LeftoverItem>> {
    let roots = collect_targeted_search_roots();
    scan_leftovers_for_app_in_roots(conn, app_name, publisher, install_path, &roots, true)
}

#[tauri::command]
pub async fn scan_leftovers_for_app(
    pool: State<'_, DbPool>,
    app_name: String,
    publisher: Option<String>,
    install_path: Option<String>,
) -> SentinelResult<Vec<LeftoverItem>> {
    tracing::info!(app = %app_name, "starting targeted leftover scan");
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("scan_leftovers_for_app", move || {
        let conn = pool.get()?;
        scan_leftovers_for_app_conn(
            &conn,
            &app_name,
            publisher.as_deref(),
            install_path.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub fn get_leftovers(pool: State<DbPool>) -> SentinelResult<Vec<LeftoverItem>> {
    let conn = pool.get()?;
    fetch_leftovers_from_db(&conn)
}

fn fetch_leftovers_from_db(conn: &rusqlite::Connection) -> SentinelResult<Vec<LeftoverItem>> {
    let mut stmt = conn.prepare(
        "SELECT id, related_app_id, category, path, severity, size_bytes, detail, discovered_at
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
            detail: row.get(6)?,
            discovered_at: row.get(7)?,
        })
    })?;

    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Deletes (or dry-run validates) leftover items by id using safety guards,
/// optional Recycle Bin routing, automatic `.reg` backups for registry/service
/// entries, and `schtasks.exe /Delete` for scheduled tasks.
#[tauri::command]
pub async fn delete_leftover_items(
    pool: State<'_, DbPool>,
    ids: Vec<i64>,
    use_recycle_bin: Option<bool>,
    dry_run: Option<bool>,
) -> SentinelResult<DeleteLeftoversReport> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("delete_leftover_items", move || {
        let conn = pool.get()?;
        delete_leftover_items_conn(&conn, ids, use_recycle_bin, dry_run)
    })
    .await
}

pub(crate) fn delete_leftover_items_conn(
    conn: &rusqlite::Connection,
    ids: Vec<i64>,
    use_recycle_bin: Option<bool>,
    dry_run: Option<bool>,
) -> SentinelResult<DeleteLeftoversReport> {
    let recycle =
        use_recycle_bin.unwrap_or_else(|| safety::get_setting_bool(conn, "use_recycle_bin", true));
    let is_dry_run =
        dry_run.unwrap_or_else(|| safety::get_setting_bool(conn, "dry_run_mode", false));
    let auto_reg_backup = safety::get_setting_bool(conn, "auto_reg_backup", true);

    let mut deleted = 0i64;
    let mut deleted_files = 0i64;
    let mut failed = Vec::new();
    let mut backup_files = Vec::new();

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
            "files" => {
                let fs_path = Path::new(&path);
                if is_dry_run {
                    if safety::is_protected_fs_path(fs_path) {
                        Err(format!(
                            "Refused to delete protected system path: {}",
                            fs_path.display()
                        ))
                    } else if !fs_path.exists() {
                        Err(format!("path does not exist: {}", fs_path.display()))
                    } else {
                        Ok(())
                    }
                } else {
                    safety::delete_path_safe(fs_path, recycle).map_err(|e| e.to_string())
                }
            }
            "registry" | "service" => {
                let reg_path = path.split(" (").next().unwrap_or(&path).trim();
                if safety::is_protected_registry_path(reg_path) {
                    Err(format!(
                        "Refused to delete protected registry path: {reg_path}"
                    ))
                } else if is_dry_run {
                    if windows_scan::registry_key_exists(reg_path) {
                        Ok(())
                    } else {
                        Err(format!("registry key does not exist: {reg_path}"))
                    }
                } else {
                    let mut backup_err = None;
                    if auto_reg_backup {
                        match super::registry::backup_key_with_conn(
                            conn,
                            reg_path,
                            None,
                            "leftover_cleanup",
                        ) {
                            Ok(entry) => backup_files.push(entry.backup_file),
                            Err(e) => {
                                backup_err =
                                    Some(format!("registry backup failed before deletion: {e}"));
                            }
                        }
                    }

                    if let Some(err) = backup_err {
                        Err(err)
                    } else {
                        super::registry::delete_registry_key_raw(reg_path)
                            .map_err(|e| e.to_string())
                    }
                }
            }
            "scheduled_task" => {
                let task_path = path.trim();
                if task_path.is_empty() || task_path.to_lowercase().starts_with(r"\microsoft\") {
                    Err(format!(
                        "Refused to delete protected or empty scheduled task: {task_path}"
                    ))
                } else if is_dry_run {
                    windows_scan::query_scheduled_task_exists(task_path)
                } else {
                    windows_scan::delete_scheduled_task(task_path)
                }
            }
            other => Err(format!(
                "no delete handler implemented for category '{other}'"
            )),
        };

        match result {
            Ok(()) => {
                deleted += 1;
                if category == "files" {
                    deleted_files += 1;
                }
                if !is_dry_run {
                    conn.execute(
                        "UPDATE leftover_items SET resolved_at = datetime('now') WHERE id = ?1",
                        rusqlite::params![id],
                    )?;
                    safety::log_action(conn, "delete_leftover", &path, true, Some(&category));
                }
            }
            Err(e) => {
                if !is_dry_run {
                    safety::log_action(conn, "delete_leftover", &path, false, Some(&e));
                }
                failed.push(format!("{path}: {e}"));
            }
        }
    }

    let moved_to_recycle_bin = recycle && !is_dry_run && deleted_files > 0;
    tracing::info!(
        deleted,
        failed = failed.len(),
        backups = backup_files.len(),
        dry_run = is_dry_run,
        moved_to_recycle_bin,
        "leftover deletion batch complete"
    );

    Ok(DeleteLeftoversReport {
        deleted,
        failed,
        backup_files,
        moved_to_recycle_bin,
        dry_run: is_dry_run,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;

    struct TestTempDir {
        path: PathBuf,
    }

    impl TestTempDir {
        fn new(label: &str) -> Self {
            let uniq = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "sentinel_leftovers_test_{label}_{}_{}",
                std::process::id(),
                uniq
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn matches_known_name_handles_exact_fuzzy_and_short_names() {
        let mut known = HashSet::new();
        known.insert("google chrome".to_string());
        known.insert("7-zip".to_string());
        known.insert("vc".to_string());

        assert!(matches_known_name("Google Chrome", &known));
        assert!(matches_known_name("GoogleChrome", &known));
        assert!(matches_known_name("Google", &known));
        assert!(matches_known_name("7Zip", &known));
        // Short (< 3 alnum) requires exact match only
        assert!(matches_known_name("VC", &known));
        assert!(!matches_known_name("ab", &known));
        assert!(!matches_known_name("UnrelatedVendor", &known));
    }

    #[test]
    fn resolves_service_image_paths_and_env_vars() {
        let expanded = expand_env_vars("%ProgramFiles(x86)%\\App\\foo.exe");
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            assert_eq!(expanded, format!("{pf86}\\App\\foo.exe"));
        }
        assert_eq!(
            expand_env_vars("100% legit %NO_SUCH_VAR_XYZ%"),
            "100% legit %NO_SUCH_VAR_XYZ%"
        );

        assert_eq!(
            resolve_service_image_path(r"\SystemRoot\System32\drivers\acpi.sys", r"C:\Windows"),
            Some(r"C:\Windows\System32\drivers\acpi.sys".to_string())
        );
        assert_eq!(
            resolve_service_image_path(r"system32\DRIVERS\ndis.sys", r"C:\Windows"),
            Some(r"C:\Windows\system32\DRIVERS\ndis.sys".to_string())
        );
        assert_eq!(
            resolve_service_image_path(
                r#""C:\Program Files\My App\svc.exe" -k netsvcs"#,
                r"C:\Windows"
            ),
            Some(r"C:\Program Files\My App\svc.exe".to_string())
        );
        assert_eq!(
            resolve_service_image_path(
                r"C:\Program Files\My App\svc.exe -k netsvcs",
                r"C:\Windows"
            ),
            Some(r"C:\Program Files\My App\svc.exe".to_string())
        );
        assert_eq!(
            resolve_service_image_path(r"\??\C:\Windows\System32\drivers\foo.sys", r"C:\Windows"),
            None
        );
        assert_eq!(
            resolve_service_image_path("svchost.exe -k netsvcs", r"C:\Windows"),
            None
        );
    }

    #[test]
    fn json_parsers_handle_empty_single_and_array_payloads() {
        assert!(parse_json_array_or_single::<ResolvedShortcut>("")
            .unwrap()
            .is_empty());
        assert!(parse_json_array_or_single::<ResolvedShortcut>("[]")
            .unwrap()
            .is_empty());
        assert!(parse_json_array_or_single::<ResolvedShortcut>("null")
            .unwrap()
            .is_empty());

        let single = parse_json_array_or_single::<ResolvedShortcut>(
            "\u{feff}{\"ShortcutPath\":\"C:\\\\a.lnk\",\"TargetPath\":\"C:\\\\missing.exe\"}",
        )
        .unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].shortcut_path, r"C:\a.lnk");

        let array = parse_json_array_or_single::<RawScheduledTask>(
            "[{\"TaskPath\":\"\\\\\",\"TaskName\":\"OldTask\",\"Execute\":\"C:\\\\Missing\\\\run.exe\"}]",
        )
        .unwrap();
        assert_eq!(array.len(), 1);
        let filtered = filter_broken_scheduled_tasks(array);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].category, "scheduled_task");
        assert_eq!(filtered[0].path, r"\OldTask");
        assert_eq!(filtered[0].severity, "warning");
    }

    #[test]
    fn discovers_unmatched_app_folders_and_temp_caches_in_temp_dirs() {
        let tmp = TestTempDir::new("discovery");
        let app_root = tmp.path.join("LocalAppData");
        let temp_root = tmp.path.join("Temp");
        std::fs::create_dir_all(app_root.join("InstalledApp")).unwrap();
        std::fs::create_dir_all(app_root.join("Microsoft")).unwrap();
        std::fs::create_dir_all(app_root.join("Sentinel")).unwrap();
        std::fs::create_dir_all(app_root.join("ObsoleteApp")).unwrap();
        std::fs::write(app_root.join("ObsoleteApp").join("cache.dat"), b"12345").unwrap();

        std::fs::create_dir_all(temp_root.join("InstalledApp")).unwrap();
        std::fs::create_dir_all(temp_root.join("scoped_dir1234_5678")).unwrap();
        std::fs::create_dir_all(temp_root.join("AbandonedToolCache")).unwrap();
        std::fs::write(temp_root.join("AbandonedToolCache").join("a.bin"), b"abc").unwrap();

        let mut known_set = HashSet::new();
        known_set.insert("installedapp".to_string());
        let known = KnownSoftwareIndex::from_names(&known_set);

        let unmatched = scan_dirs_for_unmatched(&[(app_root.clone(), "safe")], &known);
        assert_eq!(unmatched.len(), 1);
        assert_eq!(
            unmatched[0].path,
            app_root.join("ObsoleteApp").to_string_lossy()
        );
        assert_eq!(unmatched[0].size_bytes, Some(5));
        assert_eq!(unmatched[0].severity, "safe");

        let stale =
            scan_temp_dirs_for_stale(std::slice::from_ref(&temp_root), &known, STALE_TEMP_AGE);
        assert_eq!(stale.len(), 1);
        assert_eq!(
            stale[0].path,
            temp_root.join("AbandonedToolCache").to_string_lossy()
        );
        assert_eq!(stale[0].severity, "safe");
        assert_eq!(stale[0].size_bytes, Some(3));

        // Everything except safe container folders is treated as stale when age >= max_age
        let all_aged = scan_temp_dirs_for_stale(&[temp_root], &known, Duration::from_secs(0));
        assert_eq!(all_aged.len(), 3);
    }

    #[test]
    fn downloaded_and_shortcut_backed_apps_like_riot_client_are_not_flagged_as_leftovers() {
        let tmp = TestTempDir::new("riot_guard");
        let app_data = tmp.path.join("LocalAppData");
        let program_data = tmp.path.join("ProgramData");
        let riot_install = tmp.path.join("Riot Games").join("Riot Client");
        let riot_exe = riot_install.join("RiotClientServices.exe");
        std::fs::create_dir_all(&riot_install).unwrap();
        std::fs::write(&riot_exe, b"riot").unwrap();

        // Real vendor data folders named "Riot Games" while app is named "Riot Client"
        std::fs::create_dir_all(app_data.join("Riot Games").join("Riot Client")).unwrap();
        std::fs::create_dir_all(program_data.join("Riot Games").join("Metadata")).unwrap();
        // Genuine deleted app leftover
        std::fs::create_dir_all(app_data.join("DeletedGame99")).unwrap();
        std::fs::write(app_data.join("DeletedGame99").join("old.bin"), b"123").unwrap();

        let mut idx = KnownSoftwareIndex::default();
        idx.add_app(
            "Riot Client",
            None,
            Some(&riot_install.to_string_lossy()),
            Some(&riot_exe.to_string_lossy()),
        );

        assert!(idx.matches_name("Riot Games"));
        assert!(idx.matches_name("RiotGames"));
        assert!(idx.covers_directory(&riot_install));

        let unmatched = scan_dirs_for_unmatched(
            &[
                (app_data.clone(), "safe"),
                (program_data.clone(), "warning"),
            ],
            &idx,
        );
        assert_eq!(unmatched.len(), 1);
        assert_eq!(
            unmatched[0].path,
            app_data.join("DeletedGame99").to_string_lossy()
        );
    }

    #[test]
    fn filters_broken_shortcuts_and_resolves_real_windows_lnk_files() {
        let tmp = TestTempDir::new("shortcuts");
        let existing_file = tmp.path.join("real_app.exe");
        std::fs::write(&existing_file, b"exe").unwrap();
        let valid_lnk = tmp.path.join("ValidApp.lnk");
        let broken_lnk = tmp.path.join("BrokenApp.lnk");
        let missing_target = tmp.path.join("missing_app.exe");

        // Pure filter validation (works on all platforms)
        let parsed = vec![
            ResolvedShortcut {
                shortcut_path: valid_lnk.to_string_lossy().to_string(),
                target_path: existing_file.to_string_lossy().to_string(),
            },
            ResolvedShortcut {
                shortcut_path: broken_lnk.to_string_lossy().to_string(),
                target_path: missing_target.to_string_lossy().to_string(),
            },
            ResolvedShortcut {
                shortcut_path: tmp.path.join("StoreApp.lnk").to_string_lossy().to_string(),
                target_path: "".to_string(),
            },
            ResolvedShortcut {
                shortcut_path: tmp.path.join("NetShare.lnk").to_string_lossy().to_string(),
                target_path: r"\\fileserver\share\app.exe".to_string(),
            },
        ];
        let filtered = filter_broken_shortcuts(parsed);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].path, broken_lnk.to_string_lossy());
        assert_eq!(filtered[0].severity, "safe");
        assert_eq!(
            filtered[0].detail.as_deref(),
            Some(format!("Broken shortcut -> {}", missing_target.display()).as_str())
        );

        // Live Windows WScript.Shell .lnk creation + batch resolution check
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let script = format!(
                "$sh = New-Object -ComObject WScript.Shell; \
                 $s1 = $sh.CreateShortcut('{}'); $s1.TargetPath = '{}'; $s1.Save(); \
                 $s2 = $sh.CreateShortcut('{}'); $s2.TargetPath = '{}'; $s2.Save();",
                valid_lnk.display().to_string().replace('\'', "''"),
                existing_file.display().to_string().replace('\'', "''"),
                broken_lnk.display().to_string().replace('\'', "''"),
                missing_target.display().to_string().replace('\'', "''"),
            );
            let status = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .creation_flags(0x0800_0000)
                .status()
                .unwrap();
            assert!(status.success());

            let found = scan_broken_shortcuts_in_roots(std::slice::from_ref(&tmp.path));
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].path, broken_lnk.to_string_lossy());
            assert_eq!(found[0].category, "files");
            assert_eq!(found[0].severity, "safe");
            assert!(found[0]
                .detail
                .as_deref()
                .unwrap_or_default()
                .starts_with("Broken shortcut -> "));
        }
    }

    #[test]
    fn targeted_scan_for_app_discovers_and_deduplicates() {
        let tmp = TestTempDir::new("targeted_app");
        let db_path = tmp.path.join("sentinel.db");
        let pool = init_pool_at(&db_path).unwrap();
        let conn = pool.get().unwrap();

        // Another app sharing the same publisher remains installed
        conn.execute(
            "INSERT INTO installed_apps (name, publisher, registry_path, source)
             VALUES ('MegaVendor Player', 'MegaVendor Inc.', 'HKLM\\SOFTWARE\\MegaPlayer', 'registry')",
            [],
        )
        .unwrap();

        let local = tmp.path.join("LocalAppData");
        let program_data = tmp.path.join("ProgramData");
        let temp_dir = tmp.path.join("Temp");
        let desktop = tmp.path.join("Desktop");
        let install_dir = tmp.path.join("InstallDir").join("MegaEditor");

        std::fs::create_dir_all(local.join("MegaVendor").join("MegaEditor")).unwrap();
        std::fs::create_dir_all(local.join("MegaVendor").join("MegaPlayer")).unwrap();
        std::fs::create_dir_all(program_data.join("MegaEditor")).unwrap();
        std::fs::create_dir_all(temp_dir.join("MegaEditor_Cache")).unwrap();
        std::fs::create_dir_all(&desktop).unwrap();
        std::fs::write(desktop.join("MegaEditor.lnk"), b"lnk").unwrap();
        std::fs::create_dir_all(&install_dir).unwrap();
        std::fs::write(install_dir.join("editor.exe"), b"binary").unwrap();

        let roots = AppSearchRoots {
            dir_roots: vec![
                (local.clone(), "safe"),
                (program_data.clone(), "warning"),
                (temp_dir.clone(), "safe"),
            ],
            shortcut_roots: vec![desktop.clone()],
        };

        let install_str = install_dir.to_string_lossy().to_string();
        let found = scan_leftovers_for_app_in_roots(
            &conn,
            "MegaEditor",
            Some("MegaVendor Inc."),
            Some(&install_str),
            &roots,
            false,
        )
        .unwrap();

        let paths: HashSet<String> = found.iter().map(|i| i.path.clone()).collect();
        assert_eq!(found.len(), 5);
        assert!(paths.contains(&install_str));
        assert!(paths.contains(
            &local
                .join("MegaVendor")
                .join("MegaEditor")
                .to_string_lossy()
                .to_string()
        ));
        assert!(!paths.contains(
            &local
                .join("MegaVendor")
                .join("MegaPlayer")
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(
            &program_data
                .join("MegaEditor")
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(
            &temp_dir
                .join("MegaEditor_Cache")
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(&desktop.join("MegaEditor.lnk").to_string_lossy().to_string()));
        assert!(found
            .iter()
            .all(|i| i.detail.as_deref() == Some("Leftover matching 'MegaEditor'")));

        // Running again should not insert duplicate unresolved rows
        let found_again = scan_leftovers_for_app_in_roots(
            &conn,
            "MegaEditor",
            Some("MegaVendor Inc."),
            Some(&install_str),
            &roots,
            false,
        )
        .unwrap();
        assert_eq!(found_again.len(), 5);
        let row_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM leftover_items WHERE resolved_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(row_count, 5);
    }

    #[test]
    fn scan_leftovers_for_app_conn_and_dangling_install_paths_persist_correctly() {
        let tmp = TestTempDir::new("conn_and_dangling");
        let db_path = tmp.path.join("sentinel.db");
        let pool = init_pool_at(&db_path).unwrap();
        let conn = pool.get().unwrap();

        let install_dir = tmp.path.join("SentinelUniqueLeftoverApp_9941");
        std::fs::create_dir_all(&install_dir).unwrap();
        std::fs::write(install_dir.join("main.exe"), b"123456").unwrap();

        let install_str = install_dir.to_string_lossy().to_string();
        let items = scan_leftovers_for_app_conn(
            &conn,
            "SentinelUniqueLeftoverApp9941",
            None,
            Some(&install_str),
        )
        .unwrap();
        assert!(items.iter().any(|i| i.path == install_str));
        assert!(items
            .iter()
            .filter(|i| i.path == install_str)
            .all(|i| i.detail.as_deref()
                == Some("Leftover matching 'SentinelUniqueLeftoverApp9941'")
                && i.size_bytes == Some(6)));

        // Dangling install_path in installed_apps
        let missing_dir = tmp.path.join("DoesNotExistApp");
        conn.execute(
            "INSERT INTO installed_apps (name, install_path, registry_path, source)
             VALUES ('GhostApp', ?1, 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\GhostApp', 'registry')",
            rusqlite::params![missing_dir.to_string_lossy().to_string()],
        )
        .unwrap();
        let dangling = scan_dangling_install_paths(&conn).unwrap();
        assert_eq!(dangling.len(), 1);
        assert_eq!(dangling[0].category, "registry");
        assert_eq!(
            dangling[0].path,
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\GhostApp"
        );
        assert!(dangling[0]
            .detail
            .as_deref()
            .unwrap_or_default()
            .contains("GhostApp"));
    }

    #[test]
    fn delete_leftover_items_dry_run_vs_real_and_protected_refusal() {
        let tmp = TestTempDir::new("delete_flow");
        let db_path = tmp.path.join("sentinel.db");
        let pool = init_pool_at(&db_path).unwrap();
        let conn = pool.get().unwrap();

        let leftover_dir = tmp.path.join("OldAppLeftover");
        std::fs::create_dir_all(&leftover_dir).unwrap();
        std::fs::write(leftover_dir.join("stale.log"), b"data").unwrap();

        conn.execute(
            "INSERT INTO leftover_items (category, path, severity, size_bytes, detail)
             VALUES ('files', ?1, 'safe', 4, 'Test leftover')",
            rusqlite::params![leftover_dir.to_string_lossy().to_string()],
        )
        .unwrap();
        let temp_id = conn.last_insert_rowid();

        let protected_path = if cfg!(windows) {
            r"C:\Windows\System32".to_string()
        } else {
            "/".to_string()
        };
        conn.execute(
            "INSERT INTO leftover_items (category, path, severity, detail)
             VALUES ('files', ?1, 'critical', 'Protected system dir')",
            rusqlite::params![protected_path],
        )
        .unwrap();
        let protected_id = conn.last_insert_rowid();

        // Dry run: verifies without deleting or marking resolved_at
        let dry_report =
            delete_leftover_items_conn(&conn, vec![temp_id, protected_id], Some(false), Some(true))
                .unwrap();
        assert!(dry_report.dry_run);
        assert!(!dry_report.moved_to_recycle_bin);
        assert_eq!(dry_report.deleted, 1);
        assert_eq!(dry_report.failed.len(), 1);
        assert!(leftover_dir.exists());

        let unresolved_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM leftover_items WHERE resolved_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(unresolved_count, 2);

        // Real deletion (permanent in temp test so no Recycle Bin side effects)
        let real_report = delete_leftover_items_conn(
            &conn,
            vec![temp_id, protected_id],
            Some(false),
            Some(false),
        )
        .unwrap();
        assert!(!real_report.dry_run);
        assert!(!real_report.moved_to_recycle_bin);
        assert_eq!(real_report.deleted, 1);
        assert_eq!(real_report.failed.len(), 1);
        assert!(!leftover_dir.exists());

        let resolved_at: Option<String> = conn
            .query_row(
                "SELECT resolved_at FROM leftover_items WHERE id = ?1",
                rusqlite::params![temp_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(resolved_at.is_some());

        let protected_resolved_at: Option<String> = conn
            .query_row(
                "SELECT resolved_at FROM leftover_items WHERE id = ?1",
                rusqlite::params![protected_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(protected_resolved_at.is_none());

        let log_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE action_type = 'delete_leftover'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(log_count, 2);
    }
}
