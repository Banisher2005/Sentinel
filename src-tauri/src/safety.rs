use std::path::Path;

use crate::error::{SentinelError, SentinelResult};

/// Normalizes a Windows or POSIX filesystem path string for safety prefix checks.
fn normalize_fs_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    let trimmed = raw.trim().trim_end_matches('\\').to_lowercase();
    trimmed
        .strip_prefix(r"\\?\")
        .unwrap_or(&trimmed)
        .to_string()
}

/// Returns `true` if `path` refers to a critical Windows drive root, OS system
/// directory, user profile root, or shared top-level application container that
/// Sentinel must never delete.
pub fn is_protected_fs_path(path: &Path) -> bool {
    let norm = normalize_fs_path(path);
    if norm.is_empty() {
        return true;
    }

    // Drive roots like "c:" or "d:"
    if norm.len() == 2 && norm.as_bytes()[1] == b':' {
        return true;
    }

    let system_drive = std::env::var("SystemDrive")
        .unwrap_or_else(|_| "C:".to_string())
        .to_lowercase();

    let protected_exact = [
        format!("{system_drive}\\windows"),
        format!("{system_drive}\\windows\\system32"),
        format!("{system_drive}\\windows\\syswow64"),
        format!("{system_drive}\\windows\\winsxs"),
        format!("{system_drive}\\program files"),
        format!("{system_drive}\\program files (x86)"),
        format!("{system_drive}\\programdata"),
        format!("{system_drive}\\users"),
        format!("{system_drive}\\recovery"),
        format!("{system_drive}\\$recycle.bin"),
        format!("{system_drive}\\system volume information"),
    ];
    if protected_exact.iter().any(|p| p == &norm) {
        return true;
    }

    // Block critical Windows OS subdirectories (allow C:\Windows\Temp and C:\Windows\SoftwareDistribution\Download and Minidump)
    let windows_dir = format!("{system_drive}\\windows\\");
    if norm.starts_with(&windows_dir) {
        let allowed_windows_cleanup = [
            format!("{system_drive}\\windows\\temp"),
            format!("{system_drive}\\windows\\prefetch"),
            format!("{system_drive}\\windows\\softwaredistribution\\download"),
            format!("{system_drive}\\windows\\minidump"),
        ];
        let in_allowed = allowed_windows_cleanup
            .iter()
            .any(|allowed| norm == *allowed || norm.starts_with(&format!("{allowed}\\")));
        if !in_allowed {
            return true;
        }
    }

    // Protect user profile root and top-level user directories themselves.
    for var in ["USERPROFILE", "AppData", "LocalAppData", "TEMP", "TMP"] {
        if let Ok(val) = std::env::var(var) {
            let v = normalize_fs_path(Path::new(&val));
            if !v.is_empty() && norm == v {
                return true;
            }
            if var == "USERPROFILE" && !v.is_empty() {
                for sub in [
                    "desktop",
                    "documents",
                    "downloads",
                    "appdata",
                    "appdata\\local",
                    "appdata\\roaming",
                    "appdata\\locallow",
                ] {
                    if norm == format!("{v}\\{sub}") {
                        return true;
                    }
                }
            }
        }
    }

    false
}

