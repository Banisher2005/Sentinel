use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;

use super::restore;
use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use crate::safety;

const FOLDER_SIZE_ENTRY_LIMIT: usize = 8000;
const STORE_CMD_TIMEOUT: Duration = Duration::from_secs(15);
const WINGET_CMD_TIMEOUT: Duration = Duration::from_secs(12);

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
    pub modify_path: Option<String>,
    pub icon_path: Option<String>,
    pub source: String,
    pub is_system_component: bool,
    pub first_seen_at: String,
    pub last_seen_at: String,
}

/// Raw fields pulled straight off an Uninstall registry subkey, before
/// they're filtered/normalized into a `NormalizedApp`.
#[derive(Debug, Clone, Default)]
pub(crate) struct RawUninstallEntry {
    pub registry_path: String,
    pub display_name: Option<String>,
    pub display_version: Option<String>,
    pub publisher: Option<String>,
    pub install_date: Option<String>,
    pub estimated_size_kb: Option<i64>,
    pub install_location: Option<String>,
    pub uninstall_string: Option<String>,
    pub quiet_uninstall_string: Option<String>,
    pub modify_path: Option<String>,
    pub display_icon: Option<String>,
    pub system_component: bool,
    #[allow(dead_code)]
    pub no_modify: bool,
    pub windows_installer: bool,
    pub parent_key_name: Option<String>,
    pub architecture: &'static str,
}

/// Unified normalized record ready for persistence in `installed_apps` across
/// all 5 discovery sources (`registry`, `msi`, `store`, `winget`, `portable`).
#[derive(Debug, Clone)]
pub(crate) struct NormalizedApp {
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
    pub modify_path: Option<String>,
    pub icon_path: Option<String>,
    pub source: &'static str,
    pub is_system_component: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct AppxPackageRaw {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    package_full_name: Option<String>,
    #[serde(default)]
    publisher: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    install_location: Option<String>,
    #[serde(default)]
    non_removable: Option<bool>,
    #[serde(default)]
    is_framework: Option<bool>,
}

// ---------------------------------------------------------------------
// Shared subprocess & path normalization helpers
// ---------------------------------------------------------------------

fn run_command_with_timeout(cmd: &mut Command, timeout: Duration) -> std::io::Result<Output> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let stderr_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait()? {
            Some(status) => break status,
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        format!("command timed out after {}s", timeout.as_secs()),
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();

    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if !var_name.is_empty() {
                if let Some(val) = lookup_env_var(var_name) {
                    out.push_str(&val);
                    rest = &after_start[end + 1..];
                    continue;
                }
            }
            out.push('%');
            out.push_str(var_name);
            out.push('%');
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            rest = after_start;
            break;
        }
    }
    out.push_str(rest);
    out
}

fn lookup_env_var(name: &str) -> Option<String> {
    if let Ok(val) = std::env::var(name) {
        return Some(val);
    }
    std::env::vars()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v)
}

fn clean_install_path(raw: &str) -> Option<String> {
    let expanded = expand_env_vars(raw);
    let trimmed = expanded.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn normalize_path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    let trimmed = raw.trim().trim_end_matches('\\').to_lowercase();
    trimmed
        .strip_prefix(r"\\?\")
        .unwrap_or(&trimmed)
        .to_string()
}

fn extract_exe_from_display_icon(icon: &str) -> Option<String> {
    let expanded = expand_env_vars(icon);
    let trimmed = expanded.trim();
    if trimmed.is_empty() {
        return None;
    }

    let unquoted = if let Some(after_quote) = trimmed.strip_prefix('"') {
        after_quote.split('"').next().unwrap_or("").trim()
    } else {
        trimmed
    };

    let path_part = if let Some((left, right)) = unquoted.rsplit_once(',') {
        if right.trim().parse::<i32>().is_ok() {
            left.trim()
        } else {
            unquoted
        }
    } else {
        unquoted
    };

    let clean = path_part.trim().trim_matches('"');
    if clean.to_lowercase().ends_with(".exe") {
        Some(clean.to_string())
    } else {
        None
    }
}

fn is_helper_or_uninstaller_exe(file_name: &str) -> bool {
    let lower = file_name.to_lowercase();
    lower.starts_with("unins")
        || lower.contains("uninstall")
        || lower == "setup.exe"
        || lower == "updater.exe"
        || lower == "update.exe"
        || lower.contains("crashreport")
}

fn find_primary_exe_in_dir(dir: &Path, app_name: &str) -> Option<String> {
    if !dir.is_dir() || safety::is_protected_fs_path(dir) {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut candidates: Vec<(String, PathBuf)> = Vec::new();

    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_exe = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
        if !is_exe {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if !is_helper_or_uninstaller_exe(name) {
                candidates.push((name.to_string(), path));
            }
        }
    }

    if candidates.is_empty() {
        return None;
    }

    let app_alnum: String = app_name
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();

    if app_alnum.len() >= 2 {
        if let Some((_, matched)) = candidates.iter().find(|(fname, _)| {
            let stem = Path::new(fname)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(fname)
                .to_lowercase();
            let stem_alnum: String = stem.chars().filter(|c| c.is_alphanumeric()).collect();
            !stem_alnum.is_empty()
                && (stem_alnum.contains(&app_alnum) || app_alnum.contains(&stem_alnum))
        }) {
            return Some(matched.to_string_lossy().to_string());
        }
    }

    candidates.sort_by_key(|a| a.0.to_lowercase());
    Some(candidates[0].1.to_string_lossy().to_string())
}

fn bounded_dir_size_if_safe(path: &Path) -> Option<i64> {
    if !path.exists() || safety::is_protected_fs_path(path) {
        return None;
    }
    let (bytes, _) = safety::folder_size_bounded(path, FOLDER_SIZE_ENTRY_LIMIT);
    Some(i64::try_from(bytes).unwrap_or(i64::MAX))
}

fn is_registry_source(source: &str, registry_path: &str) -> bool {
    matches!(source, "registry" | "msi")
        && !registry_path.starts_with("appx:")
        && !registry_path.starts_with("winget:")
        && !registry_path.starts_with("portable:")
        && registry_path.contains('\\')
}

// ---------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------
#[cfg(windows)]
pub(crate) mod windows_impl {
    use std::os::windows::process::CommandExt;

    use super::{
        parse_appx_json, parse_winget_output, run_command_with_timeout, NormalizedApp,
        RawUninstallEntry, STORE_CMD_TIMEOUT, WINGET_CMD_TIMEOUT,
    };
    use winreg::enums::*;
    use winreg::{RegKey, HKEY};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// The three registry locations where Windows and installers register
    /// "Add or Remove Programs" entries. 64-bit apps live directly under
    /// the 64-bit view of `...\Uninstall`; 32-bit apps on a 64-bit OS are
    /// redirected to `WOW6432Node`; per-user installs live under HKCU.
    ///
    /// WINDOWS: requires runtime verification.
    const UNINSTALL_LOCATIONS: &[(HKEY, &str, &str, u32)] = &[
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "x64",
            KEY_READ | KEY_WOW64_64KEY,
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            "x86",
            KEY_READ,
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "user",
            KEY_READ,
        ),
    ];

    fn read_string(key: &RegKey, name: &str) -> Option<String> {
        key.get_value::<String, _>(name)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn read_dword(key: &RegKey, name: &str) -> Option<u32> {
        key.get_value::<u32, _>(name).ok()
    }

    pub(crate) fn enumerate_uninstall_entries() -> Vec<RawUninstallEntry> {
        let mut entries = Vec::new();

        for &(hive, base_path, arch, flags) in UNINSTALL_LOCATIONS {
            let root = RegKey::predef(hive);
            let uninstall_key = match root.open_subkey_with_flags(base_path, flags) {
                Ok(k) => k,
                Err(e) => {
                    tracing::warn!(path = base_path, error = %e, "could not open uninstall key");
                    continue;
                }
            };

            for subkey_name in uninstall_key.enum_keys().filter_map(Result::ok) {
                let subkey = match uninstall_key.open_subkey_with_flags(&subkey_name, flags) {
                    Ok(k) => k,
                    Err(e) => {
                        tracing::warn!(subkey = %subkey_name, error = %e, "could not open subkey");
                        continue;
                    }
                };

                let full_path = format!(
                    "{}\\{}\\{}",
                    if hive == HKEY_LOCAL_MACHINE {
                        "HKLM"
                    } else {
                        "HKCU"
                    },
                    base_path,
                    subkey_name
                );

                let no_modify = read_dword(&subkey, "NoModify").unwrap_or(0) == 1;
                let no_remove = read_dword(&subkey, "NoRemove").unwrap_or(0) == 1;
                let system_component = read_dword(&subkey, "SystemComponent").unwrap_or(0) == 1;
                let windows_installer = read_dword(&subkey, "WindowsInstaller").unwrap_or(0) == 1;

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
                    windows_installer,
                    parent_key_name: read_string(&subkey, "ParentKeyName"),
                    architecture: arch,
                };

                entries.push(entry);
            }
        }

        entries
    }

    pub(crate) fn enumerate_store_apps() -> Vec<NormalizedApp> {
        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-AppxPackage | Select-Object Name, PackageFullName, Publisher, Version, InstallLocation, NonRemovable, IsFramework | ConvertTo-Json -Compress",
        ])
        .creation_flags(CREATE_NO_WINDOW);

        match run_command_with_timeout(&mut cmd, STORE_CMD_TIMEOUT) {
            Ok(out) => {
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    tracing::warn!(status = ?out.status.code(), stderr = %stderr, "Get-AppxPackage failed; continuing without store apps");
                    return Vec::new();
                }
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_appx_json(&stdout)
            }
            Err(e) => {
                tracing::warn!(error = %e, "could not run powershell Get-AppxPackage; continuing without store apps");
                Vec::new()
            }
        }
    }

    pub(crate) fn enumerate_winget_apps() -> Vec<NormalizedApp> {
        let mut cmd = std::process::Command::new("winget");
        cmd.args(["list", "--accept-source-agreements"])
            .creation_flags(CREATE_NO_WINDOW);

        match run_command_with_timeout(&mut cmd, WINGET_CMD_TIMEOUT) {
            Ok(out) => {
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    tracing::warn!(status = ?out.status.code(), stderr = %stderr, "winget list failed; continuing without winget apps");
                    return Vec::new();
                }
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_winget_output(&stdout)
            }
            Err(e) => {
                tracing::warn!(error = %e, "could not run winget list; continuing without winget apps");
                Vec::new()
            }
        }
    }

    #[allow(dead_code)]
    pub(crate) fn delete_registry_key(full_path: &str) -> std::io::Result<()> {
        super::super::registry::delete_registry_key_raw(full_path)
    }

    #[allow(dead_code)]
    pub(crate) fn open_regedit_at(path: &str) -> std::io::Result<()> {
        super::super::registry::open_regedit_at_raw(path)
    }
}

