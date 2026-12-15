use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use crate::safety::{get_setting_bool, log_action, set_setting};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct ActionLogEntry {
    pub id: i64,
    pub action_type: String,
    pub target: String,
    pub success: bool,
    pub detail: Option<String>,
    pub occurred_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct SafetySettings {
    pub use_recycle_bin: bool,
    pub auto_reg_backup: bool,
    pub dry_run_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct SystemRestorePoint {
    pub sequence_number: i64,
    pub description: String,
    pub creation_time: String,
    pub restore_point_type: String,
}

/// Creates a Windows System Restore checkpoint before a destructive
/// action (uninstall, registry cleanup, etc).
///
/// Implementation notes (WINDOWS: requires runtime verification):
/// - Invokes the built-in `Checkpoint-Computer` PowerShell cmdlet rather
///   than calling `SRSetRestorePointW` via FFI — it's the documented,
///   stable way to do this and avoids hand-rolling COM/SR client
///   interop for a rarely-hot-path operation.
/// - Requires the process to be running elevated (System Restore
///   creation is an admin-only operation) and System Restore to be
///   enabled for the system drive — both are preconditions the caller
///   should surface to the user rather than something this function can
///   silently fix.
/// - Windows enforces a default minimum interval of 24 hours between
///   automatic restore points on client SKUs (`SystemRestorePointCreationFrequency`
///   registry value, 0 by default meaning "no throttling" on Win11
///   22H2+, but 1440 minutes on older builds). A second call inside that
///   window may succeed silently without creating a new point; this is
///   a Windows policy, not something Sentinel can bypass, and is
///   reflected in the returned `created` flag by checking the cmdlet's
///   own success output rather than assuming success from exit code 0.
pub fn create_restore_point(description: &str) -> SentinelResult<bool> {
    windows_impl::create_restore_point(description)
}

fn record_restore_point_outcome(
    conn: &rusqlite::Connection,
    description: &str,
    outcome: &SentinelResult<bool>,
) {
    match outcome {
        Ok(true) => log_action(
            conn,
            "restore_point",
            description,
            true,
            Some("System restore point created"),
        ),
        Ok(false) => log_action(
            conn,
            "restore_point",
            description,
            false,
            Some("Restore point was not created (requires elevation, System Restore enabled, and 24h policy window)"),
        ),
        Err(err) => {
            let detail = err.to_string();
            log_action(conn, "restore_point", description, false, Some(&detail));
        }
    }
}

/// Tauri command wrapper so the frontend can trigger a restore point
/// creation directly and record an audit entry in `action_log`.
#[tauri::command]
pub async fn create_restore_point_cmd(
    pool: State<'_, DbPool>,
    description: String,
) -> SentinelResult<bool> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("create_restore_point", move || {
        let outcome = create_restore_point(&description);
        match pool.get() {
            Ok(conn) => record_restore_point_outcome(&conn, &description, &outcome),
            Err(err) => {
                tracing::warn!(error = %err, "failed to open db connection for restore_point audit log");
            }
        }
        outcome
    })
    .await
}

/// Enumerates Windows System Restore points cleanly via PowerShell.
/// Returns `Ok(vec![])` if System Restore is disabled or the process lacks
/// administrator privileges, so the UI never crashes on non-elevated runs.
#[tauri::command]
pub async fn get_restore_points() -> SentinelResult<Vec<SystemRestorePoint>> {
    crate::error::spawn_blocking_cmd("get_restore_points", windows_impl::get_restore_points).await
}

pub(crate) fn get_action_logs_conn(
    conn: &rusqlite::Connection,
    limit: Option<i64>,
) -> SentinelResult<Vec<ActionLogEntry>> {
    let effective_limit = limit.unwrap_or(100).clamp(1, 500);
    let mut stmt = conn.prepare(
        "SELECT id, action_type, target, success, detail, occurred_at
         FROM action_log
         ORDER BY occurred_at DESC, id DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(rusqlite::params![effective_limit], |row| {
        let success_flag: i64 = row.get(3)?;
        Ok(ActionLogEntry {
            id: row.get(0)?,
            action_type: row.get(1)?,
            target: row.get(2)?,
            success: success_flag != 0,
            detail: row.get(4)?,
            occurred_at: row.get(5)?,
        })
    })?;

    let mut entries = Vec::new();
    for row in rows {
        entries.push(row?);
    }
    Ok(entries)
}

#[tauri::command]
pub fn get_action_logs(
    pool: State<DbPool>,
    limit: Option<i64>,
) -> SentinelResult<Vec<ActionLogEntry>> {
    let conn = pool.get()?;
    get_action_logs_conn(&conn, limit)
}

pub(crate) fn get_safety_settings_conn(conn: &rusqlite::Connection) -> SafetySettings {
    SafetySettings {
        use_recycle_bin: get_setting_bool(conn, "use_recycle_bin", true),
        auto_reg_backup: get_setting_bool(conn, "auto_reg_backup", true),
        dry_run_mode: get_setting_bool(conn, "dry_run_mode", false),
    }
}

#[tauri::command]
pub fn get_safety_settings(pool: State<DbPool>) -> SentinelResult<SafetySettings> {
    let conn = pool.get()?;
    Ok(get_safety_settings_conn(&conn))
}

pub(crate) fn update_safety_settings_conn(
    conn: &rusqlite::Connection,
    settings: &SafetySettings,
) -> SentinelResult<SafetySettings> {
    set_setting(
        conn,
        "use_recycle_bin",
        if settings.use_recycle_bin {
            "true"
        } else {
            "false"
        },
    )?;
    set_setting(
        conn,
        "auto_reg_backup",
        if settings.auto_reg_backup {
            "true"
        } else {
            "false"
        },
    )?;
    set_setting(
        conn,
        "dry_run_mode",
        if settings.dry_run_mode {
            "true"
        } else {
            "false"
        },
    )?;

    let detail = format!(
        "use_recycle_bin={}, auto_reg_backup={}, dry_run_mode={}",
        settings.use_recycle_bin, settings.auto_reg_backup, settings.dry_run_mode
    );
    log_action(conn, "safety_settings", "app_settings", true, Some(&detail));

    Ok(get_safety_settings_conn(conn))
}

#[tauri::command]
pub fn update_safety_settings(
    pool: State<DbPool>,
    settings: SafetySettings,
) -> SentinelResult<SafetySettings> {
    let conn = pool.get()?;
    update_safety_settings_conn(&conn, &settings)
}

#[cfg(any(windows, test))]
#[derive(Debug, Deserialize)]
struct RawRestorePoint {
    #[serde(rename = "SequenceNumber", alias = "sequence_number")]
    sequence_number: Option<serde_json::Value>,
    #[serde(rename = "Description", alias = "description")]
    description: Option<String>,
    #[serde(rename = "CreationTime", alias = "creation_time")]
    creation_time: Option<serde_json::Value>,
    #[serde(rename = "RestorePointType", alias = "restore_point_type")]
    restore_point_type: Option<serde_json::Value>,
}

#[cfg(any(windows, test))]
fn map_restore_point_type_code(code: u64) -> String {
    match code {
        0 => "APPLICATION_INSTALL".to_string(),
        1 => "APPLICATION_UNINSTALL".to_string(),
        6 => "RESTORE".to_string(),
        7 => "CHECKPOINT".to_string(),
        10 => "DEVICE_DRIVER_INSTALL".to_string(),
        12 => "MODIFY_SETTINGS".to_string(),
        13 => "CANCELLED_OPERATION".to_string(),
        14 => "BACKUP_RECOVERY".to_string(),
        16 => "WINDOWS_UPDATE".to_string(),
        other => format!("TYPE_{other}"),
    }
}

#[cfg(any(windows, test))]
fn format_restore_point_type(val: Option<serde_json::Value>) -> String {
    match val {
        Some(serde_json::Value::Number(n)) => n
            .as_u64()
            .map(map_restore_point_type_code)
            .unwrap_or_else(|| "UNKNOWN".to_string()),
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if let Ok(code) = trimmed.parse::<u64>() {
                map_restore_point_type_code(code)
            } else if !trimmed.is_empty() {
                trimmed.to_string()
            } else {
                "UNKNOWN".to_string()
            }
        }
        _ => "UNKNOWN".to_string(),
    }
}

#[cfg(any(windows, test))]
fn format_creation_time(val: Option<serde_json::Value>) -> String {
    let raw = match val {
        Some(serde_json::Value::String(s)) => s,
        _ => return String::new(),
    };
    let trimmed = raw.trim();

    if trimmed.starts_with("/Date(") && trimmed.ends_with(")/") {
        let inner = &trimmed[6..trimmed.len() - 2];
        if !inner.is_empty() {
            let num_str = match inner
                .char_indices()
                .skip(1)
                .find(|&(_, c)| c == '+' || c == '-')
            {
                Some((idx, _)) => &inner[..idx],
                None => inner,
            };
            if let Ok(ms) = num_str.parse::<i64>() {
                if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
                    return dt.to_rfc3339();
                }
            }
        }
    }

    // WMI DMTF datetime format: YYYYMMDDHHMMSS.ffffff[+-]UUU
    if trimmed.len() >= 14
        && trimmed.as_bytes()[..14].iter().all(|b| b.is_ascii_digit())
        && (trimmed.len() == 14 || trimmed.as_bytes().get(14) == Some(&b'.'))
    {
        let year = &trimmed[0..4];
        let month = &trimmed[4..6];
        let day = &trimmed[6..8];
        let hour = &trimmed[8..10];
        let min = &trimmed[10..12];
        let sec = &trimmed[12..14];

        let tz = match trimmed[14..].find(['+', '-']) {
            Some(rel_idx) => {
                let sign_idx = 14 + rel_idx;
                let sign = &trimmed[sign_idx..sign_idx + 1];
                match trimmed[sign_idx + 1..].parse::<i32>() {
                    Ok(0) => "Z".to_string(),
                    Ok(mins) => format!("{sign}{:02}:{:02}", mins / 60, mins % 60),
                    Err(_) => String::new(),
                }
            }
            None => String::new(),
        };

        return format!("{year}-{month}-{day}T{hour}:{min}:{sec}{tz}");
    }

    trimmed.to_string()
}