/// Returns `true` if a Windows registry path points to a hive root or core OS
/// container that must never be deleted or overwritten wholesale.
pub fn is_protected_registry_path(full_path: &str) -> bool {
    let norm = full_path.trim().trim_end_matches('\\').to_lowercase();
    if norm.is_empty() || !norm.contains('\\') {
        // Bare hive names ("HKLM", "HKCU", etc.) or empty paths are always protected.
        return true;
    }

    const PROTECTED_EXACT: &[&str] = &[
        r"hklm\system",
        r"hklm\system\currentcontrolset",
        r"hklm\system\currentcontrolset\control",
        r"hklm\system\currentcontrolset\services",
        r"hklm\system\currentcontrolset\enum",
        r"hklm\sam",
        r"hklm\security",
        r"hklm\hardware",
        r"hklm\bcd00000000",
        r"hklm\software",
        r"hklm\software\microsoft",
        r"hklm\software\microsoft\windows",
        r"hklm\software\microsoft\windows\currentversion",
        r"hklm\software\microsoft\windows\currentversion\uninstall",
        r"hklm\software\microsoft\windows\currentversion\run",
        r"hklm\software\microsoft\windows\currentversion\runonce",
        r"hklm\software\wow6432node",
        r"hklm\software\wow6432node\microsoft",
        r"hklm\software\wow6432node\microsoft\windows\currentversion\uninstall",
        r"hklm\software\wow6432node\microsoft\windows\currentversion\run",
        r"hklm\software\microsoft\windows nt",
        r"hklm\software\microsoft\windows nt\currentversion",
        r"hkcu\software",
        r"hkcu\software\microsoft",
        r"hkcu\software\microsoft\windows",
        r"hkcu\software\microsoft\windows\currentversion",
        r"hkcu\software\microsoft\windows\currentversion\uninstall",
        r"hkcu\software\microsoft\windows\currentversion\run",
        r"hkcu\software\microsoft\windows\currentversion\runonce",
        r"hkcr\clsid",
    ];

    if PROTECTED_EXACT.iter().any(|p| p == &norm) {
        return true;
    }

    const PROTECTED_PREFIXES: &[&str] = &[
        r"hklm\sam\",
        r"hklm\security\",
        r"hklm\hardware\",
        r"hklm\bcd00000000\",
        r"hklm\system\currentcontrolset\control\session manager",
        r"hklm\system\currentcontrolset\control\class",
        r"hklm\software\microsoft\windows nt\currentversion\winlogon",
    ];

    PROTECTED_PREFIXES.iter().any(|p| norm.starts_with(p))
}

/// Moves a file or directory to the Windows Recycle Bin (when `use_recycle_bin`
/// is true on Windows) or deletes it permanently, after validating against
/// `is_protected_fs_path`.
pub fn delete_path_safe(path: &Path, use_recycle_bin: bool) -> SentinelResult<()> {
    if is_protected_fs_path(path) {
        return Err(SentinelError::Other(format!(
            "Refused to delete protected system path: {}",
            path.display()
        )));
    }

    if !path.exists() {
        return Err(SentinelError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("path does not exist: {}", path.display()),
        )));
    }

    #[cfg(windows)]
    if use_recycle_bin {
        return send_to_recycle_bin_windows(path);
    }

    #[cfg(not(windows))]
    let _ = use_recycle_bin;

    if path.is_dir() {
        std::fs::remove_dir_all(path).map_err(SentinelError::from)
    } else {
        std::fs::remove_file(path).map_err(SentinelError::from)
    }
}

#[cfg(windows)]
fn send_to_recycle_bin_windows(path: &Path) -> SentinelResult<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FO_DELETE,
        SHFILEOPSTRUCTW,
    };

    // SHFileOperationW expects a double-null-terminated UTF-16 path list.
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    wide.push(0);

    let mut op = SHFILEOPSTRUCTW {
        hwnd: Default::default(),
        wFunc: FO_DELETE,
        pFrom: PCWSTR(wide.as_ptr()),
        pTo: PCWSTR::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT).0 as u16,
        fAnyOperationsAborted: false.into(),
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: PCWSTR::null(),
    };

    // SAFETY: `wide` stays pinned/alive for the duration of `SHFileOperationW`
    // and is double-null-terminated as required by Win32 SHFileOperationW.
    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.fAnyOperationsAborted.as_bool() {
        return Err(SentinelError::System(format!(
            "SHFileOperationW failed moving '{}' to Recycle Bin (code {code})",
            path.display()
        )));
    }

    Ok(())
}