#[cfg(not(windows))]
pub(crate) mod windows_impl {
    use super::{NormalizedApp, RawUninstallEntry};

    pub(crate) fn enumerate_uninstall_entries() -> Vec<RawUninstallEntry> {
        tracing::warn!("registry enumeration is only implemented for Windows; returning empty result on this platform");
        Vec::new()
    }

    pub(crate) fn enumerate_store_apps() -> Vec<NormalizedApp> {
        Vec::new()
    }

    pub(crate) fn enumerate_winget_apps() -> Vec<NormalizedApp> {
        Vec::new()
    }

    #[allow(dead_code)]
    pub(crate) fn open_regedit_at(path: &str) -> std::io::Result<()> {
        super::super::registry::open_regedit_at_raw(path)
    }

    #[allow(dead_code)]
    pub(crate) fn delete_registry_key(path: &str) -> std::io::Result<()> {
        super::super::registry::delete_registry_key_raw(path)
    }
}

// ---------------------------------------------------------------------
// Normalization & 5-source parsers
// ---------------------------------------------------------------------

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
    if raw
        .parent_key_name
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty())
    {
        return None;
    }
    Some(raw)
}

fn entry_to_normalized_app(raw: RawUninstallEntry) -> Option<NormalizedApp> {
    let raw = normalize_entry(raw)?;
    let name = raw.display_name.as_deref()?.trim().to_string();

    let is_msi = raw.windows_installer
        || raw
            .uninstall_string
            .as_deref()
            .is_some_and(|s| s.to_lowercase().contains("msiexec"));
    let source = if is_msi { "msi" } else { "registry" };

    let install_path = raw.install_location.as_deref().and_then(clean_install_path);

    let executable_path = raw
        .display_icon
        .as_deref()
        .and_then(extract_exe_from_display_icon)
        .or_else(|| {
            install_path
                .as_deref()
                .and_then(|dir| find_primary_exe_in_dir(Path::new(dir), &name))
        });

    let install_size_bytes = match raw.estimated_size_kb {
        Some(kb) => Some(kb.saturating_mul(1024)),
        None => install_path
            .as_deref()
            .and_then(|p| bounded_dir_size_if_safe(Path::new(p))),
    };

    let architecture = if raw.architecture.trim().is_empty() {
        None
    } else {
        Some(raw.architecture.to_string())
    };

    Some(NormalizedApp {
        name,
        version: raw.display_version,
        publisher: raw.publisher,
        install_date: raw.install_date,
        install_size_bytes,
        architecture,
        install_path,
        registry_path: raw.registry_path,
        executable_path,
        uninstall_string: raw.uninstall_string,
        quiet_uninstall_string: raw.quiet_uninstall_string,
        modify_path: raw.modify_path,
        icon_path: raw.display_icon,
        source,
        is_system_component: raw.system_component,
    })
}

fn extract_appx_arch(package_full_name: &str) -> Option<String> {
    let parts: Vec<&str> = package_full_name.rsplit('_').collect();
    if parts.len() >= 4 {
        let arch = parts[2].to_lowercase();
        if matches!(arch.as_str(), "x64" | "x86" | "arm64" | "arm" | "neutral") {
            return Some(arch);
        }
    }
    None
}

fn build_store_uninstall_command_for_pkg(package_full_name: &str) -> String {
    let escaped = package_full_name.replace('\'', "''");
    format!(
        "powershell.exe -NoProfile -NonInteractive -Command \"Remove-AppxPackage -Package '{escaped}'\""
    )
}

fn parse_appx_json(json_str: &str) -> Vec<NormalizedApp> {
    let trimmed = json_str.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let packages: Vec<AppxPackageRaw> = if trimmed.starts_with('[') {
        match serde_json::from_str::<Vec<AppxPackageRaw>>(trimmed) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e, "failed to parse Get-AppxPackage JSON array");
                return Vec::new();
            }
        }
    } else if trimmed.starts_with('{') {
        match serde_json::from_str::<AppxPackageRaw>(trimmed) {
            Ok(single) => vec![single],
            Err(e) => {
                tracing::warn!(error = %e, "failed to parse Get-AppxPackage JSON object");
                return Vec::new();
            }
        }
    } else {
        tracing::warn!("unexpected Get-AppxPackage output format");
        return Vec::new();
    };

    packages
        .into_iter()
        .filter_map(|pkg| {
            let name = pkg.name.as_deref()?.trim().to_string();
            let full_name = pkg.package_full_name.as_deref()?.trim().to_string();
            if name.is_empty() || full_name.is_empty() {
                return None;
            }

            let install_path = pkg.install_location.as_deref().and_then(clean_install_path);

            let install_size_bytes = install_path
                .as_deref()
                .and_then(|p| bounded_dir_size_if_safe(Path::new(p)));

            let executable_path = install_path
                .as_deref()
                .and_then(|p| find_primary_exe_in_dir(Path::new(p), &name));

            let is_system_component =
                pkg.is_framework.unwrap_or(false) || pkg.non_removable.unwrap_or(false);

            let uninstall_string = Some(build_store_uninstall_command_for_pkg(&full_name));

            Some(NormalizedApp {
                name,
                version: pkg.version.filter(|s| !s.trim().is_empty()),
                publisher: pkg.publisher.filter(|s| !s.trim().is_empty()),
                install_date: None,
                install_size_bytes,
                architecture: extract_appx_arch(&full_name),
                install_path,
                registry_path: format!("appx:{full_name}"),
                executable_path,
                uninstall_string,
                quiet_uninstall_string: None,
                modify_path: None,
                icon_path: None,
                source: "store",
                is_system_component,
            })
        })
        .collect()
}

