use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::State;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use crate::safety::{
    delete_path_safe, get_setting_bool, is_protected_fs_path, is_protected_registry_path,
    log_action,
};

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

#[derive(Debug, Clone)]
pub(crate) struct RawStartupEntry {
    pub name: String,
    pub command: Option<String>,
    pub location_type: &'static str,
    pub location_path: String,
    pub enabled: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct RawScheduledTask {
    pub task_folder: String,
    pub task_name: String,
    pub publisher: Option<String>,
    pub command: Option<String>,
    pub enabled: bool,
    pub last_run_time: Option<String>,
    pub next_run_time: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RawServiceEntry {
    pub service_name: String,
    pub display_name: String,
    pub executable_path: String,
    pub start_type: &'static str,
    pub status: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct StartupScanSnapshot {
    pub entries: Vec<RawStartupEntry>,
    pub scheduled_tasks: Vec<RawScheduledTask>,
    pub services: Vec<RawServiceEntry>,
}

const DISABLED_SUFFIX: &str = ".sentinel_disabled";

/// Core Windows OS service names that Sentinel must never surface as user
/// startup toggles or allow deleting.
const CORE_OS_SERVICES: &[&str] = &[
    "audiosrv",
    "audioendpointbuilder",
    "bfe",
    "bits",
    "brokerinfrastructure",
    "camsvc",
    "cbdhsvc",
    "cdpsvc",
    "certpropsvc",
    "clipsvc",
    "comsysapp",
    "coremessagingregistrar",
    "cryptsvc",
    "dcomlaunch",
    "defragsvc",
    "deviceassociationservice",
    "devicestupmanager",
    "dhcp",
    "diagtrack",
    "dispbrokerdesktopsvc",
    "displayenhancementservice",
    "dmwappushservice",
    "dnscache",
    "dosvc",
    "dps",
    "dusmsvc",
    "eaphost",
    "efs",
    "eventlog",
    "eventsystem",
    "fdphost",
    "fdrespub",
    "fontcache",
    "gpsvc",
    "hidserv",
    "hns",
    "icssvc",
    "ikeext",
    "installservice",
    "iphlpsvc",
    "keyiso",
    "ktmrm",
    "lanmanserver",
    "lanmanworkstation",
    "lfsvc",
    "licensemanager",
    "lmhosts",
    "lsm",
    "mpssvc",
    "msdtc",
    "msiserver",
    "ncbservice",
    "netlogon",
    "netman",
    "netprofm",
    "ngcctnrsvc",
    "ngcsvc",
    "nlasvc",
    "nsi",
    "p2pimsvc",
    "p2psvc",
    "pcasvc",
    "plugplay",
    "policyagent",
    "power",
    "profsvc",
    "qwave",
    "rasauto",
    "rasman",
    "rmsvc",
    "rpceptmapper",
    "rpclocator",
    "rpcss",
    "samss",
    "scardsvr",
    "schedule",
    "scpolicysvc",
    "sdrsvc",
    "seclogon",
    "securityhealthservice",
    "semgrpsvc",
    "sens",
    "sense",
    "sensorservice",
    "sessionenv",
    "sharedaccess",
    "shellhwdetection",
    "smphost",
    "spooler",
    "sppsvc",
    "ssdpsrv",
    "sstpsvc",
    "staterepository",
    "stisvc",
    "storageservice",
    "storsvc",
    "swprv",
    "sysmain",
    "systemeventsbroker",
    "tabletinputservice",
    "tapisrv",
    "termservice",
    "themes",
    "tiledatamodelsvc",
    "timebrokersvc",
    "tokenbroker",
    "trkwks",
    "trustedinstaller",
    "tzautoupdate",
    "ualsvc",
    "udpsvc",
    "umrdpservice",
    "upnphost",
    "usermanager",
    "usosvc",
    "vaultsvc",
    "vds",
    "vmcompute",
    "vmms",
    "vss",
    "w32time",
    "walletservice",
    "warpjitsvc",
    "wbengine",
    "wcncsvc",
    "wcspluginservice",
    "wdboot",
    "wdfilter",
    "wdnisdrv",
    "wdnissvc",
    "wecsvc",
    "wersvc",
    "whesvc",
    "wiarpc",
    "windefend",
    "winhttpautoproxysvc",
    "winmgmt",
    "winrm",
    "wisvc",
    "wlansvc",
    "wlidsvc",
    "wmiapsrv",
    "wmpnetworksvc",
    "workfolderssvc",
    "wpcmonsvc",
    "wpndbservice",
    "wpnservice",
    "wscsvc",
    "wsearch",
    "wuauserv",
    "wudfsvc",
    "wwansvc",
    "xblauthmanager",
    "xblgamesave",
    "xboxgipsvc",
    "xboxnetapisvc",
];

const CORE_PER_USER_SERVICE_PREFIXES: &[&str] = &[
    "cdpusersvc_",
    "wpnuserservice_",
    "cbdhsvc_",
    "onesyncsvc_",
    "pimindexmaintenancesvc_",
    "unistoresvc_",
    "userdatasvc_",
];

fn sanitize_key_segment(s: &str) -> String {
    s.chars()
        .map(|c| if c == '\\' || c == '/' { '_' } else { c })
        .collect()
}

/// Expands `\SystemRoot\` and `%VAR%` environment placeholders in a command or
/// image path using case-insensitive environment lookup.
pub(crate) fn expand_env_vars(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let system_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());

    let current = if trimmed
        .get(..12)
        .is_some_and(|p| p.eq_ignore_ascii_case(r"\SystemRoot\"))
    {
        format!(r"{system_root}\{}", &trimmed[12..])
    } else if trimmed.eq_ignore_ascii_case(r"\SystemRoot") {
        system_root
    } else {
        trimmed.to_string()
    };

    if !current.contains('%') {
        return current;
    }

    let env_map: Vec<(String, String)> = std::env::vars().collect();
    let mut out = String::with_capacity(current.len());
    let chars: Vec<char> = current.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        if chars[i] == '%' {
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == '%') {
                let end = i + 1 + rel_end;
                let var_name: String = chars[i + 1..end].iter().collect();
                if !var_name.is_empty() {
                    if let Some((_, val)) = env_map
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(&var_name))
                    {
                        out.push_str(val);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }

    out
}

/// Extracts the leading executable path from a startup command or service
/// `ImagePath`, expanding environment placeholders when present.
pub(crate) fn extract_executable_path(cmd: &str) -> Option<PathBuf> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }

    let stripped = trimmed.strip_prefix(r"\??\").unwrap_or(trimmed).trim();
    let expanded = expand_env_vars(stripped);
    let expanded = expanded.trim();
    if expanded.is_empty() {
        return None;
    }

    let token = if let Some(rest) = expanded.strip_prefix('"') {
        rest.split('"').next().unwrap_or("").trim()
    } else {
        let lower = expanded.to_ascii_lowercase();
        let mut matched_end: Option<usize> = None;
        for ext in [
            ".exe", ".com", ".bat", ".cmd", ".ps1", ".vbs", ".msc", ".dll",
        ] {
            let mut search_from = 0;
            while let Some(pos) = lower[search_from..].find(ext) {
                let end = search_from + pos + ext.len();
                let boundary_ok = expanded.as_bytes().get(end).map_or(true, |b| {
                    b.is_ascii_whitespace() || *b == b',' || *b == b'"'
                });
                if boundary_ok {
                    matched_end = Some(match matched_end {
                        Some(prev) => prev.min(end),
                        None => end,
                    });
                    break;
                }
                search_from = end;
            }
        }
        if let Some(end) = matched_end {
            expanded[..end].trim()
        } else {
            expanded.split_whitespace().next().unwrap_or("")
        }
    };

    if token.is_empty() {
        None
    } else {
        Some(PathBuf::from(token))
    }
}

/// Returns `true` if `service_name` or `image_path` identifies a core Windows
/// OS service that should not be listed or disabled by Sentinel.
pub(crate) fn is_core_windows_service(service_name: &str, image_path: &str) -> bool {
    let svc_lower = service_name.trim().to_ascii_lowercase();
    if CORE_OS_SERVICES.contains(&svc_lower.as_str())
        || CORE_PER_USER_SERVICE_PREFIXES
            .iter()
            .any(|p| svc_lower.starts_with(p))
    {
        return true;
    }

    let raw_norm = image_path.trim().replace('/', "\\").to_ascii_lowercase();
    if raw_norm.is_empty() {
        return true;
    }

    if raw_norm.starts_with(r"\systemroot\system32\")
        || raw_norm.starts_with(r"\systemroot\syswow64\")
        || raw_norm.starts_with(r"\systemroot\servicing\")
        || raw_norm.starts_with(r"\systemroot\winsxs\")
        || raw_norm.starts_with(r"system32\")
        || raw_norm.starts_with(r"syswow64\")
        || raw_norm == "svchost.exe"
        || raw_norm.starts_with("svchost.exe ")
    {
        return true;
    }

    if let Some(exe) = extract_executable_path(image_path) {
        let exe_norm = exe
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        if exe_norm == "svchost.exe"
            || exe_norm.ends_with(r"\system32\svchost.exe")
            || exe_norm.contains(r"\windows\system32\")
            || exe_norm.contains(r"\windows\syswow64\")
            || exe_norm.contains(r"\windows\winsxs\")
            || exe_norm.contains(r"\windows\servicing\")
            || exe_norm.contains(r"\windows\systemapps\")
            || exe_norm.contains(r"\windows\immersivecontrolpanel\")
            || exe_norm.contains(r"\program files\windows defender\")
            || exe_norm.contains(r"\program files\windows security\")
            || exe_norm.contains(r"\program files\windowsapps\microsoft.")
            || is_protected_fs_path(&exe)
        {
            return true;
        }
    }

    false
}

pub(crate) fn is_protected_scheduled_task_path(task_folder: &str) -> bool {
    let norm = task_folder.trim().replace('/', "\\").to_ascii_lowercase();
    norm == r"\microsoft\windows" || norm.starts_with(r"\microsoft\windows\")
}

pub(crate) fn extract_service_name(location_path: &str) -> SentinelResult<String> {
    let trimmed = location_path.trim().trim_end_matches('\\');
    let prefix = r"hklm\system\currentcontrolset\services\";
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with(prefix) {
        return Err(SentinelError::Other(format!(
            "malformed service location path: '{location_path}'"
        )));
    }
    let name = &trimmed[prefix.len()..];
    if name.is_empty() || name.contains('\\') {
        return Err(SentinelError::Other(format!(
            "invalid service name in path: '{location_path}'"
        )));
    }
    Ok(name.to_string())
}

/// Computes a deterministic `1..=100` startup impact score from location type,
/// resolved binary size on disk (if available), and background service/runtime
/// weight.
pub(crate) fn compute_impact_score(location_type: &str, command: Option<&str>) -> i64 {
    let binary_size = command
        .and_then(extract_executable_path)
        .and_then(|p| std::fs::metadata(p).ok())
        .filter(|m| m.is_file())
        .map(|m| m.len());
    compute_impact_score_with_size(location_type, command, binary_size)
}

pub(crate) fn compute_impact_score_with_size(
    location_type: &str,
    command: Option<&str>,
    binary_size_bytes: Option<u64>,
) -> i64 {
    let base: i64 = match location_type {
        "service" => 45,
        "registry_run" => 30,
        "startup_folder" => 28,
        "scheduled_task" => 25,
        "run_once" => 15,
        _ => 20,
    };

    let size_weight: i64 = match binary_size_bytes {
        Some(bytes) if bytes > 0 => {
            let mb = bytes as f64 / (1024.0 * 1024.0);
            (((mb + 1.0).log2() * 5.0).round() as i64).clamp(2, 35)
        }
        _ => 0,
    };

    let cmd_lower = command.unwrap_or("").to_ascii_lowercase();
    let mut runtime_weight: i64 = 0;

    const HEAVY_KEYWORDS: &[&str] = &[
        "javaw",
        "java.exe",
        "node.exe",
        "python",
        "docker",
        "electron",
        "cef",
        "webview",
        "steam",
        "epicgames",
        "teams",
        "discord",
        "slack",
        "spotify",
        "adobe",
        "creative cloud",
        "onedrive",
        "dropbox",
        "antivirus",
        "agent",
        "updater",
        "daemon",
        "broker",
    ];
    if HEAVY_KEYWORDS.iter().any(|kw| cmd_lower.contains(kw)) {
        runtime_weight += 12;
    } else if [
        "cmd.exe",
        "powershell",
        "pwsh",
        "wscript",
        "cscript",
        "mshta",
        "rundll32",
    ]
    .iter()
    .any(|kw| cmd_lower.contains(kw))
    {
        runtime_weight += 10;
    }

    if location_type == "service"
        && (cmd_lower.contains("program files")
            || cmd_lower.contains("programdata")
            || cmd_lower.contains(" -")
            || cmd_lower.contains(" /"))
    {
        runtime_weight += 8;
    }

    (base + size_weight + runtime_weight).clamp(1, 100)
}

fn format_command_with_args(target: &str, args: &str) -> String {
    let t = target.trim();
    let a = args.trim();
    if a.is_empty() {
        t.to_string()
    } else if t.contains(' ') && !t.starts_with('"') {
        format!("\"{t}\" {a}")
    } else {
        format!("{t} {a}")
    }
}

pub(crate) fn parse_lnk_resolution_json(json: &str) -> HashMap<String, String> {
    let trimmed = json.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return HashMap::new();
    }
    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "failed to parse .lnk batch resolution JSON");
            return HashMap::new();
        }
    };

    let items: Vec<&serde_json::Value> = match &val {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        serde_json::Value::Object(_) => vec![&val],
        _ => Vec::new(),
    };

    let mut map = HashMap::new();
    for item in items {
        let Some(path) = item.get("Path").and_then(|v| v.as_str()) else {
            continue;
        };
        let target = item
            .get("Target")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if target.is_empty() {
            continue;
        }
        let args = item.get("Args").and_then(|v| v.as_str()).unwrap_or("");
        map.insert(
            path.to_ascii_lowercase(),
            format_command_with_args(target, args),
        );
    }
    map
}

pub(crate) fn parse_scheduled_tasks_json(json: &str) -> Vec<RawScheduledTask> {
    let trimmed = json.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "failed to parse scheduled tasks JSON");
            return Vec::new();
        }
    };

    let items: Vec<&serde_json::Value> = match &val {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        serde_json::Value::Object(_) => vec![&val],
        _ => Vec::new(),
    };

    let non_empty = |v: Option<&serde_json::Value>| -> Option<String> {
        v.and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };

    let mut tasks = Vec::new();
    for item in items {
        let Some(task_folder) = non_empty(item.get("TaskPath")) else {
            continue;
        };
        let Some(task_name) = non_empty(item.get("TaskName")) else {
            continue;
        };
        if is_protected_scheduled_task_path(&task_folder) {
            continue;
        }

        let enabled = item
            .get("Enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        tasks.push(RawScheduledTask {
            task_folder,
            task_name,
            publisher: non_empty(item.get("Author")),
            command: non_empty(item.get("Command")),
            enabled,
            last_run_time: non_empty(item.get("LastRunTime")),
            next_run_time: non_empty(item.get("NextRunTime")),
        });
    }
    tasks
}

pub(crate) fn parse_service_status_json(json: &str) -> HashMap<String, String> {
    let trimmed = json.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return HashMap::new();
    }
    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "failed to parse service status JSON");
            return HashMap::new();
        }
    };

    let items: Vec<&serde_json::Value> = match &val {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        serde_json::Value::Object(_) => vec![&val],
        _ => Vec::new(),
    };

    let mut statuses = HashMap::new();
    for item in items {
        let Some(name) = item.get("Name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(status) = item.get("Status").and_then(|v| v.as_str()) else {
            continue;
        };
        let lowered = status.trim().to_ascii_lowercase();
        let norm_status = match lowered.as_str() {
            "running" => "running",
            "stopped" => "stopped",
            other if !other.is_empty() => other,
            _ => continue,
        };
        statuses.insert(name.to_ascii_lowercase(), norm_status.to_string());
    }
    statuses
}

// ---------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------
#[cfg(windows)]
pub(crate) mod windows_impl {
    use super::*;
    use std::os::windows::process::CommandExt;
    use winreg::enums::*;
    use winreg::{RegKey, HKEY};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const SERVICE_WIN32_OWN_PROCESS: u32 = 0x10;
    const SERVICE_WIN32_SHARE_PROCESS: u32 = 0x20;
    const SERVICE_INTERACTIVE_PROCESS: u32 = 0x100;
    const SERVICE_WIN32_OWN_INTERACTIVE: u32 =
        SERVICE_WIN32_OWN_PROCESS | SERVICE_INTERACTIVE_PROCESS;
    const SERVICE_WIN32_SHARE_INTERACTIVE: u32 =
        SERVICE_WIN32_SHARE_PROCESS | SERVICE_INTERACTIVE_PROCESS;
    const SERVICE_AUTO_START: u32 = 2;
    const SERVICE_DISABLED: u32 = 4;

    /// Registry `Run`/`RunOnce` locations Explorer executes at logon.
    /// WOW6432Node is included so 32-bit apps that wrote their Run entry
    /// there aren't missed on a 64-bit OS.
    ///
    /// WINDOWS: requires runtime verification.
    const RUN_LOCATIONS: &[(HKEY, &str, &str, bool)] = &[
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            "HKLM",
            false,
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce",
            "HKLM",
            true,
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run",
            "HKLM",
            false,
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            "HKCU",
            false,
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce",
            "HKCU",
            true,
        ),
    ];

    const BACKUP_KEY: &str = r"SOFTWARE\Sentinel\DisabledStartupItems";
    const SERVICES_KEY: &str = r"SYSTEM\CurrentControlSet\Services";

    fn hidden_command(program: &str) -> std::process::Command {
        let mut cmd = std::process::Command::new(program);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    fn run_powershell(script: &str) -> std::io::Result<std::process::Output> {
        hidden_command("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
    }

    fn ps_single_quote(s: &str) -> String {
        format!("'{}'", s.replace('\'', "''"))
    }

    fn full_location_path(hive_label: &str, base_path: &str) -> String {
        format!("{hive_label}\\{base_path}")
    }

    fn open_hive(hive_label: &str) -> std::io::Result<RegKey> {
        match hive_label {
            "HKLM" => Ok(RegKey::predef(HKEY_LOCAL_MACHINE)),
            "HKCU" => Ok(RegKey::predef(HKEY_CURRENT_USER)),
            _ => Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unsupported registry hive '{hive_label}'"),
            )),
        }
    }

    fn map_registry_io_error(context: &str, err: std::io::Error) -> SentinelError {
        if err.kind() == std::io::ErrorKind::PermissionDenied {
            SentinelError::Other(format!(
                "Administrator privileges are required to {context}: {err}"
            ))
        } else {
            SentinelError::Io(err)
        }
    }

    /// Enumerates every live Run/RunOnce value, plus every entry currently
    /// parked in Sentinel's own disabled-items backup key.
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
                if name.trim().is_empty() {
                    continue;
                }
                if let Ok(command) = key.get_value::<String, _>(&name) {
                    entries.push(RawStartupEntry {
                        name,
                        command: Some(command),
                        location_type: if is_run_once {
                            "run_once"
                        } else {
                            "registry_run"
                        },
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

    pub fn disable_registry_item(
        location_path: &str,
        location_type: &str,
        name: &str,
    ) -> SentinelResult<()> {
        if name.trim().is_empty() {
            return Err(SentinelError::Other(
                "startup item name cannot be empty".into(),
            ));
        }
        let (hive_label, base_path) = location_path.split_once('\\').ok_or_else(|| {
            SentinelError::Other(format!(
                "malformed registry location path: '{location_path}'"
            ))
        })?;

        let root = open_hive(hive_label)?;
        let key = root
            .open_subkey_with_flags(base_path, KEY_ALL_ACCESS)
            .map_err(|e| map_registry_io_error(&format!("modify '{location_path}'"), e))?;
        let command: String = key.get_value(name).unwrap_or_default();
        key.delete_value(name)
            .map_err(|e| map_registry_io_error(&format!("disable '{name}'"), e))?;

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

    pub fn enable_registry_item(location_path: &str, name: &str) -> SentinelResult<()> {
        if name.trim().is_empty() {
            return Err(SentinelError::Other(
                "startup item name cannot be empty".into(),
            ));
        }
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let backup = hkcu.open_subkey_with_flags(BACKUP_KEY, KEY_ALL_ACCESS)?;
        let segment = sanitize_key_segment(&format!("{location_path}___{name}"));
        let entry_key = backup.open_subkey_with_flags(&segment, KEY_ALL_ACCESS)?;
        let command: String = entry_key.get_value("Command").unwrap_or_default();

        let (hive_label, base_path) = location_path.split_once('\\').ok_or_else(|| {
            SentinelError::Other(format!(
                "malformed registry location path: '{location_path}'"
            ))
        })?;
        let root = open_hive(hive_label)?;
        let target_key = root
            .open_subkey_with_flags(base_path, KEY_ALL_ACCESS)
            .map_err(|e| map_registry_io_error(&format!("modify '{location_path}'"), e))?;
        target_key
            .set_value(name, &command)
            .map_err(|e| map_registry_io_error(&format!("enable '{name}'"), e))?;

        backup.delete_subkey_all(&segment)?;
        Ok(())
    }

    pub fn delete_registry_item(
        location_path: &str,
        name: &str,
        enabled: bool,
    ) -> SentinelResult<()> {
        if name.trim().is_empty() {
            return Err(SentinelError::Other(
                "startup item name cannot be empty".into(),
            ));
        }
        if enabled {
            let (hive_label, base_path) = location_path.split_once('\\').ok_or_else(|| {
                SentinelError::Other(format!(
                    "malformed registry location path: '{location_path}'"
                ))
            })?;
            let root = open_hive(hive_label)?;
            let key = root
                .open_subkey_with_flags(base_path, KEY_ALL_ACCESS)
                .map_err(|e| map_registry_io_error(&format!("modify '{location_path}'"), e))?;
            key.delete_value(name)
                .map_err(|e| map_registry_io_error(&format!("delete '{name}'"), e))?;
        } else {
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let backup = hkcu.open_subkey_with_flags(BACKUP_KEY, KEY_ALL_ACCESS)?;
            let segment = sanitize_key_segment(&format!("{location_path}___{name}"));
            backup.delete_subkey_all(&segment)?;
        }
        Ok(())
    }

    /// Resolves `.lnk` shortcut target executables in batch via `WScript.Shell`.
    /// Keys in the returned map are lowercased `.lnk` file paths.
    pub fn resolve_lnk_targets(paths: &[PathBuf]) -> HashMap<String, String> {
        if paths.is_empty() {
            return HashMap::new();
        }

        let mut all_resolved = HashMap::new();
        for chunk in paths.chunks(50) {
            let literals: Vec<String> = chunk
                .iter()
                .map(|p| ps_single_quote(&p.to_string_lossy()))
                .collect();
            let script = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
                 $sh = New-Object -ComObject WScript.Shell; \
                 $paths = @({}); \
                 $res = @(foreach ($p in $paths) {{ \
                     try {{ \
                         if (Test-Path -LiteralPath $p) {{ \
                             $sc = $sh.CreateShortcut($p); \
                             if ($sc.TargetPath) {{ \
                                 [PSCustomObject]@{{ Path = $p; Target = $sc.TargetPath; Args = $sc.Arguments }} \
                             }} \
                         }} \
                     }} catch {{}} \
                 }}); \
                 ConvertTo-Json -InputObject $res -Compress",
                literals.join(",")
            );

            match run_powershell(&script) {
                Ok(out) if out.status.success() => {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    all_resolved.extend(parse_lnk_resolution_json(&stdout));
                }
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    tracing::warn!(stderr = %stderr, "batch .lnk resolution failed");
                }
                Err(e) => {
                    tracing::warn!(error = %e, "could not invoke powershell for .lnk resolution");
                }
            }
        }

        all_resolved
    }

    /// Queries Windows Scheduled Tasks with Logon or Boot triggers (excluding
    /// `\Microsoft\Windows\*` system tasks).
    pub fn enumerate_scheduled_tasks() -> Vec<RawScheduledTask> {
        let script = r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    $_.TaskPath -notmatch '^\\Microsoft\\Windows(\\|$)' -and
    ($_.Triggers | Where-Object {
        $_.CimClass.CimClassName -in @('MSFT_TaskLogonTrigger', 'MSFT_TaskBootTrigger')
    })
})
$out = @(foreach ($t in $tasks) {
    $exec = $t.Actions | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskExecAction' } | Select-Object -First 1
    $cmd = $null
    if ($exec -and $exec.Execute) {
        $e = [string]$exec.Execute
        if (-not [string]::IsNullOrWhiteSpace($exec.Arguments)) {
            if ($e -match '\s' -and -not $e.StartsWith('"')) { $cmd = "`"$e`" $($exec.Arguments)" } else { $cmd = "$e $($exec.Arguments)" }
        } else {
            $cmd = $e
        }
    }
    $info = $null
    try { $info = $t | Get-ScheduledTaskInfo -ErrorAction Stop } catch {}
    $lastRun = $null
    $nextRun = $null
    if ($info) {
        if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { $lastRun = $info.LastRunTime.ToString('o') }
        if ($info.NextRunTime -and $info.NextRunTime.Year -gt 2000) { $nextRun = $info.NextRunTime.ToString('o') }
    }
    [PSCustomObject]@{
        TaskPath = $t.TaskPath
        TaskName = $t.TaskName
        Author = $t.Author
        Enabled = ($t.State.ToString() -ne 'Disabled')
        Command = $cmd
        LastRunTime = $lastRun
        NextRunTime = $nextRun
    }
})
ConvertTo-Json -InputObject $out -Compress -Depth 3"#;

        match run_powershell(script) {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_scheduled_tasks_json(&stdout)
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                tracing::warn!(stderr = %stderr, "scheduled task query returned non-zero");
                Vec::new()
            }
            Err(e) => {
                tracing::warn!(error = %e, "could not invoke powershell for scheduled tasks");
                Vec::new()
            }
        }
    }

    pub fn set_scheduled_task_enabled(
        task_folder: &str,
        task_name: &str,
        enable: bool,
    ) -> SentinelResult<()> {
        let cmdlet = if enable {
            "Enable-ScheduledTask"
        } else {
            "Disable-ScheduledTask"
        };
        let script = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
             $ErrorActionPreference = 'Stop'; \
             {cmdlet} -TaskPath {} -TaskName {} | Out-Null",
            ps_single_quote(task_folder),
            ps_single_quote(task_name)
        );
        let output = run_powershell(&script)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(SentinelError::System(format!(
                "{cmdlet} failed for '{task_folder}{task_name}': {stderr}"
            )));
        }
        Ok(())
    }

    pub fn delete_scheduled_task(task_folder: &str, task_name: &str) -> SentinelResult<()> {
        let script = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
             $ErrorActionPreference = 'Stop'; \
             Unregister-ScheduledTask -TaskPath {} -TaskName {} -Confirm:$false",
            ps_single_quote(task_folder),
            ps_single_quote(task_name)
        );
        let output = run_powershell(&script)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(SentinelError::System(format!(
                "Unregister-ScheduledTask failed for '{task_folder}{task_name}': {stderr}"
            )));
        }
        Ok(())
    }

    fn query_service_statuses(service_names: &[String]) -> HashMap<String, String> {
        if service_names.is_empty() {
            return HashMap::new();
        }
        let mut all_statuses = HashMap::new();
        for chunk in service_names.chunks(80) {
            let literals: Vec<String> = chunk.iter().map(|n| ps_single_quote(n)).collect();
            let script = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
                 $names = @({}); \
                 $res = @(Get-Service -Name $names -ErrorAction SilentlyContinue | ForEach-Object {{ \
                     [PSCustomObject]@{{ Name = $_.Name; Status = $_.Status.ToString().ToLowerInvariant() }} \
                 }}); \
                 ConvertTo-Json -InputObject $res -Compress",
                literals.join(",")
            );
            match run_powershell(&script) {
                Ok(out) if out.status.success() => {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    all_statuses.extend(parse_service_status_json(&stdout));
                }
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    tracing::debug!(stderr = %stderr, "service status lookup returned non-zero");
                }
                Err(e) => {
                    tracing::debug!(error = %e, "failed querying service runtime status");
                }
            }
        }
        all_statuses
    }

    /// Enumerates Win32 third-party services (`Type` 0x10 or 0x20) configured
    /// for Automatic (`Start = 2`) or Disabled (`Start = 4` when non-system
    /// or previously recorded).
    pub fn enumerate_third_party_services(
        previously_recorded: &HashSet<String>,
    ) -> Vec<RawServiceEntry> {
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let services_key = match hklm.open_subkey(SERVICES_KEY) {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!(error = %e, "could not open Services registry key");
                return Vec::new();
            }
        };

        let mut candidates = Vec::new();
        for service_name in services_key.enum_keys().filter_map(Result::ok) {
            let subkey = match services_key.open_subkey(&service_name) {
                Ok(k) => k,
                Err(_) => continue,
            };

            let svc_type: u32 = match subkey.get_value("Type") {
                Ok(v) => v,
                Err(_) => continue,
            };
            let is_win32_service = matches!(
                svc_type,
                SERVICE_WIN32_OWN_PROCESS
                    | SERVICE_WIN32_SHARE_PROCESS
                    | SERVICE_WIN32_OWN_INTERACTIVE
                    | SERVICE_WIN32_SHARE_INTERACTIVE
            );
            if !is_win32_service {
                continue;
            }

            let start: u32 = match subkey.get_value("Start") {
                Ok(v) => v,
                Err(_) => continue,
            };
            if start != SERVICE_AUTO_START && start != SERVICE_DISABLED {
                continue;
            }

            let raw_image_path: String = match subkey.get_value("ImagePath") {
                Ok(v) => v,
                Err(_) => continue,
            };
            let image_path = raw_image_path.trim_matches('\0').trim().to_string();
            if image_path.is_empty() {
                continue;
            }

            if is_core_windows_service(&service_name, &image_path) {
                continue;
            }

            let svc_lower = service_name.to_ascii_lowercase();
            let was_recorded = previously_recorded.contains(&svc_lower);
            if start == SERVICE_DISABLED && !was_recorded {
                // Only include pre-existing disabled services when their executable
                // resolves outside Windows system directories (non-system 3rd party).
                let looks_third_party = extract_executable_path(&image_path).is_some_and(|p| {
                    let s = p.to_string_lossy().to_ascii_lowercase();
                    !s.is_empty() && !s.contains(r"\windows\")
                });
                if !looks_third_party {
                    continue;
                }
            }

            let raw_display: Option<String> = subkey
                .get_value::<String, _>("DisplayName")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !s.starts_with('@'));

            let display_name = raw_display.unwrap_or_else(|| service_name.clone());
            let (start_type, enabled) = if start == SERVICE_AUTO_START {
                ("automatic", true)
            } else {
                ("disabled", false)
            };

            candidates.push(RawServiceEntry {
                service_name,
                display_name,
                executable_path: image_path.trim().to_string(),
                start_type,
                status: None,
                enabled,
            });
        }

        let names: Vec<String> = candidates.iter().map(|c| c.service_name.clone()).collect();
        let status_map = query_service_statuses(&names);
        for svc in &mut candidates {
            svc.status = status_map
                .get(&svc.service_name.to_ascii_lowercase())
                .cloned();
        }

        candidates
    }

    pub fn set_service_start_type(service_name: &str, enable: bool) -> SentinelResult<()> {
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let path = format!(r"{SERVICES_KEY}\{service_name}");
        let key = hklm
            .open_subkey_with_flags(&path, KEY_ALL_ACCESS)
            .map_err(|e| map_registry_io_error(&format!("modify service '{service_name}'"), e))?;
        let new_start: u32 = if enable {
            SERVICE_AUTO_START
        } else {
            SERVICE_DISABLED
        };
        key.set_value("Start", &new_start)
            .map_err(|e| map_registry_io_error(&format!("update Start for '{service_name}'"), e))?;
        Ok(())
    }

    pub fn delete_service(service_name: &str) -> SentinelResult<()> {
        let output = hidden_command("sc.exe")
            .args(["delete", service_name])
            .output()?;
        if !output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(SentinelError::System(format!(
                "sc.exe delete '{service_name}' failed ({:?}): {detail}",
                output.status.code()
            )));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
pub(crate) mod windows_impl {
    use super::*;

    pub fn enumerate_registry_startup_entries() -> Vec<RawStartupEntry> {
        Vec::new()
    }

    pub fn disable_registry_item(
        _location_path: &str,
        _location_type: &str,
        _name: &str,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn enable_registry_item(_location_path: &str, _name: &str) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn delete_registry_item(
        _location_path: &str,
        _name: &str,
        _enabled: bool,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn resolve_lnk_targets(_paths: &[PathBuf]) -> HashMap<String, String> {
        HashMap::new()
    }

    pub fn enumerate_scheduled_tasks() -> Vec<RawScheduledTask> {
        Vec::new()
    }

    pub fn set_scheduled_task_enabled(
        _task_folder: &str,
        _task_name: &str,
        _enable: bool,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn delete_scheduled_task(_task_folder: &str, _task_name: &str) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn enumerate_third_party_services(
        _previously_recorded: &HashSet<String>,
    ) -> Vec<RawServiceEntry> {
        Vec::new()
    }

    pub fn set_service_start_type(_service_name: &str, _enable: bool) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }

    pub fn delete_service(_service_name: &str) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented("Windows only".into()))
    }
}

pub(crate) fn startup_folder_item_path(item: &StartupItem) -> PathBuf {
    let file_name = if item.enabled {
        item.name.clone()
    } else {
        format!("{}{}", item.name, DISABLED_SUFFIX)
    };
    Path::new(&item.location_path).join(file_name)
}

/// Scans the specified Startup directories, optionally resolving `.lnk`
/// target executables in batch via `WScript.Shell`.
pub(crate) fn scan_startup_folder_entries_in(
    folders: &[PathBuf],
    resolve_shortcuts: bool,
) -> Vec<RawStartupEntry> {
    struct Candidate {
        display_name: String,
        path: PathBuf,
        folder: PathBuf,
        enabled: bool,
    }

    let mut candidates = Vec::new();
    let mut lnk_paths = Vec::new();

    for folder in folders {
        let read_dir = match std::fs::read_dir(folder) {
            Ok(r) => r,
            Err(_) => continue,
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
            if file_name.eq_ignore_ascii_case("desktop.ini") {
                continue;
            }

            let (display_name, enabled) = match file_name.strip_suffix(DISABLED_SUFFIX) {
                Some(stripped) => (stripped.to_string(), false),
                None => (file_name, true),
            };
            if display_name.is_empty() {
                continue;
            }

            if resolve_shortcuts && enabled && display_name.to_ascii_lowercase().ends_with(".lnk") {
                lnk_paths.push(path.clone());
            }

            candidates.push(Candidate {
                display_name,
                path,
                folder: folder.clone(),
                enabled,
            });
        }
    }

    let resolved_targets = if resolve_shortcuts {
        windows_impl::resolve_lnk_targets(&lnk_paths)
    } else {
        HashMap::new()
    };

    candidates
        .into_iter()
        .map(|c| {
            let path_str = c.path.to_string_lossy().to_string();
            let command = resolved_targets
                .get(&path_str.to_ascii_lowercase())
                .cloned()
                .unwrap_or(path_str);

            RawStartupEntry {
                name: c.display_name,
                command: Some(command),
                location_type: "startup_folder",
                location_path: c.folder.to_string_lossy().to_string(),
                enabled: c.enabled,
            }
        })
        .collect()
}

/// Enumerates the per-user and all-users Startup folders, resolving `.lnk`
/// targets in batch so `command` surfaces the launched executable when
/// available while `location_path` retains the Startup folder path.
fn scan_startup_folder_entries() -> Vec<RawStartupEntry> {
    let mut folders = Vec::new();
    if let Ok(appdata) = std::env::var("AppData") {
        folders.push(Path::new(&appdata).join(r"Microsoft\Windows\Start Menu\Programs\Startup"));
    }
    if let Ok(programdata) = std::env::var("ProgramData") {
        folders
            .push(Path::new(&programdata).join(r"Microsoft\Windows\Start Menu\Programs\Startup"));
    }
    scan_startup_folder_entries_in(&folders, true)
}

fn load_previously_recorded_services(conn: &rusqlite::Connection) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT service_name FROM services_snapshot") {
        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
            for name in rows.filter_map(Result::ok) {
                set.insert(name.to_ascii_lowercase());
            }
        }
    }
    if let Ok(mut stmt) =
        conn.prepare("SELECT location_path FROM startup_items WHERE location_type = 'service'")
    {
        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
            for path in rows.filter_map(Result::ok) {
                if let Ok(name) = extract_service_name(&path) {
                    set.insert(name.to_ascii_lowercase());
                }
            }
        }
    }
    set
}

fn collect_startup_snapshot(conn: &rusqlite::Connection) -> StartupScanSnapshot {
    let mut entries = windows_impl::enumerate_registry_startup_entries();
    entries.extend(scan_startup_folder_entries());

    let scheduled_tasks = windows_impl::enumerate_scheduled_tasks();
    for task in &scheduled_tasks {
        entries.push(RawStartupEntry {
            name: task.task_name.clone(),
            command: task.command.clone(),
            location_type: "scheduled_task",
            location_path: task.task_folder.clone(),
            enabled: task.enabled,
        });
    }

    let previously_recorded = load_previously_recorded_services(conn);
    let services = windows_impl::enumerate_third_party_services(&previously_recorded);
    for svc in &services {
        entries.push(RawStartupEntry {
            name: svc.display_name.clone(),
            command: Some(svc.executable_path.clone()),
            location_type: "service",
            location_path: format!(
                r"HKLM\SYSTEM\CurrentControlSet\Services\{}",
                svc.service_name
            ),
            enabled: svc.enabled,
        });
    }

    StartupScanSnapshot {
        entries,
        scheduled_tasks,
        services,
    }
}

pub(crate) fn upsert_and_prune_startup_scan(
    conn: &mut rusqlite::Connection,
    snapshot: &StartupScanSnapshot,
) -> SentinelResult<()> {
    let tx = conn.transaction()?;

    let mut seen_startup_keys: HashSet<(String, String, String)> =
        HashSet::with_capacity(snapshot.entries.len());

    for entry in &snapshot.entries {
        let impact_score = compute_impact_score(entry.location_type, entry.command.as_deref());
        tx.execute(
            "INSERT INTO startup_items (name, command, location_type, location_path, enabled, impact_score, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
             ON CONFLICT(location_type, location_path, name) DO UPDATE SET
                command = CASE
                    WHEN excluded.location_type = 'startup_folder'
                         AND excluded.enabled = 0
                         AND startup_items.command IS NOT NULL
                         AND startup_items.command NOT LIKE '%.sentinel_disabled'
                    THEN startup_items.command
                    ELSE excluded.command
                END,
                enabled = excluded.enabled,
                impact_score = excluded.impact_score,
                last_seen_at = datetime('now')",
            rusqlite::params![
                entry.name,
                entry.command,
                entry.location_type,
                entry.location_path,
                entry.enabled as i64,
                impact_score,
            ],
        )?;
        seen_startup_keys.insert((
            entry.location_type.to_string(),
            entry.location_path.clone(),
            entry.name.clone(),
        ));
    }

    // Prune stale startup_items rows deterministically by identity key so
    // back-to-back scans within the same second remain accurate.
    let stale_startup_ids: Vec<i64> = {
        let mut stmt =
            tx.prepare("SELECT id, location_type, location_path, name FROM startup_items")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        let mut ids = Vec::new();
        for row in rows {
            let (id, loc_type, loc_path, name) = row?;
            if !seen_startup_keys.contains(&(loc_type, loc_path, name)) {
                ids.push(id);
            }
        }
        ids
    };
    let pruned_items = stale_startup_ids.len();
    for id in stale_startup_ids {
        tx.execute(
            "DELETE FROM startup_items WHERE id = ?1",
            rusqlite::params![id],
        )?;
    }
    if pruned_items > 0 {
        tracing::info!(pruned = pruned_items, "removed stale startup_items rows");
    }

    // Upsert & prune scheduled_tasks_snapshot.
    let mut seen_tasks: HashSet<String> = HashSet::with_capacity(snapshot.scheduled_tasks.len());
    for task in &snapshot.scheduled_tasks {
        let full_task_path = format!("{}{}", task.task_folder, task.task_name);
        tx.execute(
            "INSERT INTO scheduled_tasks_snapshot (task_path, task_name, publisher, enabled, last_run_time, next_run_time, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
             ON CONFLICT(task_path) DO UPDATE SET
                task_name = excluded.task_name,
                publisher = excluded.publisher,
                enabled = excluded.enabled,
                last_run_time = excluded.last_run_time,
                next_run_time = excluded.next_run_time,
                last_seen_at = datetime('now')",
            rusqlite::params![
                full_task_path,
                task.task_name,
                task.publisher,
                task.enabled as i64,
                task.last_run_time,
                task.next_run_time,
            ],
        )?;
        seen_tasks.insert(full_task_path);
    }

    let stale_task_ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id, task_path FROM scheduled_tasks_snapshot")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut ids = Vec::new();
        for row in rows {
            let (id, task_path) = row?;
            if !seen_tasks.contains(&task_path) {
                ids.push(id);
            }
        }
        ids
    };
    for id in stale_task_ids {
        tx.execute(
            "DELETE FROM scheduled_tasks_snapshot WHERE id = ?1",
            rusqlite::params![id],
        )?;
    }

    // Upsert & prune services_snapshot.
    let mut seen_services: HashSet<String> = HashSet::with_capacity(snapshot.services.len());
    for svc in &snapshot.services {
        tx.execute(
            "INSERT INTO services_snapshot (service_name, display_name, executable_path, start_type, status, is_signed, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, datetime('now'))
             ON CONFLICT(service_name) DO UPDATE SET
                display_name = excluded.display_name,
                executable_path = excluded.executable_path,
                start_type = excluded.start_type,
                status = COALESCE(excluded.status, services_snapshot.status),
                last_seen_at = datetime('now')",
            rusqlite::params![
                svc.service_name,
                svc.display_name,
                svc.executable_path,
                svc.start_type,
                svc.status,
            ],
        )?;
        seen_services.insert(svc.service_name.clone());
    }

    let stale_service_ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id, service_name FROM services_snapshot")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut ids = Vec::new();
        for row in rows {
            let (id, service_name) = row?;
            if !seen_services.contains(&service_name) {
                ids.push(id);
            }
        }
        ids
    };
    for id in stale_service_ids {
        tx.execute(
            "DELETE FROM services_snapshot WHERE id = ?1",
            rusqlite::params![id],
        )?;
    }

    tx.commit()?;
    Ok(())
}

pub(crate) fn scan_startup_items_with_conn(
    conn: &mut rusqlite::Connection,
) -> SentinelResult<Vec<StartupItem>> {
    tracing::info!("starting startup items scan");
    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('startup', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    let snapshot = collect_startup_snapshot(conn);
    let count = snapshot.entries.len();

    if let Err(e) = upsert_and_prune_startup_scan(conn, &snapshot) {
        let _ = conn.execute(
            "UPDATE scan_history SET status = 'failed', completed_at = datetime('now') WHERE id = ?1",
            rusqlite::params![scan_id],
        );
        log_action(conn, "scan", "startup_items", false, Some(&e.to_string()));
        return Err(e);
    }

    conn.execute(
        "UPDATE scan_history SET status = 'completed', completed_at = datetime('now'), items_found = ?1 WHERE id = ?2",
        rusqlite::params![count as i64, scan_id],
    )?;
    let detail = format!(
        "discovered {count} startup entries ({} scheduled tasks, {} services)",
        snapshot.scheduled_tasks.len(),
        snapshot.services.len()
    );
    log_action(conn, "scan", "startup_items", true, Some(&detail));

    tracing::info!(found = count, "startup items scan complete");
    fetch_startup_items_from_db(conn)
}

#[tauri::command]
pub async fn scan_startup_items(pool: State<'_, DbPool>) -> SentinelResult<Vec<StartupItem>> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("scan_startup_items", move || {
        let mut conn = pool.get()?;
        scan_startup_items_with_conn(&mut conn)
    })
    .await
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
    conn.query_row(
        "SELECT id, name, command, location_type, location_path, enabled, impact_score, last_seen_at
         FROM startup_items WHERE id = ?1",
        rusqlite::params![id],
        |row| {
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
        },
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => {
            SentinelError::Other(format!("startup item id {id} not found"))
        }
        other => SentinelError::Database(other),
    })
}

pub(crate) fn toggle_startup_item_with_conn(
    conn: &rusqlite::Connection,
    id: i64,
) -> SentinelResult<StartupItem> {
    let item = get_startup_item(conn, id)?;

    let result: SentinelResult<(bool, Option<String>)> = (|| match item.location_type.as_str() {
        "registry_run" | "run_once" => {
            let new_enabled = if item.enabled {
                windows_impl::disable_registry_item(
                    &item.location_path,
                    &item.location_type,
                    &item.name,
                )?;
                false
            } else {
                windows_impl::enable_registry_item(&item.location_path, &item.name)?;
                true
            };
            Ok((new_enabled, None))
        }
        "startup_folder" => {
            let current_path = startup_folder_item_path(&item);
            if !current_path.exists() {
                return Err(SentinelError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("startup folder item not found: {}", current_path.display()),
                )));
            }
            let new_enabled = !item.enabled;
            let new_file_name = if new_enabled {
                item.name.clone()
            } else {
                format!("{}{}", item.name, DISABLED_SUFFIX)
            };
            let new_path = Path::new(&item.location_path).join(new_file_name);
            std::fs::rename(&current_path, &new_path)?;

            let updated_cmd =
                if item.command.as_deref() == Some(current_path.to_string_lossy().as_ref()) {
                    Some(new_path.to_string_lossy().to_string())
                } else {
                    None
                };
            Ok((new_enabled, updated_cmd))
        }
        "scheduled_task" => {
            if is_protected_scheduled_task_path(&item.location_path) {
                return Err(SentinelError::Other(format!(
                    "Refused to modify protected system scheduled task '{}{}'",
                    item.location_path, item.name
                )));
            }
            let new_enabled = !item.enabled;
            windows_impl::set_scheduled_task_enabled(&item.location_path, &item.name, new_enabled)?;
            let full_task_path = format!("{}{}", item.location_path, item.name);
            conn.execute(
                "UPDATE scheduled_tasks_snapshot SET enabled = ?1 WHERE task_path = ?2",
                rusqlite::params![new_enabled as i64, full_task_path],
            )?;
            Ok((new_enabled, None))
        }
        "service" => {
            let service_name = extract_service_name(&item.location_path)?;
            if is_protected_registry_path(&item.location_path)
                || is_core_windows_service(&service_name, item.command.as_deref().unwrap_or(""))
            {
                return Err(SentinelError::Other(format!(
                    "Refused to modify protected system service '{service_name}'"
                )));
            }
            let new_enabled = !item.enabled;
            windows_impl::set_service_start_type(&service_name, new_enabled)?;
            let new_start_type = if new_enabled { "automatic" } else { "disabled" };
            conn.execute(
                "UPDATE services_snapshot SET start_type = ?1 WHERE service_name = ?2",
                rusqlite::params![new_start_type, service_name],
            )?;
            Ok((new_enabled, None))
        }
        other => Err(SentinelError::NotImplemented(format!(
            "toggle not supported for '{other}'"
        ))),
    })();

    match result {
        Ok((new_enabled, updated_cmd)) => {
            if let Some(cmd) = updated_cmd {
                conn.execute(
                    "UPDATE startup_items SET enabled = ?1, command = ?2 WHERE id = ?3",
                    rusqlite::params![new_enabled as i64, cmd, id],
                )?;
            } else {
                conn.execute(
                    "UPDATE startup_items SET enabled = ?1 WHERE id = ?2",
                    rusqlite::params![new_enabled as i64, id],
                )?;
            }

            let detail = format!(
                "{} ({}) -> {}",
                item.location_type,
                item.location_path,
                if new_enabled { "enabled" } else { "disabled" }
            );
            log_action(conn, "toggle_startup", &item.name, true, Some(&detail));
            get_startup_item(conn, id)
        }
        Err(e) => {
            log_action(
                conn,
                "toggle_startup",
                &item.name,
                false,
                Some(&e.to_string()),
            );
            Err(e)
        }
    }
}

/// Flips an item's enabled state across Registry Run/RunOnce, Startup folder
/// items, Scheduled Tasks, and third-party Windows Services.
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub async fn toggle_startup_item(pool: State<'_, DbPool>, id: i64) -> SentinelResult<StartupItem> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("toggle_startup_item", move || {
        let conn = pool.get()?;
        toggle_startup_item_with_conn(&conn, id)
    })
    .await
}

pub(crate) fn delete_startup_item_with_conn(
    conn: &rusqlite::Connection,
    id: i64,
) -> SentinelResult<()> {
    let item = get_startup_item(conn, id)?;

    let result: SentinelResult<()> = (|| match item.location_type.as_str() {
        "registry_run" | "run_once" => {
            windows_impl::delete_registry_item(&item.location_path, &item.name, item.enabled)
        }
        "startup_folder" => {
            let path = startup_folder_item_path(&item);
            let use_recycle_bin = get_setting_bool(conn, "use_recycle_bin", true);
            delete_path_safe(&path, use_recycle_bin)
        }
        "scheduled_task" => {
            if is_protected_scheduled_task_path(&item.location_path) {
                return Err(SentinelError::Other(format!(
                    "Refused to delete protected system scheduled task '{}{}'",
                    item.location_path, item.name
                )));
            }
            windows_impl::delete_scheduled_task(&item.location_path, &item.name)?;
            let full_task_path = format!("{}{}", item.location_path, item.name);
            conn.execute(
                "DELETE FROM scheduled_tasks_snapshot WHERE task_path = ?1",
                rusqlite::params![full_task_path],
            )?;
            Ok(())
        }
        "service" => {
            let service_name = extract_service_name(&item.location_path)?;
            if is_protected_registry_path(&item.location_path)
                || is_core_windows_service(&service_name, item.command.as_deref().unwrap_or(""))
            {
                return Err(SentinelError::Other(format!(
                    "Refused to delete protected system service '{service_name}'"
                )));
            }
            windows_impl::delete_service(&service_name)?;
            conn.execute(
                "DELETE FROM services_snapshot WHERE service_name = ?1",
                rusqlite::params![service_name],
            )?;
            Ok(())
        }
        other => Err(SentinelError::NotImplemented(format!(
            "delete not supported for '{other}'"
        ))),
    })();

    match result {
        Ok(()) => {
            conn.execute(
                "DELETE FROM startup_items WHERE id = ?1",
                rusqlite::params![id],
            )?;
            let detail = format!("removed {} ({})", item.location_type, item.location_path);
            log_action(conn, "delete_startup", &item.name, true, Some(&detail));
            Ok(())
        }
        Err(e) => {
            log_action(
                conn,
                "delete_startup",
                &item.name,
                false,
                Some(&e.to_string()),
            );
            Err(e)
        }
    }
}

/// Permanently removes a startup entry (Registry value deleted, Startup-folder
/// file deleted safely, Scheduled Task unregistered, or non-OS Service deleted).
///
/// WINDOWS: requires runtime verification.
#[tauri::command]
pub async fn delete_startup_item(pool: State<'_, DbPool>, id: i64) -> SentinelResult<()> {
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("delete_startup_item", move || {
        let conn = pool.get()?;
        delete_startup_item_with_conn(&conn, id)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;
    use crate::safety::set_setting;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "sentinel_startup_test_{prefix}_{}_{}",
                std::process::id(),
                seq
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn compute_impact_score_respects_weights_and_bounds() {
        let run_once = compute_impact_score_with_size("run_once", Some(r"C:\Tools\once.exe"), None);
        let task =
            compute_impact_score_with_size("scheduled_task", Some(r"C:\Tools\task.exe"), None);
        let folder =
            compute_impact_score_with_size("startup_folder", Some(r"C:\Tools\app.exe"), None);
        let reg_run =
            compute_impact_score_with_size("registry_run", Some(r"C:\Tools\app.exe"), None);
        let svc = compute_impact_score_with_size("service", Some(r"C:\Tools\svc.exe"), None);

        assert!(run_once < task);
        assert!(task < folder);
        assert!(folder < reg_run);
        assert!(reg_run < svc);

        // Larger binary increases score monotonically without exceeding 100.
        let small = compute_impact_score_with_size(
            "registry_run",
            Some(r"C:\Tools\mini.exe"),
            Some(64 * 1024),
        );
        let medium = compute_impact_score_with_size(
            "registry_run",
            Some(r"C:\Tools\medium.exe"),
            Some(12 * 1024 * 1024),
        );
        let huge = compute_impact_score_with_size(
            "service",
            Some(r#""C:\Program Files\Docker\Docker\dockerd.exe" --daemon"#),
            Some(250 * 1024 * 1024),
        );
        assert!(small < medium);
        assert!(medium < huge);
        assert!((1..=100).contains(&run_once));
        assert!((1..=100).contains(&huge));
        assert_eq!(huge, 100);

        // Real file on disk contributes measurable binary size weight.
        let tmp = TempDirGuard::new("impact_file");
        let bin_path = tmp.path.join("heavy_app.exe");
        std::fs::write(&bin_path, vec![0u8; 3 * 1024 * 1024]).unwrap();
        let cmd_str = format!("\"{}\" --minimized", bin_path.display());
        let with_file = compute_impact_score("registry_run", Some(&cmd_str));
        let without_file =
            compute_impact_score("registry_run", Some(r"C:\DoesNotExist\missing_app.exe"));
        assert!(with_file > without_file);
        assert!((1..=100).contains(&with_file));
    }

    #[test]
    fn extract_executable_and_core_service_guards() {
        let quoted = extract_executable_path(r#""C:\Program Files\My App\launcher.exe" --bg"#);
        assert_eq!(
            quoted.as_deref(),
            Some(Path::new(r"C:\Program Files\My App\launcher.exe"))
        );

        let unquoted = extract_executable_path(r"C:\Program Files\Vendor\agent.exe /svc");
        assert_eq!(
            unquoted.as_deref(),
            Some(Path::new(r"C:\Program Files\Vendor\agent.exe"))
        );

        assert!(is_core_windows_service(
            "MyCustomName",
            r"\SystemRoot\System32\svchost.exe -k netsvcs"
        ));
        assert!(is_core_windows_service(
            "MyCustomName",
            r"System32\svchost.exe"
        ));
        assert!(is_core_windows_service("wuauserv", r"C:\Custom\fake.exe"));
        assert!(is_core_windows_service(
            "CDPUserSvc_12345",
            r"C:\Custom\cdp.exe"
        ));
        assert!(!is_core_windows_service(
            "DockerDesktopSvc",
            r#""C:\Program Files\Docker\Docker\com.docker.service" --run"#
        ));

        assert!(is_protected_scheduled_task_path(
            r"\Microsoft\Windows\UpdateOrchestrator\"
        ));
        assert!(is_protected_scheduled_task_path(r"\Microsoft\Windows"));
        assert!(!is_protected_scheduled_task_path(r"\OneDrive\"));
        assert!(!is_protected_scheduled_task_path(r"\"));

        assert_eq!(
            extract_service_name(r"HKLM\SYSTEM\CurrentControlSet\Services\MyThirdPartySvc")
                .unwrap(),
            "MyThirdPartySvc"
        );
        assert!(extract_service_name(r"HKLM\SYSTEM\CurrentControlSet\Services").is_err());
        assert!(extract_service_name(r"HKLM\SOFTWARE\Other").is_err());
    }

    #[test]
    fn startup_folder_scan_toggle_and_delete_in_temp_dir() {
        let tmp = TempDirGuard::new("folder_toggle");
        let db_path = tmp.path.join("sentinel.db");
        let startup_dir = tmp.path.join("Startup");
        std::fs::create_dir_all(&startup_dir).unwrap();

        let active_script = startup_dir.join("MyLauncher.bat");
        let disabled_shortcut = startup_dir.join("OldUpdater.lnk.sentinel_disabled");
        let desktop_ini = startup_dir.join("desktop.ini");
        std::fs::write(&active_script, b"@echo off\r\n").unwrap();
        std::fs::write(&disabled_shortcut, b"stub").unwrap();
        std::fs::write(&desktop_ini, b"[.ShellClassInfo]\r\n").unwrap();

        let scanned = scan_startup_folder_entries_in(std::slice::from_ref(&startup_dir), false);
        assert_eq!(scanned.len(), 2);

        let launcher = scanned.iter().find(|e| e.name == "MyLauncher.bat").unwrap();
        assert!(launcher.enabled);
        assert_eq!(launcher.location_type, "startup_folder");
        assert_eq!(launcher.location_path, startup_dir.to_string_lossy());

        let old_upd = scanned.iter().find(|e| e.name == "OldUpdater.lnk").unwrap();
        assert!(!old_upd.enabled);

        let pool = init_pool_at(&db_path).unwrap();
        let mut conn = pool.get().unwrap();
        set_setting(&conn, "use_recycle_bin", "false").unwrap();

        let snapshot = StartupScanSnapshot {
            entries: scanned,
            scheduled_tasks: Vec::new(),
            services: Vec::new(),
        };
        upsert_and_prune_startup_scan(&mut conn, &snapshot).unwrap();

        let items = fetch_startup_items_from_db(&conn).unwrap();
        assert_eq!(items.len(), 2);
        let launcher_item = items.iter().find(|i| i.name == "MyLauncher.bat").unwrap();
        assert!(launcher_item.impact_score.is_some());

        // Toggle MyLauncher.bat -> disabled (.sentinel_disabled)
        let toggled_off = toggle_startup_item_with_conn(&conn, launcher_item.id).unwrap();
        assert!(!toggled_off.enabled);
        assert!(!active_script.exists());
        assert!(startup_dir
            .join("MyLauncher.bat.sentinel_disabled")
            .exists());

        // Toggle back -> enabled
        let toggled_on = toggle_startup_item_with_conn(&conn, launcher_item.id).unwrap();
        assert!(toggled_on.enabled);
        assert!(active_script.exists());
        assert!(!startup_dir
            .join("MyLauncher.bat.sentinel_disabled")
            .exists());

        // Delete disabled item safely
        let old_item = items.iter().find(|i| i.name == "OldUpdater.lnk").unwrap();
        delete_startup_item_with_conn(&conn, old_item.id).unwrap();
        assert!(!disabled_shortcut.exists());
        assert_eq!(fetch_startup_items_from_db(&conn).unwrap().len(), 1);

        // Verify audit log entries were recorded via crate::safety::log_action
        let log_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE action_type IN ('toggle_startup', 'delete_startup') AND success = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(log_count, 3);
    }

    #[test]
    fn sqlite_upsert_and_prune_via_init_pool_at() {
        let tmp = TempDirGuard::new("db_upsert_prune");
        let db_path = tmp.path.join("sentinel.db");
        let pool = init_pool_at(&db_path).unwrap();
        let mut conn = pool.get().unwrap();

        let startup_dir = tmp.path.join("Startup");
        std::fs::create_dir_all(&startup_dir).unwrap();

        let first_snapshot = StartupScanSnapshot {
            entries: vec![
                RawStartupEntry {
                    name: "AppOne".into(),
                    command: Some(r"C:\Program Files\AppOne\app.exe".into()),
                    location_type: "registry_run",
                    location_path: r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run".into(),
                    enabled: true,
                },
                RawStartupEntry {
                    name: "Discord.lnk".into(),
                    command: Some(r"C:\Users\demo\AppData\Local\Discord\Update.exe".into()),
                    location_type: "startup_folder",
                    location_path: startup_dir.to_string_lossy().to_string(),
                    enabled: true,
                },
                RawStartupEntry {
                    name: "VendorTask".into(),
                    command: Some(r"C:\Program Files\Vendor\task.exe --sync".into()),
                    location_type: "scheduled_task",
                    location_path: r"\Vendor\".into(),
                    enabled: true,
                },
                RawStartupEntry {
                    name: "Vendor Sync Service".into(),
                    command: Some(r"C:\Program Files\Vendor\syncsvc.exe".into()),
                    location_type: "service",
                    location_path: r"HKLM\SYSTEM\CurrentControlSet\Services\VendorSyncSvc".into(),
                    enabled: true,
                },
            ],
            scheduled_tasks: vec![RawScheduledTask {
                task_folder: r"\Vendor\".into(),
                task_name: "VendorTask".into(),
                publisher: Some("Vendor Inc.".into()),
                command: Some(r"C:\Program Files\Vendor\task.exe --sync".into()),
                enabled: true,
                last_run_time: Some("2026-12-15T10:00:00Z".into()),
                next_run_time: None,
            }],
            services: vec![RawServiceEntry {
                service_name: "VendorSyncSvc".into(),
                display_name: "Vendor Sync Service".into(),
                executable_path: r"C:\Program Files\Vendor\syncsvc.exe".into(),
                start_type: "automatic",
                status: Some("running".into()),
                enabled: true,
            }],
        };

        upsert_and_prune_startup_scan(&mut conn, &first_snapshot).unwrap();
        let items_after_first = fetch_startup_items_from_db(&conn).unwrap();
        assert_eq!(items_after_first.len(), 4);
        let discord_id = items_after_first
            .iter()
            .find(|i| i.name == "Discord.lnk")
            .unwrap()
            .id;

        // Second scan: AppOne removed, VendorTask & VendorSyncSvc removed,
        // Discord.lnk is now disabled (fallback path in RawStartupEntry should
        // preserve the previously resolved executable command!).
        let second_snapshot = StartupScanSnapshot {
            entries: vec![RawStartupEntry {
                name: "Discord.lnk".into(),
                command: Some(
                    startup_dir
                        .join("Discord.lnk.sentinel_disabled")
                        .to_string_lossy()
                        .to_string(),
                ),
                location_type: "startup_folder",
                location_path: startup_dir.to_string_lossy().to_string(),
                enabled: false,
            }],
            scheduled_tasks: Vec::new(),
            services: Vec::new(),
        };

        upsert_and_prune_startup_scan(&mut conn, &second_snapshot).unwrap();
        let items_after_second = fetch_startup_items_from_db(&conn).unwrap();
        assert_eq!(items_after_second.len(), 1);
        assert_eq!(items_after_second[0].id, discord_id);
        assert!(!items_after_second[0].enabled);
        assert_eq!(
            items_after_second[0].command.as_deref(),
            Some(r"C:\Users\demo\AppData\Local\Discord\Update.exe")
        );

        let task_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM scheduled_tasks_snapshot", [], |r| {
                r.get(0)
            })
            .unwrap();
        let svc_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM services_snapshot", [], |r| r.get(0))
            .unwrap();
        assert_eq!(task_count, 0);
        assert_eq!(svc_count, 0);
    }

    #[test]
    fn powershell_json_parsers_handle_single_array_and_empty() {
        let lnk_single = r#"{"Path":"C:\\Startup\\App.lnk","Target":"C:\\Program Files\\App\\app.exe","Args":"--silent"}"#;
        let parsed_lnk = parse_lnk_resolution_json(lnk_single);
        assert_eq!(
            parsed_lnk.get("c:\\startup\\app.lnk").map(String::as_str),
            Some(r#""C:\Program Files\App\app.exe" --silent"#)
        );
        assert!(parse_lnk_resolution_json("[]").is_empty());
        assert!(parse_lnk_resolution_json("").is_empty());

        let task_array = r#"[
            {"TaskPath":"\\Microsoft\\Windows\\Defrag\\","TaskName":"ScheduledDefrag","Author":"Microsoft","Enabled":true,"Command":"defrag.exe"},
            {"TaskPath":"\\","TaskName":"UserSync","Author":"Acme","Enabled":false,"Command":"C:\\Acme\\sync.exe","LastRunTime":"2026-12-15T08:00:00Z","NextRunTime":null}
        ]"#;
        let tasks = parse_scheduled_tasks_json(task_array);
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].task_name, "UserSync");
        assert!(!tasks[0].enabled);
        assert_eq!(tasks[0].publisher.as_deref(), Some("Acme"));

        let svc_single = r#"{"Name":"DockerSvc","Status":"Running"}"#;
        let statuses = parse_service_status_json(svc_single);
        assert_eq!(
            statuses.get("dockersvc").map(String::as_str),
            Some("running")
        );
    }

    #[test]
    fn toggle_refuses_protected_service_and_task() {
        let tmp = TempDirGuard::new("safety_guard");
        let db_path = tmp.path.join("sentinel.db");
        let pool = init_pool_at(&db_path).unwrap();
        let conn = pool.get().unwrap();

        conn.execute(
            "INSERT INTO startup_items (name, command, location_type, location_path, enabled, impact_score)
             VALUES ('wuauserv', 'C:\\Windows\\System32\\svchost.exe -k netsvcs', 'service', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\wuauserv', 1, 50)",
            [],
        )
        .unwrap();
        let svc_id = conn.last_insert_rowid();
        assert!(toggle_startup_item_with_conn(&conn, svc_id).is_err());
        assert!(delete_startup_item_with_conn(&conn, svc_id).is_err());

        conn.execute(
            "INSERT INTO startup_items (name, command, location_type, location_path, enabled, impact_score)
             VALUES ('WinTask', 'C:\\Windows\\System32\\task.exe', 'scheduled_task', '\\Microsoft\\Windows\\Maintenance\\', 1, 30)",
            [],
        )
        .unwrap();
        let task_id = conn.last_insert_rowid();
        assert!(toggle_startup_item_with_conn(&conn, task_id).is_err());
        assert!(delete_startup_item_with_conn(&conn, task_id).is_err());
    }
}