/// Computes directory size without following symlinks/junctions, capped at
/// `max_entries` to stay bounded on huge OS trees. Returns `(bytes, truncated)`.
pub fn folder_size_bounded(path: &Path, max_entries: usize) -> (u64, bool) {
    if path.is_file() {
        return (path.metadata().map(|m| m.len()).unwrap_or(0), false);
    }

    let mut total: u64 = 0;
    let mut visited: usize = 0;
    let mut truncated = false;

    for entry in walkdir::WalkDir::new(path).follow_links(false) {
        visited += 1;
        if visited > max_entries {
            truncated = true;
            break;
        }
        if let Ok(e) = entry {
            if e.file_type().is_file() {
                if let Ok(meta) = e.metadata() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }

    (total, truncated)
}

/// Reads a boolean setting from `app_settings`, returning `default` if missing.
pub fn get_setting_bool(conn: &rusqlite::Connection, key: &str, default: bool) -> bool {
    conn.query_row(
        "SELECT value FROM app_settings WHERE key = ?1",
        rusqlite::params![key],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .map(|v| v == "true" || v == "1")
    .unwrap_or(default)
}

/// Writes or updates a key/value pair in `app_settings`.
pub fn set_setting(conn: &rusqlite::Connection, key: &str, value: &str) -> SentinelResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at)
         VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
        rusqlite::params![key, value],
    )?;
    Ok(())
}

/// Appends an entry to `action_log`, logging errors via `tracing` without failing
/// the caller's operation.
pub fn log_action(
    conn: &rusqlite::Connection,
    action_type: &str,
    target: &str,
    success: bool,
    detail: Option<&str>,
) {
    if let Err(e) = conn.execute(
        "INSERT INTO action_log (action_type, target, success, detail) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![action_type, target, success as i64, detail],
    ) {
        tracing::warn!(error = %e, action_type, target, "failed to record action_log entry");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn protects_drive_roots_and_windows_system_dirs() {
        assert!(is_protected_fs_path(Path::new(r"C:\")));
        assert!(is_protected_fs_path(Path::new(r"C:\Windows")));
        assert!(is_protected_fs_path(Path::new(r"C:\Windows\System32")));
        assert!(is_protected_fs_path(Path::new(
            r"C:\Windows\System32\drivers"
        )));
        assert!(is_protected_fs_path(Path::new(r"C:\Program Files")));
        assert!(is_protected_fs_path(Path::new(r"C:\Users")));
    }

    #[test]
    fn allows_windows_temp_and_normal_app_folders() {
        assert!(!is_protected_fs_path(Path::new(
            r"C:\Windows\Temp\stale_cache"
        )));
        assert!(!is_protected_fs_path(Path::new(
            r"C:\Program Files\ObsoleteApp"
        )));
        assert!(!is_protected_fs_path(Path::new(
            r"C:\Users\demo\Downloads\tool.exe"
        )));
    }

    #[test]
    fn protects_critical_registry_roots_and_allows_subkeys() {
        assert!(is_protected_registry_path("HKLM"));
        assert!(is_protected_registry_path(
            r"HKLM\SYSTEM\CurrentControlSet\Control"
        ));
        assert!(is_protected_registry_path(
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
        ));
        assert!(is_protected_registry_path(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
        ));
        assert!(!is_protected_registry_path(
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MyApp"
        ));
        assert!(!is_protected_registry_path(
            r"HKCU\Software\MyVendor\OldApp"
        ));
    }

    #[test]
    fn delete_path_safe_refuses_protected_and_deletes_temp_dir() {
        let protected = PathBuf::from(r"C:\Windows\System32");
        assert!(delete_path_safe(&protected, false).is_err());

        let tmp = std::env::temp_dir().join(format!("sentinel_safety_test_{}", std::process::id()));
        std::fs::create_dir_all(tmp.join("nested")).unwrap();
        std::fs::write(tmp.join("nested").join("file.txt"), b"hello").unwrap();

        let (sz, trunc) = folder_size_bounded(&tmp, 100);
        assert_eq!(sz, 5);
        assert!(!trunc);

        delete_path_safe(&tmp, false).unwrap();
        assert!(!tmp.exists());
    }
}