fn strip_ansi_codes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for nc in chars.by_ref() {
                    if ('@'..='~').contains(&nc) {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn preprocess_terminal_line(raw_line: &str) -> String {
    let no_ansi = strip_ansi_codes(raw_line);
    let last_frame = no_ansi
        .rsplit('\r')
        .find(|seg| !seg.trim().is_empty())
        .unwrap_or("");
    last_frame.to_string()
}

fn find_header_col_starts(header: &str) -> Vec<usize> {
    let mut starts = Vec::new();
    let mut in_word = false;
    for (idx, ch) in header.chars().enumerate() {
        if ch.is_whitespace() {
            in_word = false;
        } else if !in_word {
            starts.push(idx);
            in_word = true;
        }
    }
    starts
}

fn slice_chars_aligned(chars: &[char], start: usize, end: Option<usize>) -> String {
    let len = chars.len();
    if start >= len {
        return String::new();
    }
    let mut s = start.min(len);
    while s > 0 && s < len && !chars[s].is_whitespace() && !chars[s - 1].is_whitespace() {
        s -= 1;
    }
    let mut e = end.unwrap_or(len).min(len);
    if e < s {
        e = s;
    }
    while e > s && e < len && !chars[e].is_whitespace() && !chars[e - 1].is_whitespace() {
        e -= 1;
    }
    chars[s..e].iter().collect::<String>().trim().to_string()
}

fn is_winget_separator_line(line: &str) -> bool {
    let trimmed = line.trim();
    let dash_count = trimmed.chars().filter(|&c| c == '-').count();
    dash_count >= 10 && trimmed.chars().all(|c| c == '-' || c.is_whitespace())
}

fn build_winget_uninstall_command_for_id(id: &str, silent: bool) -> String {
    if silent {
        format!("winget uninstall --id \"{id}\" --silent --accept-source-agreements")
    } else {
        format!("winget uninstall --id \"{id}\" --accept-source-agreements")
    }
}

fn parse_winget_output(stdout: &str) -> Vec<NormalizedApp> {
    let cleaned_lines: Vec<String> = stdout
        .trim_start_matches('\u{feff}')
        .lines()
        .map(preprocess_terminal_line)
        .collect();

    let sep_idx = match cleaned_lines
        .iter()
        .position(|l| is_winget_separator_line(l))
    {
        Some(idx) if idx > 0 => idx,
        _ => return Vec::new(),
    };

    let header_line = (0..sep_idx)
        .rev()
        .map(|i| cleaned_lines[i].as_str())
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");

    let col_starts = find_header_col_starts(header_line);
    if col_starts.len() < 3 {
        return Vec::new();
    }

    let name_col = col_starts[0];
    let id_col = col_starts[1];
    let ver_col = col_starts[2];
    let after_ver_col = col_starts.get(3).copied();

    let mut apps = Vec::new();
    for line in &cleaned_lines[sep_idx + 1..] {
        if line.trim().is_empty() {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let name = slice_chars_aligned(&chars, name_col, Some(id_col));
        let id = slice_chars_aligned(&chars, id_col, Some(ver_col));
        let version = slice_chars_aligned(&chars, ver_col, after_ver_col);

        if name.is_empty()
            || id.is_empty()
            || id.contains(char::is_whitespace)
            || id.ends_with(':')
            || id.ends_with('.')
        {
            continue;
        }

        let lower_line = line.to_ascii_lowercase();
        if lower_line.contains("upgrades available") || lower_line.contains("upgrade available") {
            break;
        }

        // `winget list` emits local `ARP\...` and `MSIX\...` fallback rows for
        // packages already collected directly from Registry and AppX sources.
        let id_upper = id.to_ascii_uppercase();
        if id_upper.starts_with("ARP\\") || id_upper.starts_with("MSIX\\") {
            continue;
        }

        apps.push(NormalizedApp {
            name,
            version: if version.is_empty() {
                None
            } else {
                Some(version)
            },
            publisher: None,
            install_date: None,
            install_size_bytes: None,
            architecture: None,
            install_path: None,
            registry_path: format!("winget:{id}"),
            executable_path: None,
            uninstall_string: Some(build_winget_uninstall_command_for_id(&id, true)),
            quiet_uninstall_string: None,
            modify_path: None,
            icon_path: None,
            source: "winget",
            is_system_component: false,
        });
    }

    apps
}

fn portable_scan_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let base = PathBuf::from(profile);
        roots.push(base.join("Downloads"));
        roots.push(base.join("Desktop"));
        roots.push(base.join("Portable"));
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        roots.push(PathBuf::from(local_app_data).join("Programs"));
    }
    roots
}

fn is_shared_portable_root(path: &Path) -> bool {
    let norm = normalize_path_key(path);
    portable_scan_roots()
        .iter()
        .any(|r| normalize_path_key(r) == norm)
}

fn is_dir_covered_by_existing(dir: &Path, covered_paths: &[String]) -> bool {
    let dir_norm = normalize_path_key(dir);
    if dir_norm.is_empty() {
        return false;
    }
    covered_paths
        .iter()
        .any(|cov| dir_norm == *cov || dir_norm.starts_with(&format!("{cov}\\")))
}

fn discover_portable_apps_in_roots(
    roots: &[PathBuf],
    covered_install_paths: &[PathBuf],
) -> Vec<NormalizedApp> {
    let covered_norms: Vec<String> = covered_install_paths
        .iter()
        .filter(|p| !safety::is_protected_fs_path(p))
        .map(|p| normalize_path_key(p))
        .filter(|s| !s.is_empty())
        .collect();

    let mut discovered = Vec::new();
    let mut seen_exes: HashSet<String> = HashSet::new();

    for root in roots {
        if !root.is_dir() {
            continue;
        }
        let root_norm = normalize_path_key(root);

        for entry in walkdir::WalkDir::new(root)
            .min_depth(1)
            .max_depth(2)
            .follow_links(false)
            .into_iter()
            .filter_map(Result::ok)
        {
            if entry.path_is_symlink() || !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let is_exe = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
            if !is_exe {
                continue;
            }

            let Some(parent) = path.parent() else {
                continue;
            };
            if is_dir_covered_by_existing(parent, &covered_norms) {
                continue;
            }

            let exe_str = path.to_string_lossy().to_string();
            let exe_key = normalize_path_key(path);
            if !seen_exes.insert(exe_key) {
                continue;
            }

            let name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Portable App")
                .to_string();

            let parent_norm = normalize_path_key(parent);
            let parent_str = parent.to_string_lossy().to_string();

            let install_size_bytes =
                if parent_norm == root_norm || safety::is_protected_fs_path(parent) {
                    path.metadata()
                        .ok()
                        .map(|m| i64::try_from(m.len()).unwrap_or(i64::MAX))
                } else {
                    bounded_dir_size_if_safe(parent)
                };

            discovered.push(NormalizedApp {
                name,
                version: None,
                publisher: None,
                install_date: None,
                install_size_bytes,
                architecture: None,
                install_path: Some(parent_str),
                registry_path: format!("portable:{exe_str}"),
                executable_path: Some(exe_str),
                uninstall_string: None,
                quiet_uninstall_string: None,
                modify_path: None,
                icon_path: None,
                source: "portable",
                is_system_component: false,
            });
        }
    }

    discovered
}

pub(crate) fn collect_all_system_apps() -> Vec<NormalizedApp> {
    let mut apps: Vec<NormalizedApp> = windows_impl::enumerate_uninstall_entries()
        .into_iter()
        .filter_map(entry_to_normalized_app)
        .collect();

    apps.extend(windows_impl::enumerate_store_apps());
    apps.extend(windows_impl::enumerate_winget_apps());

    let mut covered_paths: Vec<PathBuf> = Vec::new();
    for app in &apps {
        if let Some(ref p) = app.install_path {
            let pb = PathBuf::from(p);
            if !safety::is_protected_fs_path(&pb) {
                covered_paths.push(pb);
            }
        }
        if let Some(ref exe) = app.executable_path {
            if let Some(parent) = Path::new(exe).parent() {
                if !safety::is_protected_fs_path(parent) && !is_shared_portable_root(parent) {
                    covered_paths.push(parent.to_path_buf());
                }
            }
        }
    }

    let roots = portable_scan_roots();
    apps.extend(discover_portable_apps_in_roots(&roots, &covered_paths));
    apps
}

pub(crate) type LiveAppSignal = (String, Option<String>, Option<String>, Option<String>);

/// Fast live app metadata snapshot (Win32 Registry Uninstall + Portable roots)
/// used by the leftover scanner so newly installed or downloaded apps are never
/// misclassified as leftovers even if `installed_apps` hasn't been re-scanned.
pub(crate) fn collect_fast_live_app_signals() -> Vec<LiveAppSignal> {
    let mut apps: Vec<NormalizedApp> = windows_impl::enumerate_uninstall_entries()
        .into_iter()
        .filter_map(entry_to_normalized_app)
        .collect();

    let covered_paths: Vec<PathBuf> = apps
        .iter()
        .filter_map(|a| a.install_path.as_ref().map(PathBuf::from))
        .filter(|p| !safety::is_protected_fs_path(p))
        .collect();

    let roots = portable_scan_roots();
    apps.extend(discover_portable_apps_in_roots(&roots, &covered_paths));

    apps.into_iter()
        .map(|a| (a.name, a.publisher, a.install_path, a.executable_path))
        .collect()
}

// ---------------------------------------------------------------------
// Database scan, persistence, and query commands
// ---------------------------------------------------------------------

fn upsert_apps_and_prune(
    conn: &rusqlite::Connection,
    scan_started: &str,
    apps: Vec<NormalizedApp>,
) -> SentinelResult<(i64, usize)> {
    let tx = conn.unchecked_transaction()?;
    let mut seen_keys: HashSet<(String, &'static str)> = HashSet::new();
    let mut found = 0i64;

    {
        let mut stmt = tx.prepare(
            "INSERT INTO installed_apps (
                name, version, publisher, install_date, install_size_bytes,
                architecture, install_path, registry_path, executable_path,
                uninstall_string, quiet_uninstall_string, modify_path, icon_path,
                source, is_system_component, first_seen_at, last_seen_at
            ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9,
                ?10, ?11, ?12, ?13,
                ?14, ?15, datetime('now'), datetime('now')
            )
            ON CONFLICT(registry_path, source) DO UPDATE SET
                name = excluded.name,
                version = excluded.version,
                publisher = excluded.publisher,
                install_date = excluded.install_date,
                install_size_bytes = excluded.install_size_bytes,
                architecture = excluded.architecture,
                install_path = excluded.install_path,
                executable_path = excluded.executable_path,
                uninstall_string = excluded.uninstall_string,
                quiet_uninstall_string = excluded.quiet_uninstall_string,
                modify_path = excluded.modify_path,
                icon_path = excluded.icon_path,
                is_system_component = excluded.is_system_component,
                last_seen_at = datetime('now')",
        )?;

        for app in apps {
            if seen_keys.insert((app.registry_path.clone(), app.source)) {
                found += 1;
            }
            stmt.execute(rusqlite::params![
                app.name,
                app.version,
                app.publisher,
                app.install_date,
                app.install_size_bytes,
                app.architecture,
                app.install_path,
                app.registry_path,
                app.executable_path,
                app.uninstall_string,
                app.quiet_uninstall_string,
                app.modify_path,
                app.icon_path,
                app.source,
                app.is_system_component as i64,
            ])?;
        }
    }

    // Prune stale rows across ALL sources whose last_seen_at predates this scan.
    let pruned = tx.execute(
        "DELETE FROM installed_apps WHERE last_seen_at < ?1",
        rusqlite::params![scan_started],
    )?;

    tx.commit()?;
    Ok((found, pruned))
}

pub(crate) fn scan_installed_apps_with_sources<F>(
    conn: &rusqlite::Connection,
    collect: F,
) -> SentinelResult<Vec<InstalledApp>>
where
    F: FnOnce() -> Vec<NormalizedApp>,
{
    tracing::info!("starting installed apps scan");

    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('apps', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    let scan_started: String = conn.query_row("SELECT datetime('now')", [], |r| r.get(0))?;
    let apps = collect();

    let (found, pruned) = match upsert_apps_and_prune(conn, &scan_started, apps) {
        Ok(res) => res,
        Err(e) => {
            let _ = conn.execute(
                "UPDATE scan_history SET status = 'failed', completed_at = datetime('now') WHERE id = ?1",
                rusqlite::params![scan_id],
            );
            safety::log_action(conn, "scan", "installed_apps", false, Some(&e.to_string()));
            return Err(e);
        }
    };

    if pruned > 0 {
        tracing::info!(
            pruned,
            "removed stale installed_apps rows across all sources"
        );
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![found, scan_id],
    )?;

    safety::log_action(
        conn,
        "scan",
        "installed_apps",
        true,
        Some(&format!("{found} apps found ({pruned} stale pruned)")),
    );

    tracing::info!(found, pruned, "installed apps scan complete");
    fetch_apps_from_db(conn)
}

#[tauri::command]
pub async fn scan_installed_apps(pool: State<'_, DbPool>) -> SentinelResult<Vec<InstalledApp>> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("scan_installed_apps", move || {
        let conn = pool.get()?;
        scan_installed_apps_with_sources(&conn, collect_all_system_apps)
    })
    .await
}