#[cfg(any(windows, test))]
fn parse_sequence_number(val: Option<serde_json::Value>) -> Option<i64> {
    match val {
        Some(serde_json::Value::Number(n)) => n.as_i64(),
        Some(serde_json::Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn parse_restore_points_json(raw: &str) -> Vec<SystemRestorePoint> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "[]" {
        return Vec::new();
    }

    let parsed: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(error = %err, "failed to parse Get-ComputerRestorePoint JSON output");
            return Vec::new();
        }
    };

    let items = match parsed {
        serde_json::Value::Array(arr) => arr,
        obj @ serde_json::Value::Object(_) => vec![obj],
        _ => return Vec::new(),
    };

    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let Ok(raw_pt) = serde_json::from_value::<RawRestorePoint>(item) else {
            continue;
        };
        let Some(sequence_number) = parse_sequence_number(raw_pt.sequence_number) else {
            continue;
        };
        let description = raw_pt.description.unwrap_or_default().trim().to_string();
        let creation_time = format_creation_time(raw_pt.creation_time);
        let restore_point_type = format_restore_point_type(raw_pt.restore_point_type);
        result.push(SystemRestorePoint {
            sequence_number,
            description,
            creation_time,
            restore_point_type,
        });
    }

    result.sort_by_key(|a| std::cmp::Reverse(a.sequence_number));
    result
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn create_restore_point(description: &str) -> SentinelResult<bool> {
        // Single-quote the description safely for PowerShell by doubling
        // any embedded single quotes.
        let escaped = description.replace('\'', "''");
        let script = format!(
            "Checkpoint-Computer -Description '{escaped}' -RestorePointType 'MODIFY_SETTINGS'; \
             if ($?) {{ Write-Output 'SENTINEL_RESTORE_OK' }} else {{ Write-Output 'SENTINEL_RESTORE_FAIL' }}"
        );

        tracing::info!(description, "creating system restore point");

        let output = std::process::Command::new("powershell.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .map_err(SentinelError::from)?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let ok = stdout.contains("SENTINEL_RESTORE_OK");

        if !ok {
            let stderr = String::from_utf8_lossy(&output.stderr);
            tracing::warn!(stdout = %stdout, stderr = %stderr, "restore point creation did not report success");
        }

        Ok(ok)
    }

    pub fn get_restore_points() -> SentinelResult<Vec<SystemRestorePoint>> {
        let script = r#"
try {
    $pts = @(Get-ComputerRestorePoint -ErrorAction Stop | ForEach-Object {
        $ct = $_.CreationTime
        try {
            $ct = [Management.ManagementDateTimeConverter]::ToDateTime($_.CreationTime).ToUniversalTime().ToString('o')
        } catch {
            $ct = [string]$_.CreationTime
        }
        [PSCustomObject]@{
            SequenceNumber   = [int64]$_.SequenceNumber
            Description      = [string]$_.Description
            CreationTime     = $ct
            RestorePointType = $_.RestorePointType
        }
    })
    if ($pts.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $pts -Depth 3 -Compress }
} catch {
    '[]'
}
"#;

        let output = match std::process::Command::new("powershell.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
        {
            Ok(out) => out,
            Err(err) => {
                tracing::warn!(error = %err, "failed to invoke PowerShell for Get-ComputerRestorePoint");
                return Ok(Vec::new());
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            tracing::debug!(stderr = %stderr, "Get-ComputerRestorePoint exited non-zero; returning empty restore point list");
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_restore_points_json(&stdout))
    }
}

#[cfg(not(windows))]
mod windows_impl {
    use super::*;

    pub fn create_restore_point(_description: &str) -> SentinelResult<bool> {
        Err(SentinelError::NotImplemented(
            "System Restore is only available on Windows".to_string(),
        ))
    }

    pub fn get_restore_points() -> SentinelResult<Vec<SystemRestorePoint>> {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDb {
        dir: PathBuf,
        pool: DbPool,
    }

    impl TempDb {
        fn new(label: &str) -> Self {
            let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "sentinel_restore_test_{label}_{}_{}",
                std::process::id(),
                seq
            ));
            let pool = init_pool_at(&dir.join("sentinel.db")).expect("init_pool_at should succeed");
            Self { dir, pool }
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn safety_settings_defaults_and_round_trip() {
        let db = TempDb::new("settings");
        let conn = db.pool.get().unwrap();

        let defaults = get_safety_settings_conn(&conn);
        assert_eq!(
            defaults,
            SafetySettings {
                use_recycle_bin: true,
                auto_reg_backup: true,
                dry_run_mode: false,
            }
        );

        let updated_input = SafetySettings {
            use_recycle_bin: false,
            auto_reg_backup: false,
            dry_run_mode: true,
        };
        let returned = update_safety_settings_conn(&conn, &updated_input).unwrap();
        assert_eq!(returned, updated_input);

        let reloaded = get_safety_settings_conn(&conn);
        assert_eq!(reloaded, updated_input);

        let logs = get_action_logs_conn(&conn, Some(10)).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].action_type, "safety_settings");
        assert_eq!(logs[0].target, "app_settings");
        assert!(logs[0].success);
        assert!(logs[0]
            .detail
            .as_deref()
            .unwrap()
            .contains("dry_run_mode=true"));
    }

    #[test]
    fn action_logs_ordering_and_limit_clamping() {
        let db = TempDb::new("action_logs");
        let conn = db.pool.get().unwrap();

        log_action(&conn, "scan", "apps", true, None);
        log_action(
            &conn,
            "delete_leftover",
            r"C:\Temp\stale",
            false,
            Some("Access denied"),
        );
        log_action(&conn, "export", "backup.reg", true, Some("OK"));

        let all = get_action_logs_conn(&conn, None).unwrap();
        assert_eq!(all.len(), 3);
        // Most recent first (ties in occurred_at broken by id DESC).
        assert_eq!(all[0].action_type, "export");
        assert!(all[0].success);
        assert_eq!(all[0].detail.as_deref(), Some("OK"));

        assert_eq!(all[1].action_type, "delete_leftover");
        assert!(!all[1].success);
        assert_eq!(all[1].detail.as_deref(), Some("Access denied"));

        assert_eq!(all[2].action_type, "scan");
        assert!(all[2].success);
        assert_eq!(all[2].detail, None);

        // Clamp lower bound (<= 0 -> 1)
        let clamped_low = get_action_logs_conn(&conn, Some(0)).unwrap();
        assert_eq!(clamped_low.len(), 1);
        let clamped_neg = get_action_logs_conn(&conn, Some(-25)).unwrap();
        assert_eq!(clamped_neg.len(), 1);

        // Explicit small limit
        let limited = get_action_logs_conn(&conn, Some(2)).unwrap();
        assert_eq!(limited.len(), 2);

        // Clamp upper bound (> 500 -> 500)
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..505 {
            log_action(&tx, "scan", &format!("item_{i}"), true, None);
        }
        tx.commit().unwrap();

        let clamped_high = get_action_logs_conn(&conn, Some(9999)).unwrap();
        assert_eq!(clamped_high.len(), 500);
        assert_eq!(clamped_high[0].target, "item_504");
    }

    #[test]
    fn restore_point_outcome_logs_to_action_log() {
        let db = TempDb::new("restore_outcome");
        let conn = db.pool.get().unwrap();

        record_restore_point_outcome(&conn, "Pre-uninstall A", &Ok(true));
        record_restore_point_outcome(&conn, "Pre-uninstall B", &Ok(false));
        record_restore_point_outcome(
            &conn,
            "Pre-uninstall C",
            &Err(SentinelError::System("Access denied".to_string())),
        );

        let logs = get_action_logs_conn(&conn, Some(10)).unwrap();
        assert_eq!(logs.len(), 3);

        assert_eq!(logs[0].action_type, "restore_point");
        assert_eq!(logs[0].target, "Pre-uninstall C");
        assert!(!logs[0].success);
        assert!(logs[0].detail.as_deref().unwrap().contains("Access denied"));

        assert_eq!(logs[1].target, "Pre-uninstall B");
        assert!(!logs[1].success);

        assert_eq!(logs[2].target, "Pre-uninstall A");
        assert!(logs[2].success);
    }

    #[test]
    fn parse_restore_points_json_handles_empty_single_array_and_invalid() {
        assert!(parse_restore_points_json("").is_empty());
        assert!(parse_restore_points_json("   ").is_empty());
        assert!(parse_restore_points_json("null").is_empty());
        assert!(parse_restore_points_json("[]").is_empty());
        assert!(parse_restore_points_json("not valid json").is_empty());

        let single = r#"{
            "SequenceNumber": 7,
            "Description": "  Sentinel Pre-Uninstall  ",
            "CreationTime": "20261215192016.000000+000",
            "RestorePointType": 0
        }"#;
        let single_parsed = parse_restore_points_json(single);
        assert_eq!(single_parsed.len(), 1);
        assert_eq!(single_parsed[0].sequence_number, 7);
        assert_eq!(single_parsed[0].description, "Sentinel Pre-Uninstall");
        assert_eq!(single_parsed[0].creation_time, "2026-12-15T19:20:16Z");
        assert_eq!(single_parsed[0].restore_point_type, "APPLICATION_INSTALL");

        let array = r#"[
            {
                "SequenceNumber": 10,
                "Description": "Older",
                "CreationTime": "20261214100000.000000-300",
                "RestorePointType": 10
            },
            {
                "SequenceNumber": 15,
                "Description": "Newer",
                "CreationTime": "/Date(1700000000000)/",
                "RestorePointType": 12
            }
        ]"#;
        let array_parsed = parse_restore_points_json(array);
        assert_eq!(array_parsed.len(), 2);
        // Sorted newest sequence number first
        assert_eq!(array_parsed[0].sequence_number, 15);
        assert_eq!(array_parsed[0].restore_point_type, "MODIFY_SETTINGS");
        assert!(array_parsed[0].creation_time.starts_with("2023-11-14T"));

        assert_eq!(array_parsed[1].sequence_number, 10);
        assert_eq!(array_parsed[1].restore_point_type, "DEVICE_DRIVER_INSTALL");
        assert_eq!(array_parsed[1].creation_time, "2026-12-14T10:00:00-05:00");
    }
}