/// Returns the cached list from the database without touching the
/// registry or external tools — used for fast page loads.
#[tauri::command]
pub fn get_installed_apps(pool: State<DbPool>) -> SentinelResult<Vec<InstalledApp>> {
    let conn = pool.get()?;
    fetch_apps_from_db(&conn)
}

fn row_to_installed_app(row: &rusqlite::Row<'_>) -> rusqlite::Result<InstalledApp> {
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
        modify_path: row.get(12)?,
        icon_path: row.get(13)?,
        source: row.get(14)?,
        is_system_component: row.get::<_, i64>(15)? != 0,
        first_seen_at: row.get(16)?,
        last_seen_at: row.get(17)?,
    })
}

fn fetch_apps_from_db(conn: &rusqlite::Connection) -> SentinelResult<Vec<InstalledApp>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, version, publisher, install_date, install_size_bytes,
                architecture, install_path, registry_path, executable_path,
                uninstall_string, quiet_uninstall_string, modify_path, icon_path,
                source, is_system_component, first_seen_at, last_seen_at
         FROM installed_apps
         ORDER BY name COLLATE NOCASE ASC",
    )?;

    let rows = stmt.query_map([], row_to_installed_app)?;

    let mut apps = Vec::new();
    for row in rows {
        apps.push(row?);
    }
    Ok(apps)
}

fn get_app(conn: &rusqlite::Connection, app_id: i64) -> SentinelResult<InstalledApp> {
    conn.query_row(
        "SELECT id, name, version, publisher, install_date, install_size_bytes,
                architecture, install_path, registry_path, executable_path,
                uninstall_string, quiet_uninstall_string, modify_path, icon_path,
                source, is_system_component, first_seen_at, last_seen_at
         FROM installed_apps
         WHERE id = ?1",
        rusqlite::params![app_id],
        row_to_installed_app,
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => {
            SentinelError::Other(format!("app id {app_id} not found"))
        }
        other => SentinelError::Database(other),
    })
}

// ---------------------------------------------------------------------
// App action commands
// ---------------------------------------------------------------------

fn resolve_launch_executable(app: &InstalledApp) -> Option<String> {
    if let Some(ref exe) = app.executable_path {
        let expanded = expand_env_vars(exe);
        let clean = expanded.trim().trim_matches('"');
        if !clean.is_empty() && Path::new(clean).exists() {
            return Some(clean.to_string());
        }
    }

    if let Some(ref icon) = app.icon_path {
        if let Some(exe) = extract_exe_from_display_icon(icon) {
            if Path::new(&exe).exists() {
                return Some(exe);
            }
        }
    }

    if let Some(ref dir) = app.install_path {
        if let Some(exe) = find_primary_exe_in_dir(Path::new(dir), &app.name) {
            return Some(exe);
        }
    }

    // Fallback to raw syntactically valid executable/icon path if disk check didn't match.
    app.executable_path
        .as_deref()
        .map(expand_env_vars)
        .map(|s| s.trim().trim_matches('"').to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            app.icon_path
                .as_deref()
                .and_then(extract_exe_from_display_icon)
        })
}

/// Launches the application's primary executable by checking
/// `executable_path`, then `icon_path` (if `.exe`), then the primary
/// `.exe` inside `install_path`.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn launch_app(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;

    let target = resolve_launch_executable(&app).ok_or_else(|| {
        SentinelError::Other(format!(
            "could not determine an executable to launch for '{}'",
            app.name
        ))
    })?;

    tracing::info!(app = %app.name, exe = %target, "launching app");
    match std::process::Command::new(&target).spawn() {
        Ok(_) => {
            safety::log_action(&conn, "launch", &app.name, true, Some(&target));
            Ok(())
        }
        Err(e) => {
            let msg = format!("{target}: {e}");
            safety::log_action(&conn, "launch", &app.name, false, Some(&msg));
            Err(SentinelError::from(e))
        }
    }
}

/// Runs the app's registered Modify/Repair command (`modify_path`) via `cmd /C`.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub fn modify_app(pool: State<DbPool>, app_id: i64) -> SentinelResult<()> {
    let conn = pool.get()?;
    let app = get_app(&conn, app_id)?;

    let cmd_str = app
        .modify_path
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            SentinelError::Other(format!(
                "no modify/repair command recorded for '{}'",
                app.name
            ))
        })?;

    tracing::info!(app = %app.name, cmd = %cmd_str, "running modify/repair command");

    let status = std::process::Command::new("cmd")
        .args(["/C", cmd_str.as_str()])
        .status()
        .map_err(SentinelError::from)?;

    let success = status.success();
    safety::log_action(&conn, "modify", &app.name, success, Some(&cmd_str));

    if !success {
        return Err(SentinelError::Other(format!(
            "modify command for '{}' exited with status {:?}",
            app.name,
            status.code()
        )));
    }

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
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            SentinelError::Other(format!("no install path recorded for '{}'", app.name))
        })?;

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

    if !is_registry_source(&app.source, &app.registry_path) {
        return Err(SentinelError::Registry(format!(
            "'{}' (source: {}) does not have a Windows Registry uninstall key",
            app.name, app.source
        )));
    }

    super::registry::open_regedit_at_raw(&app.registry_path).map_err(SentinelError::from)
}

fn run_store_uninstall(pkg_full_name: &str) -> std::io::Result<std::process::ExitStatus> {
    let escaped = pkg_full_name.replace('\'', "''");
    let ps_cmd = format!("Remove-AppxPackage -Package '{escaped}'");
    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
        .status()
}

fn run_winget_uninstall(pkg_id: &str, silent: bool) -> std::io::Result<std::process::ExitStatus> {
    let mut args = vec!["uninstall", "--id", pkg_id];
    if silent {
        args.push("--silent");
    }
    args.push("--accept-source-agreements");
    Command::new("winget").args(&args).status()
}

fn run_shell_command(cmd_line: &str) -> std::io::Result<std::process::ExitStatus> {
    Command::new("cmd").args(["/C", cmd_line]).status()
}

/// Runs the app's standard uninstaller according to its `source`:
/// - `portable`: removes the executable via `safety::delete_path_safe`
/// - `store`: runs PowerShell `Remove-AppxPackage`
/// - `winget`: runs `winget uninstall`
/// - `registry` / `msi`: runs `uninstall_string` via `cmd /C`
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub async fn uninstall_app(pool: State<'_, DbPool>, app_id: i64) -> SentinelResult<()> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("uninstall_app", move || {
        let conn = pool.get()?;
        uninstall_app_with_conn(&conn, app_id)
    })
    .await
}

fn uninstall_app_with_conn(conn: &rusqlite::Connection, app_id: i64) -> SentinelResult<()> {
    let app = get_app(conn, app_id)?;

    match app.source.as_str() {
        "portable" => {
            let target = app
                .executable_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    SentinelError::Other(format!(
                        "no executable path recorded for portable app '{}'",
                        app.name
                    ))
                })?;

            let use_recycle_bin = safety::get_setting_bool(conn, "use_recycle_bin", true);
            tracing::info!(app = %app.name, target, use_recycle_bin, "deleting portable app");

            match safety::delete_path_safe(Path::new(target), use_recycle_bin) {
                Ok(()) => {
                    safety::log_action(conn, "uninstall", &app.name, true, Some(target));
                    conn.execute(
                        "DELETE FROM installed_apps WHERE id = ?1",
                        rusqlite::params![app_id],
                    )?;
                    Ok(())
                }
                Err(e) => {
                    safety::log_action(
                        conn,
                        "uninstall",
                        &app.name,
                        false,
                        Some(&format!("{target}: {e}")),
                    );
                    Err(e)
                }
            }
        }
        "store" | "winget" => {
            let status = if app.source == "store" {
                if let Some(pkg) = app.registry_path.strip_prefix("appx:") {
                    tracing::info!(app = %app.name, pkg, "removing Store/AppX package");
                    run_store_uninstall(pkg)?
                } else {
                    let cmd_line = app.uninstall_string.as_deref().ok_or_else(|| {
                        SentinelError::Other(format!(
                            "no uninstall command recorded for '{}'",
                            app.name
                        ))
                    })?;
                    run_shell_command(cmd_line)?
                }
            } else if let Some(pkg_id) = app.registry_path.strip_prefix("winget:") {
                tracing::info!(app = %app.name, id = pkg_id, "running winget uninstall");
                run_winget_uninstall(pkg_id, true)?
            } else {
                let cmd_line = app.uninstall_string.as_deref().ok_or_else(|| {
                    SentinelError::Other(format!(
                        "no uninstall command recorded for '{}'",
                        app.name
                    ))
                })?;
                run_shell_command(cmd_line)?
            };

            let detail = app
                .uninstall_string
                .clone()
                .unwrap_or_else(|| app.registry_path.clone());
            let success = status.success();
            safety::log_action(conn, "uninstall", &app.name, success, Some(&detail));

            if !success {
                return Err(SentinelError::Other(format!(
                    "{} uninstaller for '{}' exited with status {:?}",
                    app.source,
                    app.name,
                    status.code()
                )));
            }
            conn.execute(
                "DELETE FROM installed_apps WHERE id = ?1",
                rusqlite::params![app_id],
            )?;
            Ok(())
        }
        _ => {
            let command_line = app.uninstall_string.clone().ok_or_else(|| {
                SentinelError::Other(format!("no uninstall string recorded for '{}'", app.name))
            })?;

            tracing::info!(app = %app.name, cmd = %command_line, "running uninstaller");

            let status = run_shell_command(&command_line)?;
            let success = status.success();
            safety::log_action(conn, "uninstall", &app.name, success, Some(&command_line));

            if !success {
                return Err(SentinelError::Other(format!(
                    "uninstaller for '{}' exited with status {:?}",
                    app.name,
                    status.code()
                )));
            }

            Ok(())
        }
    }
}

// ---------------------------------------------------------------------
// Feature 2: Advanced Uninstaller
// ---------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UninstallMode {
    Normal,
    Silent,
    Force,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct AdvancedUninstallOptions {
    pub mode: UninstallMode,
    pub create_restore_point: bool,
    pub remove_leftovers: bool,
    #[serde(default)]
    pub use_recycle_bin: Option<bool>,
    #[serde(default)]
    pub dry_run: Option<bool>,
    #[serde(default)]
    pub scan_leftovers_after: Option<bool>,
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
    pub registry_backup_file: Option<String>,
    pub leftovers_detected: usize,
    pub dry_run: bool,
    pub warnings: Vec<String>,
}

/// Best-effort translation of a normal `UninstallString` into a silent
/// one when no `QuietUninstallString` was provided.
fn build_silent_command_line(
    uninstall_string: &str,
    quiet_uninstall_string: &Option<String>,
) -> (String, bool) {
    if let Some(quiet) = quiet_uninstall_string {
        if !quiet.trim().is_empty() {
            return (quiet.clone(), false);
        }
    }

    let lower = uninstall_string.to_lowercase();

    if lower.contains("msiexec") {
        let silenced = uninstall_string.replace("/I", "/X").replace("/i", "/x");
        return (format!("{silenced} /quiet /norestart"), true);
    }

    if lower.contains("unins000.exe") || lower.contains("uninst.exe") {
        return (
            format!("{uninstall_string} /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"),
            true,
        );
    }

    (format!("{uninstall_string} /S"), true)
}

fn plan_uninstall_command(app: &InstalledApp, mode: UninstallMode) -> (Option<String>, bool) {
    match app.source.as_str() {
        "portable" => (None, false),
        "store" => {
            if let Some(pkg) = app.registry_path.strip_prefix("appx:") {
                (Some(build_store_uninstall_command_for_pkg(pkg)), false)
            } else {
                (app.uninstall_string.clone(), false)
            }
        }
        "winget" => {
            if let Some(pkg_id) = app.registry_path.strip_prefix("winget:") {
                let silent = !matches!(mode, UninstallMode::Normal);
                (
                    Some(build_winget_uninstall_command_for_id(pkg_id, silent)),
                    false,
                )
            } else {
                (app.uninstall_string.clone(), false)
            }
        }
        _ => match mode {
            UninstallMode::Normal => (app.uninstall_string.clone(), false),
            UninstallMode::Silent | UninstallMode::Force => match &app.uninstall_string {
                Some(base) => {
                    let (cmd, heuristic) =
                        build_silent_command_line(base, &app.quiet_uninstall_string);
                    (Some(cmd), heuristic)
                }
                None => (None, false),
            },
        },
    }
}

fn run_planned_uninstaller(
    app: &InstalledApp,
    mode: UninstallMode,
    command_line: &Option<String>,
    use_recycle_bin: bool,
    warnings: &mut Vec<String>,
) -> (bool, bool) {
    match app.source.as_str() {
        "portable" => match &app.executable_path {
            Some(exe) if !exe.trim().is_empty() => {
                let exe_path = Path::new(exe);
                if !exe_path.exists() {
                    warnings.push(format!("Portable executable does not exist: {exe}"));
                    (false, false)
                } else {
                    match safety::delete_path_safe(exe_path, use_recycle_bin) {
                        Ok(()) => (true, true),
                        Err(e) => {
                            warnings
                                .push(format!("Could not delete portable executable {exe}: {e}"));
                            (true, false)
                        }
                    }
                }
            }
            _ => {
                warnings.push(format!(
                    "'{}' has no recorded portable executable path.",
                    app.name
                ));
                (false, false)
            }
        },
        "store" => {
            if let Some(pkg) = app.registry_path.strip_prefix("appx:") {
                tracing::info!(app = %app.name, pkg, "removing Store/AppX package");
                match run_store_uninstall(pkg) {
                    Ok(s) => (true, s.success()),
                    Err(e) => {
                        warnings.push(format!(
                            "Failed to launch PowerShell Remove-AppxPackage: {e}"
                        ));
                        (false, false)
                    }
                }
            } else if let Some(cmd) = command_line {
                match run_shell_command(cmd) {
                    Ok(s) => (true, s.success()),
                    Err(e) => {
                        warnings.push(format!("Failed to launch uninstaller: {e}"));
                        (false, false)
                    }
                }
            } else {
                warnings.push(format!(
                    "'{}' has no recorded Store uninstall command.",
                    app.name
                ));
                (false, false)
            }
        }
        "winget" => {
            if let Some(pkg_id) = app.registry_path.strip_prefix("winget:") {
                let silent = !matches!(mode, UninstallMode::Normal);
                tracing::info!(app = %app.name, id = pkg_id, silent, "running winget uninstall");
                match run_winget_uninstall(pkg_id, silent) {
                    Ok(s) => (true, s.success()),
                    Err(e) => {
                        warnings.push(format!("Failed to launch winget uninstall: {e}"));
                        (false, false)
                    }
                }
            } else if let Some(cmd) = command_line {
                match run_shell_command(cmd) {
                    Ok(s) => (true, s.success()),
                    Err(e) => {
                        warnings.push(format!("Failed to launch uninstaller: {e}"));
                        (false, false)
                    }
                }
            } else {
                warnings.push(format!(
                    "'{}' has no recorded WinGet uninstall command.",
                    app.name
                ));
                (false, false)
            }
        }
        _ => match command_line {
            Some(cmd) => {
                tracing::info!(app = %app.name, cmd, "running uninstaller");
                match run_shell_command(cmd) {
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
        },
    }
}

pub(crate) fn advanced_uninstall_app_with_conn(
    conn: &rusqlite::Connection,
    app_id: i64,
    options: AdvancedUninstallOptions,
) -> SentinelResult<AdvancedUninstallReport> {
    let app = get_app(conn, app_id)?;
    let mut warnings = Vec::new();

    let dry_run = options
        .dry_run
        .unwrap_or_else(|| safety::get_setting_bool(conn, "dry_run_mode", false));
    let use_recycle_bin = options
        .use_recycle_bin
        .unwrap_or_else(|| safety::get_setting_bool(conn, "use_recycle_bin", true));
    let auto_reg_backup = safety::get_setting_bool(conn, "auto_reg_backup", true);
    let scan_leftovers_after = options.scan_leftovers_after.unwrap_or(true);
    let should_clean = options.remove_leftovers || matches!(options.mode, UninstallMode::Force);

    tracing::info!(
        app = %app.name,
        source = %app.source,
        mode = ?options.mode,
        dry_run,
        use_recycle_bin,
        "starting advanced uninstall"
    );

    let (command_line, used_silent_heuristic) = plan_uninstall_command(&app, options.mode);

    if used_silent_heuristic {
        warnings.push(
            "No QuietUninstallString was registered by this program; a common silent flag was guessed and may not be honored by this specific installer.".to_string(),
        );
    }

    if dry_run {
        if options.create_restore_point {
            warnings.push("Dry run: skipped creating System Restore point.".to_string());
        }
        if app.source == "portable" {
            if let Some(ref exe) = app.executable_path {
                warnings.push(format!(
                    "Dry run: would delete portable executable '{exe}' (use_recycle_bin={use_recycle_bin})."
                ));
            } else {
                warnings.push("Dry run: no portable executable path recorded.".to_string());
            }
        } else if let Some(ref cmd) = command_line {
            warnings.push(format!("Dry run: would execute uninstaller command: {cmd}"));
        } else {
            warnings.push(format!(
                "Dry run: '{}' has no recorded uninstall command.",
                app.name
            ));
        }

        if should_clean {
            if is_registry_source(&app.source, &app.registry_path) {
                if safety::is_protected_registry_path(&app.registry_path) {
                    warnings.push(format!(
                        "Dry run: would refuse to delete protected registry path '{}'.",
                        app.registry_path
                    ));
                } else if auto_reg_backup {
                    warnings.push(format!(
                        "Dry run: would back up and delete registry key '{}'.",
                        app.registry_path
                    ));
                } else {
                    warnings.push(format!(
                        "Dry run: would delete registry key '{}'.",
                        app.registry_path
                    ));
                }
            }

            if let Some(ref install_path) = app.install_path {
                let p = Path::new(install_path);
                if safety::is_protected_fs_path(p)
                    || (app.source == "portable" && is_shared_portable_root(p))
                {
                    warnings.push(format!(
                        "Dry run: would skip protected/shared install path '{install_path}'."
                    ));
                } else if p.exists() {
                    warnings.push(format!(
                        "Dry run: would delete install folder '{install_path}' (use_recycle_bin={use_recycle_bin})."
                    ));
                }
            }
        }

        safety::log_action(
            conn,
            "uninstall",
            &app.name,
            true,
            Some(&format!(
                "dry_run: {}",
                command_line.as_deref().unwrap_or("<no command>")
            )),
        );

        return Ok(AdvancedUninstallReport {
            app_name: app.name,
            restore_point_requested: options.create_restore_point,
            restore_point_created: false,
            uninstaller_command: command_line,
            uninstaller_ran: false,
            uninstaller_success: false,
            used_silent_heuristic,
            registry_key_removed: false,
            install_folder_removed: false,
            registry_backup_file: None,
            leftovers_detected: 0,
            dry_run: true,
            warnings,
        });
    }

    let restore_point_created = if options.create_restore_point {
        match restore::create_restore_point(&format!("Sentinel: before uninstalling {}", app.name))
        {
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

    let (uninstaller_ran, uninstaller_success) = run_planned_uninstaller(
        &app,
        options.mode,
        &command_line,
        use_recycle_bin,
        &mut warnings,
    );

    let treat_as_success = uninstaller_success || matches!(options.mode, UninstallMode::Force);

    let action_detail = command_line
        .clone()
        .or_else(|| app.executable_path.clone())
        .unwrap_or_else(|| "<no command>".to_string());
    safety::log_action(
        conn,
        "uninstall",
        &app.name,
        uninstaller_success,
        Some(&action_detail),
    );

    let mut registry_key_removed = false;
    let mut install_folder_removed = false;
    let mut registry_backup_file: Option<String> = None;

    if should_clean && treat_as_success {
        if is_registry_source(&app.source, &app.registry_path) {
            if safety::is_protected_registry_path(&app.registry_path) {
                warnings.push(format!(
                    "Refused to remove protected registry path: {}",
                    app.registry_path
                ));
            } else {
                if auto_reg_backup {
                    match super::registry::backup_key_with_conn(
                        conn,
                        &app.registry_path,
                        None,
                        "uninstall",
                    ) {
                        Ok(entry) => {
                            registry_backup_file = Some(entry.backup_file);
                        }
                        Err(e) => {
                            warnings.push(format!(
                                "Could not back up registry key {}: {e}",
                                app.registry_path
                            ));
                        }
                    }
                }

                match super::registry::delete_registry_key_raw(&app.registry_path) {
                    Ok(()) => {
                        registry_key_removed = true;
                    }
                    Err(e) => {
                        warnings.push(format!(
                            "Could not remove registry key {}: {e}",
                            app.registry_path
                        ));
                    }
                }
            }
        }

        if let Some(install_path) = &app.install_path {
            let path = Path::new(install_path);
            if path.exists() {
                if app.source == "portable"
                    && (safety::is_protected_fs_path(path) || is_shared_portable_root(path))
                {
                    tracing::debug!(
                        install_path,
                        "skipping shared/protected parent directory for portable app"
                    );
                } else if safety::is_protected_fs_path(path) {
                    warnings.push(format!(
                        "Refused to delete protected folder: {install_path}"
                    ));
                } else {
                    match safety::delete_path_safe(path, use_recycle_bin) {
                        Ok(()) => install_folder_removed = true,
                        Err(e) => warnings.push(format!(
                            "Could not remove install folder {install_path}: {e}"
                        )),
                    }
                }
            }
        }

        safety::log_action(
            conn,
            "delete_leftover",
            &app.name,
            registry_key_removed || install_folder_removed,
            Some(&format!(
                "registry_removed={registry_key_removed}, folder_removed={install_folder_removed}, recycle_bin={use_recycle_bin}"
            )),
        );
    }

    if treat_as_success {
        conn.execute(
            "DELETE FROM installed_apps WHERE id = ?1",
            rusqlite::params![app_id],
        )?;
    }

    let leftovers_detected = if scan_leftovers_after && !dry_run && treat_as_success {
        match super::leftovers::scan_leftovers_for_app_conn(
            conn,
            &app.name,
            app.publisher.as_deref(),
            app.install_path.as_deref(),
        ) {
            Ok(items) => items.len(),
            Err(e) => {
                warnings.push(format!("Post-uninstall leftover scan failed: {e}"));
                0
            }
        }
    } else {
        0
    };

    tracing::info!(
        app = %app.name,
        uninstaller_success,
        registry_key_removed,
        install_folder_removed,
        leftovers_detected,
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
        registry_backup_file,
        leftovers_detected,
        dry_run: false,
        warnings,
    })
}

/// Runs an uninstall with the requested mode, optionally creating a
/// restore point first, backing up & cleaning up the app's own registry key /
/// install folder afterward, and running a targeted post-uninstall leftover scan.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub async fn advanced_uninstall_app(
    pool: State<'_, DbPool>,
    app_id: i64,
    options: AdvancedUninstallOptions,
) -> SentinelResult<AdvancedUninstallReport> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("advanced_uninstall_app", move || {
        let conn = pool.get()?;
        advanced_uninstall_app_with_conn(&conn, app_id, options)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "sentinel_apps_test_{tag}_{}_{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn build_silent_command_line_covers_all_installers() {
        let (cmd, heuristic) = build_silent_command_line(
            r#""C:\App\uninst.exe""#,
            &Some(r#""C:\App\uninst.exe" /SILENT"#.to_string()),
        );
        assert_eq!(cmd, r#""C:\App\uninst.exe" /SILENT"#);
        assert!(!heuristic);

        // Blank QuietUninstallString falls back to heuristics.
        let (cmd, heuristic) =
            build_silent_command_line("MsiExec.exe /I{ABC-123}", &Some("   ".to_string()));
        assert_eq!(cmd, "MsiExec.exe /X{ABC-123} /quiet /norestart");
        assert!(heuristic);

        let (cmd, heuristic) = build_silent_command_line("msiexec /i{DEF-456}", &None);
        assert_eq!(cmd, "msiexec /x{DEF-456} /quiet /norestart");
        assert!(heuristic);

        let (cmd, heuristic) =
            build_silent_command_line(r#""C:\Program Files\Demo\unins000.exe""#, &None);
        assert_eq!(
            cmd,
            r#""C:\Program Files\Demo\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"#
        );
        assert!(heuristic);

        let (cmd, heuristic) =
            build_silent_command_line(r#""C:\Program Files\Demo\uninst.exe""#, &None);
        assert!(cmd.contains("/VERYSILENT"));
        assert!(heuristic);

        let (cmd, heuristic) =
            build_silent_command_line(r#""C:\Program Files\Custom\remover.exe""#, &None);
        assert_eq!(cmd, r#""C:\Program Files\Custom\remover.exe" /S"#);
        assert!(heuristic);
    }

    #[test]
    fn normalize_entry_filters_empty_and_hotfixes_and_detects_msi_and_size() {
        let missing_name = RawUninstallEntry {
            registry_path: r"HKLM\...\Empty".to_string(),
            display_name: Some("   ".to_string()),
            ..Default::default()
        };
        assert!(normalize_entry(missing_name).is_none());

        let hotfix = RawUninstallEntry {
            registry_path: r"HKLM\...\KB5001".to_string(),
            display_name: Some("Security Update".to_string()),
            parent_key_name: Some("ParentProduct".to_string()),
            ..Default::default()
        };
        assert!(normalize_entry(hotfix).is_none());

        let tmp = temp_test_dir("norm_size");
        std::fs::write(tmp.join("AppMain.exe"), vec![b'x'; 256]).unwrap();
        std::fs::write(tmp.join("unins000.exe"), vec![b'y'; 128]).unwrap();

        let sys_msi = RawUninstallEntry {
            registry_path: r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{111}"
                .to_string(),
            display_name: Some("Runtime Redist".to_string()),
            display_version: Some("1.2.3".to_string()),
            publisher: Some("Contoso".to_string()),
            estimated_size_kb: None,
            install_location: Some(tmp.to_string_lossy().to_string()),
            uninstall_string: Some("MsiExec.exe /I{111}".to_string()),
            modify_path: Some("MsiExec.exe /I{111} /modify".to_string()),
            display_icon: Some(r#""C:\Icons\icon.ico",0"#.to_string()),
            system_component: true,
            windows_installer: true,
            architecture: "x64",
            ..Default::default()
        };

        let norm = entry_to_normalized_app(sys_msi).expect("system MSI entry should be kept");
        assert_eq!(norm.source, "msi");
        assert!(norm.is_system_component);
        assert_eq!(norm.install_size_bytes, Some(384));
        assert_eq!(
            norm.modify_path.as_deref(),
            Some("MsiExec.exe /I{111} /modify")
        );
        // DisplayIcon was .ico so it fell back to primary .exe in InstallLocation (ignoring unins000.exe)
        assert!(norm
            .executable_path
            .as_deref()
            .unwrap_or("")
            .ends_with("AppMain.exe"));

        // Non-MSI with DisplayIcon .exe and explicit EstimatedSize
        let reg_app = RawUninstallEntry {
            registry_path: r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\DemoApp"
                .to_string(),
            display_name: Some("Demo App".to_string()),
            estimated_size_kb: Some(100),
            display_icon: Some(r#""C:\Apps\Demo\demo.exe",0"#.to_string()),
            uninstall_string: Some(r#""C:\Apps\Demo\uninst.exe""#.to_string()),
            architecture: "user",
            ..Default::default()
        };
        let norm2 = entry_to_normalized_app(reg_app).unwrap();
        assert_eq!(norm2.source, "registry");
        assert_eq!(norm2.install_size_bytes, Some(100 * 1024));
        assert_eq!(
            norm2.executable_path.as_deref(),
            Some(r"C:\Apps\Demo\demo.exe")
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_appx_json_array_and_single_object() {
        let single_json = r#"{"Name":"Contoso.Tool","PackageFullName":"Contoso.Tool_2.0.0.0_x64__8wekyb3d8bbwe","Publisher":"CN=Contoso","Version":"2.0.0.0","InstallLocation":null,"NonRemovable":false,"IsFramework":null}"#;
        let single = parse_appx_json(single_json);
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].source, "store");
        assert_eq!(
            single[0].registry_path,
            "appx:Contoso.Tool_2.0.0.0_x64__8wekyb3d8bbwe"
        );
        assert_eq!(single[0].architecture.as_deref(), Some("x64"));
        assert!(!single[0].is_system_component);
        assert!(single[0]
            .uninstall_string
            .as_deref()
            .unwrap()
            .contains("Remove-AppxPackage"));

        let array_json = r#"[
            {"Name":"Microsoft.VCLibs.140","PackageFullName":"Microsoft.VCLibs.140_14.0_arm64__8wekyb3d8bbwe","Publisher":"CN=Microsoft","Version":"14.0","InstallLocation":"","NonRemovable":false,"IsFramework":true},
            {"Name":"Microsoft.WindowsStore","PackageFullName":"Microsoft.WindowsStore_22401_neutral__8wekyb3d8bbwe","Publisher":"CN=Microsoft","Version":"22401","InstallLocation":"","NonRemovable":true,"IsFramework":false}
        ]"#;
        let arr = parse_appx_json(array_json);
        assert_eq!(arr.len(), 2);
        assert!(arr[0].is_system_component);
        assert_eq!(arr[0].architecture.as_deref(), Some("arm64"));
        assert!(arr[1].is_system_component);
        assert_eq!(arr[1].architecture.as_deref(), Some("neutral"));

        assert!(parse_appx_json("").is_empty());
        assert!(parse_appx_json("not json").is_empty());
    }

    #[test]
    fn parses_winget_table_with_spinner_frames_and_utf8_columns() {
        let sample = "\u{feff}   - \r   \\ \r   | \r   / \rName                                    Id                                       Version         Available     Source\n\
----------------------------------------------------------------------------------------------------------------------------------\n\
7-Zip 24.08 (x64)                       7zip.7zip                                24.08                         winget\n\
µTorrent – Classic                      BitTorrent.uTorrent                      3.6.0                         winget\n\
Visual Studio Code                      Microsoft.VisualStudioCode               1.95.0          1.96.0        winget\n\
Microsoft Visual C++ Redist             ARP\\Machine\\X64\\{12345}                 14.40.0\n\
2 upgrades available.\n";

        let parsed = parse_winget_output(sample);
        assert_eq!(parsed.len(), 3);

        assert_eq!(parsed[0].name, "7-Zip 24.08 (x64)");
        assert_eq!(parsed[0].registry_path, "winget:7zip.7zip");
        assert_eq!(parsed[0].version.as_deref(), Some("24.08"));
        assert_eq!(parsed[0].source, "winget");
        assert_eq!(
            parsed[0].uninstall_string.as_deref(),
            Some("winget uninstall --id \"7zip.7zip\" --silent --accept-source-agreements")
        );

        assert_eq!(parsed[1].name, "µTorrent – Classic");
        assert_eq!(parsed[1].registry_path, "winget:BitTorrent.uTorrent");
        assert_eq!(parsed[1].version.as_deref(), Some("3.6.0"));

        assert_eq!(parsed[2].name, "Visual Studio Code");
        assert_eq!(parsed[2].registry_path, "winget:Microsoft.VisualStudioCode");
        assert_eq!(parsed[2].version.as_deref(), Some("1.95.0"));
    }

    #[test]
    fn discovers_portable_exes_and_skips_covered_and_too_deep() {
        let root = temp_test_dir("portable_scan");
        let covered_dir = root.join("InstalledAlready");
        let portable_sub = root.join("Sysinternals");
        let nested_too_deep = portable_sub.join("deep");

        std::fs::create_dir_all(&covered_dir).unwrap();
        std::fs::create_dir_all(&nested_too_deep).unwrap();

        // Depth 1 directly in root (should have size = exe size only)
        std::fs::write(root.join("rufus.exe"), vec![b'a'; 120]).unwrap();
        // Depth 2 in uncovered subfolder (should have size = folder size)
        std::fs::write(portable_sub.join("procexp64.exe"), vec![b'b'; 300]).unwrap();
        std::fs::write(portable_sub.join("readme.txt"), vec![b'c'; 50]).unwrap();
        // Depth 2 in already-covered install_path (should be skipped)
        std::fs::write(covered_dir.join("code.exe"), vec![b'd'; 400]).unwrap();
        // Depth 3 (should be ignored because max_depth=2)
        std::fs::write(nested_too_deep.join("hidden.exe"), vec![b'e'; 200]).unwrap();

        let found = discover_portable_apps_in_roots(std::slice::from_ref(&root), &[covered_dir]);
        assert_eq!(found.len(), 2);

        let rufus = found.iter().find(|a| a.name == "rufus").unwrap();
        assert_eq!(rufus.source, "portable");
        assert_eq!(rufus.install_size_bytes, Some(120));
        assert_eq!(
            rufus.install_path.as_deref(),
            Some(root.to_string_lossy().as_ref())
        );

        let procexp = found.iter().find(|a| a.name == "procexp64").unwrap();
        assert_eq!(procexp.source, "portable");
        // Includes procexp64.exe (300) + readme.txt (50) + nested hidden.exe (200)
        assert_eq!(procexp.install_size_bytes, Some(550));
        assert_eq!(
            procexp.registry_path,
            format!("portable:{}", portable_sub.join("procexp64.exe").display())
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn scan_persists_all_sources_prunes_stale_and_advanced_uninstall_dry_run_preserves_state() {
        let tmp = temp_test_dir("db_flow");
        let db_path = tmp.join("sentinel_test.db");
        let pool = init_pool_at(&db_path).expect("init_pool_at");
        let conn = pool.get().unwrap();

        // Seed stale rows across multiple sources with old last_seen_at.
        conn.execute(
            "INSERT INTO installed_apps (name, registry_path, source, first_seen_at, last_seen_at)
             VALUES ('OldWinGet', 'winget:Old.Pkg', 'winget', '2020-01-01 00:00:00', '2020-01-01 00:00:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO installed_apps (name, registry_path, source, first_seen_at, last_seen_at)
             VALUES ('OldStore', 'appx:Old.Store_1.0_x64__abc', 'store', '2020-01-01 00:00:00', '2020-01-01 00:00:00')",
            [],
        )
        .unwrap();

        let app_dir = tmp.join("DemoApp");
        std::fs::create_dir_all(&app_dir).unwrap();
        let app_exe = app_dir.join("demo.exe");
        std::fs::write(&app_exe, b"MZ").unwrap();

        let apps = scan_installed_apps_with_sources(&conn, || {
            vec![
                NormalizedApp {
                    name: "Alpha Registry".to_string(),
                    version: Some("1.0".to_string()),
                    publisher: Some("Acme".to_string()),
                    install_date: Some("20250101".to_string()),
                    install_size_bytes: Some(4096),
                    architecture: Some("x64".to_string()),
                    install_path: Some(app_dir.to_string_lossy().to_string()),
                    registry_path:
                        r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Alpha"
                            .to_string(),
                    executable_path: Some(app_exe.to_string_lossy().to_string()),
                    uninstall_string: Some(r#""C:\Alpha\uninst.exe""#.to_string()),
                    quiet_uninstall_string: None,
                    modify_path: Some(r#""C:\Alpha\uninst.exe" /modify"#.to_string()),
                    icon_path: Some(app_exe.to_string_lossy().to_string()),
                    source: "registry",
                    is_system_component: false,
                },
                NormalizedApp {
                    name: "Beta Portable".to_string(),
                    version: None,
                    publisher: None,
                    install_date: None,
                    install_size_bytes: Some(2),
                    architecture: None,
                    install_path: Some(app_dir.to_string_lossy().to_string()),
                    registry_path: format!("portable:{}", app_exe.display()),
                    executable_path: Some(app_exe.to_string_lossy().to_string()),
                    uninstall_string: None,
                    quiet_uninstall_string: None,
                    modify_path: None,
                    icon_path: None,
                    source: "portable",
                    is_system_component: false,
                },
            ]
        })
        .unwrap();

        // Both stale rows ('winget', 'store') must have been pruned!
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].name, "Alpha Registry");
        assert_eq!(
            apps[0].modify_path.as_deref(),
            Some(r#""C:\Alpha\uninst.exe" /modify"#)
        );
        assert_eq!(apps[1].name, "Beta Portable");

        let (scan_status, scan_count): (String, i64) = conn
            .query_row(
                "SELECT status, items_found FROM scan_history WHERE scan_type = 'apps' ORDER BY id DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(scan_status, "completed");
        assert_eq!(scan_count, 2);

        // Verify dry_run via global setting (`dry_run_mode = 'true'`).
        safety::set_setting(&conn, "dry_run_mode", "true").unwrap();
        let report = advanced_uninstall_app_with_conn(
            &conn,
            apps[0].id,
            AdvancedUninstallOptions {
                mode: UninstallMode::Force,
                create_restore_point: true,
                remove_leftovers: true,
                use_recycle_bin: Some(false),
                dry_run: None,
                scan_leftovers_after: Some(false),
            },
        )
        .unwrap();

        assert!(report.dry_run);
        assert!(!report.uninstaller_ran);
        assert!(!report.restore_point_created);
        assert!(!report.registry_key_removed);
        assert!(!report.install_folder_removed);
        assert_eq!(report.leftovers_detected, 0);
        assert_eq!(
            report.uninstaller_command.as_deref(),
            Some(r#""C:\Alpha\uninst.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"#)
        );
        // Nothing deleted in dry-run!
        assert!(app_exe.exists());
        assert!(get_app(&conn, apps[0].id).is_ok());

        // Now run live uninstall on the portable app (permanently deleting the temp dir).
        let live_report = advanced_uninstall_app_with_conn(
            &conn,
            apps[1].id,
            AdvancedUninstallOptions {
                mode: UninstallMode::Normal,
                create_restore_point: false,
                remove_leftovers: true,
                use_recycle_bin: Some(false),
                dry_run: Some(false),
                scan_leftovers_after: Some(false),
            },
        )
        .unwrap();
        assert!(!live_report.dry_run);
        assert!(live_report.uninstaller_ran);
        assert!(live_report.uninstaller_success);
        assert!(live_report.install_folder_removed);
        assert!(!app_dir.exists());
        assert!(get_app(&conn, apps[1].id).is_err());

        drop(conn);
        drop(pool);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn resolve_launch_executable_prefers_exe_then_icon_then_install_dir() {
        let dir = temp_test_dir("launch_resolve");
        let primary_exe = dir.join("MyApp.exe");
        let icon_exe = dir.join("IconHost.exe");
        std::fs::write(&primary_exe, b"MZ").unwrap();
        std::fs::write(&icon_exe, b"MZ").unwrap();

        let mut app = InstalledApp {
            id: 1,
            name: "My App".to_string(),
            version: None,
            publisher: None,
            install_date: None,
            install_size_bytes: None,
            architecture: None,
            install_path: Some(dir.to_string_lossy().to_string()),
            registry_path: "portable:demo".to_string(),
            executable_path: Some(primary_exe.to_string_lossy().to_string()),
            uninstall_string: None,
            quiet_uninstall_string: None,
            modify_path: None,
            icon_path: Some(format!("\"{}\",0", icon_exe.display())),
            source: "portable".to_string(),
            is_system_component: false,
            first_seen_at: String::new(),
            last_seen_at: String::new(),
        };

        assert_eq!(
            resolve_launch_executable(&app).as_deref(),
            Some(primary_exe.to_string_lossy().as_ref())
        );

        app.executable_path = None;
        assert_eq!(
            resolve_launch_executable(&app).as_deref(),
            Some(icon_exe.to_string_lossy().as_ref())
        );

        app.icon_path = Some(r"C:\missing\icon.ico,0".to_string());
        assert_eq!(
            resolve_launch_executable(&app).as_deref(),
            Some(primary_exe.to_string_lossy().as_ref())
        );

        assert!(!is_registry_source("store", "appx:Pkg"));
        assert!(!is_registry_source("winget", "winget:Pkg"));
        assert!(!is_registry_source("portable", r"portable:C:\foo.exe"));
        assert!(is_registry_source(
            "msi",
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{1}"
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
