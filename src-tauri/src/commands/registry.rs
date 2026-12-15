use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::Utc;
use serde::Serialize;
use tauri::State;

use crate::db::DbPool;
use crate::error::{SentinelError, SentinelResult};
use crate::safety;

static BACKUP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistryIssue {
    pub id: i64,
    pub issue_type: String,
    pub registry_path: String,
    pub explanation: String,
    pub severity: String,
    pub discovered_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistryCleanReport {
    pub fixed: i64,
    pub failed: Vec<String>,
    pub backup_files: Vec<String>,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistryValueEntry {
    pub name: String,
    pub value_type: String,
    pub data: String,
    pub raw_size: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistryBrowseResult {
    pub path: String,
    pub hive: String,
    pub subkeys: Vec<String>,
    pub values: Vec<RegistryValueEntry>,
    pub is_protected: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistrySearchHit {
    pub registry_path: String,
    pub value_name: Option<String>,
    pub value_data: Option<String>,
    pub match_kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct RegistryBackupEntry {
    pub id: i64,
    pub registry_path: String,
    pub backup_file: String,
    pub reason: String,
    pub created_at: String,
}

/// Internal candidate issue produced by registry scanners before DB persistence.
#[derive(Debug, Clone)]
struct NewRegistryIssue {
    issue_type: &'static str,
    registry_path: String,
    explanation: String,
    severity: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegValueKind {
    None,
    Sz,
    ExpandSz,
    Binary,
    Dword,
    DwordBigEndian,
    Link,
    MultiSz,
    Qword,
    Other(u32),
}

#[derive(Debug, Clone)]
pub(crate) struct RegExportValue {
    pub name: String,
    pub kind: RegValueKind,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct RegExportKey {
    pub long_path: String,
    pub values: Vec<RegExportValue>,
}

// ---------------------------------------------------------------------
// Cross-module path, command, value, and .reg formatting helpers
// ---------------------------------------------------------------------

/// Splits a registry path into canonical short hive (`HKCU`, `HKLM`, `HKCR`,
/// `HKU`, `HKCC`) and relative subkey path.
pub(crate) fn parse_hive_and_subkey(full_path: &str) -> Result<(&'static str, String), String> {
    let trimmed = full_path.trim().trim_matches('\\');
    if trimmed.is_empty() {
        return Err("empty registry path".to_string());
    }

    let (hive_part, subkey_part) = match trimmed.split_once('\\') {
        Some((h, rest)) => (h.trim(), rest.trim_matches('\\')),
        None => (trimmed, ""),
    };

    let canonical_hive = match hive_part.to_ascii_uppercase().as_str() {
        "HKCU" | "HKEY_CURRENT_USER" => "HKCU",
        "HKLM" | "HKEY_LOCAL_MACHINE" => "HKLM",
        "HKCR" | "HKEY_CLASSES_ROOT" => "HKCR",
        "HKU" | "HKEY_USERS" => "HKU",
        "HKCC" | "HKEY_CURRENT_CONFIG" => "HKCC",
        _ => {
            return Err(format!(
                "unsupported or invalid registry hive in path '{full_path}'"
            ))
        }
    };

    Ok((canonical_hive, subkey_part.to_string()))
}

fn hive_long_name(canonical_hive: &str) -> &'static str {
    match canonical_hive {
        "HKCU" => "HKEY_CURRENT_USER",
        "HKLM" => "HKEY_LOCAL_MACHINE",
        "HKCR" => "HKEY_CLASSES_ROOT",
        "HKU" => "HKEY_USERS",
        "HKCC" => "HKEY_CURRENT_CONFIG",
        _ => "HKEY_CURRENT_USER",
    }
}

fn canonical_from_parts(hive: &str, subkey: &str) -> String {
    if subkey.is_empty() {
        hive.to_string()
    } else {
        format!("{hive}\\{subkey}")
    }
}

fn long_path_from_parts(hive: &str, subkey: &str) -> String {
    let long_hive = hive_long_name(hive);
    if subkey.is_empty() {
        long_hive.to_string()
    } else {
        format!("{long_hive}\\{subkey}")
    }
}

/// Canonicalizes `path` first so long hive names such as `HKEY_LOCAL_MACHINE\SAM`
/// are never missed by `safety::is_protected_registry_path`.
pub(crate) fn is_protected_reg_path(path: &str) -> bool {
    if safety::is_protected_registry_path(path) {
        return true;
    }
    match parse_hive_and_subkey(path) {
        Ok((hive, subkey)) => {
            let canonical = canonical_from_parts(hive, &subkey);
            safety::is_protected_registry_path(&canonical)
        }
        Err(_) => true,
    }
}

/// Validates safety when deleting a single value inside `key_path` (e.g., from
/// `Run`, `SharedDLLs`, or `Shell Extensions\Approved`). Blocks bare hive roots
/// and protected container prefixes (such as `SAM`, `SECURITY`, `Winlogon`).
fn is_protected_value_target(key_path: &str, value_name: &str) -> bool {
    let Ok((hive, subkey)) = parse_hive_and_subkey(key_path) else {
        return true;
    };
    if subkey.is_empty() {
        return true;
    }
    let canonical_key = canonical_from_parts(hive, &subkey);
    let child_like = if value_name.is_empty() {
        canonical_key
    } else {
        format!("{canonical_key}\\{value_name}")
    };
    is_protected_reg_path(&child_like)
}

/// Parses an issue target path of the form `HKCU\...\Key [Value: Foo]` into
/// `(key_path, Some("Foo"))`, or `(key_path, None)` for whole-key targets.
pub(crate) fn parse_issue_target(registry_path: &str) -> (String, Option<String>) {
    if let Some((key_part, rest)) = registry_path.split_once(" [Value: ") {
        if let Some(val_name) = rest.strip_suffix(']') {
            return (key_part.trim().to_string(), Some(val_name.to_string()));
        }
    }
    (registry_path.trim().to_string(), None)
}

fn lookup_system_env_var(name: &str) -> Option<String> {
    let find_ci = |target: &str| -> Option<String> {
        std::env::vars()
            .find(|(k, _)| k.eq_ignore_ascii_case(target))
            .map(|(_, v)| v)
            .filter(|v| !v.is_empty())
    };

    if let Some(val) = find_ci(name) {
        return Some(val);
    }

    if name.eq_ignore_ascii_case("WINDIR") {
        if let Some(sr) = find_ci("SystemRoot") {
            return Some(sr);
        }
    } else if name.eq_ignore_ascii_case("SystemRoot") {
        if let Some(wd) = find_ci("WINDIR") {
            return Some(wd);
        }
    }

    #[cfg(windows)]
    if name.eq_ignore_ascii_case("SystemRoot") || name.eq_ignore_ascii_case("WINDIR") {
        return Some(r"C:\Windows".to_string());
    }

    None
}

fn expand_env_vars_with<F>(input: &str, lookup: &F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;
    let bytes = input.as_bytes();

    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            if let Some(rel_end) = input[idx + 1..].find('%') {
                let end = idx + 1 + rel_end;
                let var_name = &input[idx + 1..end];
                if !var_name.is_empty() && !var_name.contains(char::is_whitespace) {
                    if let Some(val) = lookup(var_name) {
                        out.push_str(&val);
                        idx = end + 1;
                        continue;
                    }
                }
            }
        }
        if let Some(ch) = input[idx..].chars().next() {
            out.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }

    out
}

pub(crate) fn expand_env_vars(input: &str) -> String {
    expand_env_vars_with(input, &lookup_system_env_var)
}

fn extract_exe_from_unquoted(expanded: &str) -> Option<String> {
    const KNOWN_EXTS: &[&str] = &[
        ".exe", ".dll", ".ocx", ".cpl", ".msc", ".bat", ".cmd", ".scr", ".msi", ".ps1", ".vbs",
        ".sys",
    ];

    let first_token = expanded.split_whitespace().next().unwrap_or("").trim();
    if first_token.is_empty() {
        return None;
    }

    // Only span spaces when the command begins with a filesystem path (contains `\` or `/`),
    // so shell placeholders or bare verbs like `%1 C:\Windows\regedit.exe` or `msiexec /X...`
    // never swallow trailing arguments as part of the executable path.
    if !first_token.contains('\\') && !first_token.contains('/') {
        return Some(first_token.to_string());
    }

    let lower = expanded.to_ascii_lowercase();
    let mut earliest_end: Option<usize> = None;

    for ext in KNOWN_EXTS {
        let mut search_start = 0;
        while let Some(rel) = lower[search_start..].find(ext) {
            let ext_start = search_start + rel;
            let ext_end = ext_start + ext.len();
            let boundary_ok =
                ext_end == expanded.len() || expanded[ext_end..].starts_with(char::is_whitespace);
            if boundary_ok {
                let is_earlier = match earliest_end {
                    None => true,
                    Some(cur) => ext_end < cur,
                };
                if is_earlier {
                    earliest_end = Some(ext_end);
                }
                break;
            }
            search_start = ext_start + 1;
        }
    }

    if let Some(end) = earliest_end {
        let token = expanded[..end].trim();
        if !token.is_empty() {
            return Some(token.to_string());
        }
    }

    expanded
        .split_whitespace()
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn expand_and_extract_exe_with<F>(cmd: &str, lookup: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('"') {
        let quoted = match rest.split_once('"') {
            Some((inside, _)) => inside,
            None => rest,
        };
        let expanded = expand_env_vars_with(quoted.trim(), lookup);
        let cleaned = expanded.trim();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned.to_string())
        }
    } else {
        let expanded = expand_env_vars_with(trimmed, lookup);
        extract_exe_from_unquoted(expanded.trim())
    }
}

/// Extracts quoted or unquoted executable/library path from a command line and
/// expands `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`,
/// `%LocalAppData%`, `%AppData%`, `%USERPROFILE%`, `%WINDIR%` (and other env vars).
pub(crate) fn expand_and_extract_exe(cmd: &str) -> Option<String> {
    expand_and_extract_exe_with(cmd, &lookup_system_env_var)
}

fn has_drive_letter_path(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

fn looks_like_absolute_fs_path(path: &str) -> bool {
    has_drive_letter_path(path) || path.starts_with(r"\\")
}

fn decode_utf16le_sz(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let mut s = String::from_utf16_lossy(&units);
    while s.ends_with('\0') {
        s.pop();
    }
    s
}

fn decode_utf16le_multi_sz(bytes: &[u8]) -> Vec<String> {
    let mut units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    while units.last() == Some(&0) {
        units.pop();
    }
    if units.is_empty() {
        return Vec::new();
    }
    units
        .split(|&u| u == 0)
        .map(String::from_utf16_lossy)
        .collect()
}

fn encode_utf16le_sz(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((s.len() + 1) * 2);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn encode_utf16le_multi_sz(s: &str) -> Vec<u8> {
    let lines: Vec<&str> = s
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.is_empty())
        .collect();
    let mut out = Vec::new();
    if lines.is_empty() {
        out.extend_from_slice(&0u16.to_le_bytes());
    } else {
        for line in lines {
            for u in line.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out.extend_from_slice(&0u16.to_le_bytes());
        }
        out.extend_from_slice(&0u16.to_le_bytes());
    }
    out
}

fn format_hex_bytes(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(",")
}

fn format_hex_preview(bytes: &[u8], max_bytes: usize) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let shown = bytes.len().min(max_bytes);
    let hex = bytes[..shown]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(" ");
    if bytes.len() > max_bytes {
        format!("{hex} ... ({} bytes)", bytes.len())
    } else {
        hex
    }
}

pub(crate) fn decode_reg_value_kind(kind: RegValueKind, bytes: &[u8]) -> (String, String) {
    match kind {
        RegValueKind::Sz => ("REG_SZ".to_string(), decode_utf16le_sz(bytes)),
        RegValueKind::ExpandSz => ("REG_EXPAND_SZ".to_string(), decode_utf16le_sz(bytes)),
        RegValueKind::Link => ("REG_LINK".to_string(), decode_utf16le_sz(bytes)),
        RegValueKind::MultiSz => (
            "REG_MULTI_SZ".to_string(),
            decode_utf16le_multi_sz(bytes).join("\n"),
        ),
        RegValueKind::Dword => {
            let val = if bytes.len() >= 4 {
                u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).to_string()
            } else {
                format_hex_preview(bytes, 64)
            };
            ("REG_DWORD".to_string(), val)
        }
        RegValueKind::DwordBigEndian => {
            let val = if bytes.len() >= 4 {
                u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).to_string()
            } else {
                format_hex_preview(bytes, 64)
            };
            ("REG_DWORD_BIG_ENDIAN".to_string(), val)
        }
        RegValueKind::Qword => {
            let val = if bytes.len() >= 8 {
                u64::from_le_bytes([
                    bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                ])
                .to_string()
            } else {
                format_hex_preview(bytes, 64)
            };
            ("REG_QWORD".to_string(), val)
        }
        RegValueKind::Binary => ("REG_BINARY".to_string(), format_hex_preview(bytes, 64)),
        RegValueKind::None => ("REG_NONE".to_string(), format_hex_preview(bytes, 64)),
        RegValueKind::Other(code) => (format!("REG_TYPE_{code}"), format_hex_preview(bytes, 64)),
    }
}

fn parse_u32_flexible(s: &str) -> SentinelResult<u32> {
    let token = s.split_whitespace().next().unwrap_or("");
    if let Some(hex) = token
        .strip_prefix("0x")
        .or_else(|| token.strip_prefix("0X"))
    {
        u32::from_str_radix(hex, 16)
            .map_err(|e| SentinelError::Registry(format!("invalid DWORD hex value '{s}': {e}")))
    } else {
        token
            .parse::<u32>()
            .map_err(|e| SentinelError::Registry(format!("invalid DWORD value '{s}': {e}")))
    }
}

fn parse_u64_flexible(s: &str) -> SentinelResult<u64> {
    let token = s.split_whitespace().next().unwrap_or("");
    if let Some(hex) = token
        .strip_prefix("0x")
        .or_else(|| token.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16)
            .map_err(|e| SentinelError::Registry(format!("invalid QWORD hex value '{s}': {e}")))
    } else {
        token
            .parse::<u64>()
            .map_err(|e| SentinelError::Registry(format!("invalid QWORD value '{s}': {e}")))
    }
}

fn parse_hex_bytes(s: &str) -> SentinelResult<Vec<u8>> {
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ',' && *c != ':' && *c != '-')
        .collect();
    if cleaned.len() % 2 != 0 {
        return Err(SentinelError::Registry(
            "REG_BINARY hex string must have an even number of hex digits".to_string(),
        ));
    }
    let mut out = Vec::with_capacity(cleaned.len() / 2);
    for i in (0..cleaned.len()).step_by(2) {
        let byte = u8::from_str_radix(&cleaned[i..i + 2], 16).map_err(|e| {
            SentinelError::Registry(format!("invalid hex byte '{}': {e}", &cleaned[i..i + 2]))
        })?;
        out.push(byte);
    }
    Ok(out)
}

pub(crate) fn encode_reg_value_data(
    value_type: &str,
    data: &str,
) -> SentinelResult<(RegValueKind, Vec<u8>)> {
    match value_type.trim().to_ascii_uppercase().as_str() {
        "REG_SZ" | "SZ" | "STRING" => Ok((RegValueKind::Sz, encode_utf16le_sz(data))),
        "REG_EXPAND_SZ" | "EXPAND_SZ" => Ok((RegValueKind::ExpandSz, encode_utf16le_sz(data))),
        "REG_DWORD" | "DWORD" => {
            let val = parse_u32_flexible(data)?;
            Ok((RegValueKind::Dword, val.to_le_bytes().to_vec()))
        }
        "REG_QWORD" | "QWORD" => {
            let val = parse_u64_flexible(data)?;
            Ok((RegValueKind::Qword, val.to_le_bytes().to_vec()))
        }
        "REG_MULTI_SZ" | "MULTI_SZ" => Ok((RegValueKind::MultiSz, encode_utf16le_multi_sz(data))),
        "REG_BINARY" | "BINARY" => Ok((RegValueKind::Binary, parse_hex_bytes(data)?)),
        _ => Err(SentinelError::Registry(format!(
            "unsupported registry value type '{value_type}'"
        ))),
    }
}

fn escape_reg_v5_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str(r"\\"),
            '"' => out.push_str(r#"\""#),
            other => out.push(other),
        }
    }
    out
}

/// Formats registry keys and values as a `Windows Registry Editor Version 5.00`
/// `.reg` document.
pub(crate) fn format_reg_v5_text(keys: &[RegExportKey]) -> String {
    let mut out = String::from("Windows Registry Editor Version 5.00\r\n");

    for key in keys {
        out.push_str(&format!("\r\n[{}]\r\n", key.long_path));
        for val in &key.values {
            let name_prefix = if val.name.is_empty() {
                "@=".to_string()
            } else {
                format!("\"{}\"=", escape_reg_v5_string(&val.name))
            };

            let encoded_val = match val.kind {
                RegValueKind::Sz => {
                    let s = decode_utf16le_sz(&val.bytes);
                    if s.contains('\n') || s.contains('\r') {
                        format!("hex(1):{}", format_hex_bytes(&val.bytes))
                    } else {
                        format!("\"{}\"", escape_reg_v5_string(&s))
                    }
                }
                RegValueKind::Dword => {
                    if val.bytes.len() == 4 {
                        let d = u32::from_le_bytes([
                            val.bytes[0],
                            val.bytes[1],
                            val.bytes[2],
                            val.bytes[3],
                        ]);
                        format!("dword:{d:08x}")
                    } else {
                        format!("hex(4):{}", format_hex_bytes(&val.bytes))
                    }
                }
                RegValueKind::Binary => format!("hex:{}", format_hex_bytes(&val.bytes)),
                RegValueKind::ExpandSz => format!("hex(2):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::MultiSz => format!("hex(7):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::Qword => format!("hex(b):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::None => format!("hex(0):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::DwordBigEndian => format!("hex(5):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::Link => format!("hex(6):{}", format_hex_bytes(&val.bytes)),
                RegValueKind::Other(code) => {
                    format!("hex({code:x}):{}", format_hex_bytes(&val.bytes))
                }
            };

            out.push_str(&name_prefix);
            out.push_str(&encoded_val);
            out.push_str("\r\n");
        }
    }

    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn write_utf16le_bom_file(path: &Path, content: &str) -> std::io::Result<()> {
    let mut bytes = Vec::with_capacity(2 + content.len() * 2);
    bytes.push(0xFF);
    bytes.push(0xFE);
    for code_unit in content.encode_utf16() {
        bytes.extend_from_slice(&code_unit.to_le_bytes());
    }
    std::fs::write(path, bytes)
}

fn default_backup_filename(canonical_path: &str) -> String {
    let mut safe: String = canonical_path
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.len() > 64 {
        safe.truncate(64);
    }
    let ts = Utc::now().format("%Y%m%d_%H%M%S_%3f");
    let seq = BACKUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{safe}_{ts}_{seq}.reg")
}

fn resolve_backup_file_path(
    canonical_path: &str,
    dest_path: Option<&Path>,
) -> SentinelResult<PathBuf> {
    match dest_path {
        Some(p) => {
            if p.is_dir() || p.extension().is_none() {
                std::fs::create_dir_all(p)?;
                Ok(p.join(default_backup_filename(canonical_path)))
            } else {
                if let Some(parent) = p.parent() {
                    if !parent.as_os_str().is_empty() {
                        std::fs::create_dir_all(parent)?;
                    }
                }
                Ok(p.to_path_buf())
            }
        }
        None => {
            let dir = crate::logging::registry_backups_dir();
            std::fs::create_dir_all(&dir)?;
            Ok(dir.join(default_backup_filename(canonical_path)))
        }
    }
}

// ---------------------------------------------------------------------
// Platform Windows / non-Windows registry backend
// ---------------------------------------------------------------------

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::os::windows::process::CommandExt;
    use winreg::enums::*;
    use winreg::{RegKey, RegValue, HKEY};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const MAX_CLSID_SCAN: usize = 6000;
    const MAX_SEARCH_DEPTH: usize = 4;
    const MAX_SEARCH_VISITED: usize = 4000;
    const MAX_EXPORT_DEPTH: usize = 64;

    fn hive_to_hkey(canonical_hive: &str) -> Result<HKEY, String> {
        match canonical_hive {
            "HKCU" => Ok(HKEY_CURRENT_USER),
            "HKLM" => Ok(HKEY_LOCAL_MACHINE),
            "HKCR" => Ok(HKEY_CLASSES_ROOT),
            "HKU" => Ok(HKEY_USERS),
            "HKCC" => Ok(HKEY_CURRENT_CONFIG),
            _ => Err(format!("unsupported hive '{canonical_hive}'")),
        }
    }

    fn reg_type_to_kind(t: &RegType) -> RegValueKind {
        match t {
            REG_NONE => RegValueKind::None,
            REG_SZ => RegValueKind::Sz,
            REG_EXPAND_SZ => RegValueKind::ExpandSz,
            REG_BINARY => RegValueKind::Binary,
            REG_DWORD => RegValueKind::Dword,
            REG_DWORD_BIG_ENDIAN => RegValueKind::DwordBigEndian,
            REG_LINK => RegValueKind::Link,
            REG_MULTI_SZ => RegValueKind::MultiSz,
            REG_QWORD => RegValueKind::Qword,
            REG_RESOURCE_LIST => RegValueKind::Other(8),
            REG_FULL_RESOURCE_DESCRIPTOR => RegValueKind::Other(9),
            REG_RESOURCE_REQUIREMENTS_LIST => RegValueKind::Other(10),
        }
    }

    fn kind_to_reg_type(k: RegValueKind) -> Result<RegType, SentinelError> {
        match k {
            RegValueKind::None => Ok(REG_NONE),
            RegValueKind::Sz => Ok(REG_SZ),
            RegValueKind::ExpandSz => Ok(REG_EXPAND_SZ),
            RegValueKind::Binary => Ok(REG_BINARY),
            RegValueKind::Dword => Ok(REG_DWORD),
            RegValueKind::DwordBigEndian => Ok(REG_DWORD_BIG_ENDIAN),
            RegValueKind::Link => Ok(REG_LINK),
            RegValueKind::MultiSz => Ok(REG_MULTI_SZ),
            RegValueKind::Qword => Ok(REG_QWORD),
            RegValueKind::Other(code) => Err(SentinelError::Registry(format!(
                "cannot write custom registry value type {code}"
            ))),
        }
    }

    fn open_key_read(canonical_hive: &str, subkey: &str) -> std::io::Result<RegKey> {
        let hkey = hive_to_hkey(canonical_hive)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let root = RegKey::predef(hkey);
        if subkey.is_empty() {
            Ok(root)
        } else {
            root.open_subkey_with_flags(subkey, KEY_READ)
        }
    }

    fn decode_reg_value_entry(name: String, val: &RegValue) -> RegistryValueEntry {
        let kind = reg_type_to_kind(&val.vtype);
        let (value_type, data) = decode_reg_value_kind(kind, &val.bytes);
        RegistryValueEntry {
            name,
            value_type,
            data,
            raw_size: val.bytes.len(),
        }
    }

    pub fn delete_registry_key(canonical_hive: &str, subkey: &str) -> std::io::Result<()> {
        let hkey = hive_to_hkey(canonical_hive)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let root = RegKey::predef(hkey);
        if subkey.is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "cannot delete bare registry hive root",
            ));
        }

        match subkey.rsplit_once('\\') {
            Some((parent_subkey, key_name)) => {
                let parent = root.open_subkey_with_flags(parent_subkey, KEY_ALL_ACCESS)?;
                parent.delete_subkey_all(key_name)
            }
            None => root.delete_subkey_all(subkey),
        }
    }

    pub fn delete_registry_value(
        canonical_hive: &str,
        subkey: &str,
        value_name: &str,
    ) -> std::io::Result<()> {
        let hkey = hive_to_hkey(canonical_hive)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let root = RegKey::predef(hkey);
        let key = root.open_subkey_with_flags(subkey, KEY_SET_VALUE)?;
        key.delete_value(value_name)
    }

    pub fn set_registry_value(
        canonical_hive: &str,
        subkey: &str,
        name: &str,
        kind: RegValueKind,
        bytes: Vec<u8>,
    ) -> SentinelResult<()> {
        let hkey = hive_to_hkey(canonical_hive).map_err(SentinelError::Registry)?;
        let root = RegKey::predef(hkey);
        let key = root
            .open_subkey_with_flags(subkey, KEY_SET_VALUE)
            .map_err(|e| {
                SentinelError::Registry(format!(
                    "failed to open '{canonical_hive}\\{subkey}' for writing: {e}"
                ))
            })?;
        let vtype = kind_to_reg_type(kind)?;
        let reg_val = RegValue { bytes, vtype };
        key.set_raw_value(name, &reg_val)
            .map_err(|e| SentinelError::Registry(format!("failed to write value '{name}': {e}")))
    }

    pub fn create_registry_key(
        canonical_hive: &str,
        parent_subkey: &str,
        subkey_name: &str,
    ) -> SentinelResult<()> {
        let hkey = hive_to_hkey(canonical_hive).map_err(SentinelError::Registry)?;
        let root = RegKey::predef(hkey);
        let parent = if parent_subkey.is_empty() {
            root
        } else {
            root.open_subkey_with_flags(parent_subkey, KEY_CREATE_SUB_KEY)
                .map_err(|e| {
                    SentinelError::Registry(format!(
                        "failed to open parent key '{canonical_hive}\\{parent_subkey}': {e}"
                    ))
                })?
        };
        parent.create_subkey(subkey_name).map_err(|e| {
            SentinelError::Registry(format!("failed to create subkey '{subkey_name}': {e}"))
        })?;
        Ok(())
    }

    pub fn open_regedit_at(canonical_hive: &str, subkey: &str) -> std::io::Result<()> {
        let regedit_target = format!("Computer\\{}", long_path_from_parts(canonical_hive, subkey));
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok((applet_key, _)) =
            hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Applets\Regedit")
        {
            let _ = applet_key.set_value("LastKey", &regedit_target);
        }
        std::process::Command::new("regedit.exe").spawn()?;
        Ok(())
    }

    fn collect_export_tree(
        key: &RegKey,
        long_path: String,
        depth: usize,
        out: &mut Vec<RegExportKey>,
    ) {
        if depth > MAX_EXPORT_DEPTH {
            return;
        }

        let mut values: Vec<RegExportValue> = key
            .enum_values()
            .filter_map(Result::ok)
            .map(|(name, reg_val)| RegExportValue {
                name,
                kind: reg_type_to_kind(&reg_val.vtype),
                bytes: reg_val.bytes,
            })
            .collect();
        values.sort_by_key(|a| a.name.to_lowercase());

        out.push(RegExportKey {
            long_path: long_path.clone(),
            values,
        });

        let mut subkey_names: Vec<String> = key.enum_keys().filter_map(Result::ok).collect();
        subkey_names.sort_by_key(|n| n.to_lowercase());

        for name in subkey_names {
            if let Ok(child) = key.open_subkey_with_flags(&name, KEY_READ) {
                collect_export_tree(&child, format!("{long_path}\\{name}"), depth + 1, out);
            }
        }
    }

    pub fn export_key_to_reg_file(
        canonical_hive: &str,
        subkey: &str,
        file_path: &Path,
    ) -> SentinelResult<()> {
        let canonical = canonical_from_parts(canonical_hive, subkey);
        let file_str = file_path.to_string_lossy().to_string();

        let reg_exe_ok = std::process::Command::new("reg.exe")
            .args(["export", &canonical, &file_str, "/y"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success() && file_path.exists())
            .unwrap_or(false);

        if reg_exe_ok {
            return Ok(());
        }

        tracing::warn!(
            path = %canonical,
            dest = %file_str,
            "reg.exe export did not succeed; using pure-Rust .reg v5.00 exporter fallback"
        );

        let key = open_key_read(canonical_hive, subkey).map_err(|e| {
            SentinelError::Registry(format!("could not open '{canonical}' for backup: {e}"))
        })?;
        let mut tree = Vec::new();
        collect_export_tree(
            &key,
            long_path_from_parts(canonical_hive, subkey),
            0,
            &mut tree,
        );
        let text = format_reg_v5_text(&tree);
        write_utf16le_bom_file(file_path, &text)?;
        Ok(())
    }

    pub fn browse_registry_key(
        canonical_hive: &str,
        subkey: &str,
    ) -> SentinelResult<RegistryBrowseResult> {
        let canonical = canonical_from_parts(canonical_hive, subkey);
        let key = open_key_read(canonical_hive, subkey).map_err(|e| {
            SentinelError::Registry(format!("could not open registry key '{canonical}': {e}"))
        })?;

        let mut subkeys: Vec<String> = key.enum_keys().filter_map(Result::ok).collect();
        subkeys.sort_by_key(|a| a.to_lowercase());

        let mut values: Vec<RegistryValueEntry> = key
            .enum_values()
            .filter_map(Result::ok)
            .map(|(name, reg_val)| decode_reg_value_entry(name, &reg_val))
            .collect();
        values.sort_by_key(|a| a.name.to_lowercase());

        Ok(RegistryBrowseResult {
            path: canonical.clone(),
            hive: canonical_hive.to_string(),
            subkeys,
            values,
            is_protected: is_protected_reg_path(&canonical),
        })
    }

    pub fn search_registry(
        canonical_hive: &str,
        subkey: &str,
        query: &str,
        max_hits: usize,
    ) -> SentinelResult<Vec<RegistrySearchHit>> {
        let q = query.trim().to_lowercase();
        if q.is_empty() || max_hits == 0 {
            return Ok(Vec::new());
        }

        let canonical_root = canonical_from_parts(canonical_hive, subkey);
        // Verify root key is readable up front so invalid roots surface an error.
        let _ = open_key_read(canonical_hive, subkey).map_err(|e| {
            SentinelError::Registry(format!(
                "could not open search root '{canonical_root}': {e}"
            ))
        })?;

        let mut queue: VecDeque<(String, String, usize)> = VecDeque::new();
        queue.push_back((canonical_root, subkey.to_string(), 0));

        let mut visited: usize = 0;
        let mut hits: Vec<RegistrySearchHit> = Vec::new();

        while let Some((current_path, current_subkey, depth)) = queue.pop_front() {
            if visited >= MAX_SEARCH_VISITED || hits.len() >= max_hits {
                break;
            }

            let Ok(key) = open_key_read(canonical_hive, &current_subkey) else {
                continue;
            };
            visited += 1;

            let leaf = current_path.rsplit('\\').next().unwrap_or(&current_path);
            if leaf.to_lowercase().contains(&q) {
                hits.push(RegistrySearchHit {
                    registry_path: current_path.clone(),
                    value_name: None,
                    value_data: None,
                    match_kind: "key".to_string(),
                });
                if hits.len() >= max_hits {
                    break;
                }
            }

            for (val_name, reg_val) in key.enum_values().filter_map(Result::ok) {
                let decoded = decode_reg_value_entry(val_name.clone(), &reg_val);
                let name_matches = !val_name.is_empty() && val_name.to_lowercase().contains(&q);
                let data_matches = decoded.data.to_lowercase().contains(&q);

                if name_matches {
                    hits.push(RegistrySearchHit {
                        registry_path: current_path.clone(),
                        value_name: Some(val_name),
                        value_data: Some(decoded.data),
                        match_kind: "value_name".to_string(),
                    });
                    if hits.len() >= max_hits {
                        break;
                    }
                } else if data_matches {
                    hits.push(RegistrySearchHit {
                        registry_path: current_path.clone(),
                        value_name: Some(if val_name.is_empty() {
                            "(Default)".to_string()
                        } else {
                            val_name
                        }),
                        value_data: Some(decoded.data),
                        match_kind: "value_data".to_string(),
                    });
                    if hits.len() >= max_hits {
                        break;
                    }
                }
            }

            if hits.len() >= max_hits {
                break;
            }

            if depth < MAX_SEARCH_DEPTH {
                for child in key.enum_keys().filter_map(Result::ok) {
                    let child_subkey = if current_subkey.is_empty() {
                        child.clone()
                    } else {
                        format!("{current_subkey}\\{child}")
                    };
                    let child_full = format!("{current_path}\\{child}");
                    queue.push_back((child_full, child_subkey, depth + 1));
                }
            }
        }

        Ok(hits)
    }

    fn read_string_opt(key: &RegKey, name: &str) -> Option<String> {
        key.get_value::<String, _>(name)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn is_mscoree(path: &str) -> bool {
        let lower = path.trim().to_ascii_lowercase();
        lower == "mscoree.dll"
            || lower.ends_with(r"\mscoree.dll")
            || lower.ends_with("/mscoree.dll")
    }

    fn scan_broken_uninstall(out: &mut Vec<NewRegistryIssue>) {
        const LOCATIONS: &[(HKEY, &str, &str)] = &[
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                "HKLM",
            ),
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
                "HKLM",
            ),
            (
                HKEY_CURRENT_USER,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                "HKCU",
            ),
        ];

        for &(hive, base_path, hive_label) in LOCATIONS {
            let root = RegKey::predef(hive);
            let Ok(base) = root.open_subkey_with_flags(base_path, KEY_READ) else {
                continue;
            };

            for subkey_name in base.enum_keys().filter_map(Result::ok) {
                let Ok(subkey) = base.open_subkey_with_flags(&subkey_name, KEY_READ) else {
                    continue;
                };

                if subkey.get_value::<u32, _>("SystemComponent").unwrap_or(0) == 1 {
                    continue;
                }
                if read_string_opt(&subkey, "ParentKeyName").is_some() {
                    continue;
                }

                let display_name =
                    read_string_opt(&subkey, "DisplayName").unwrap_or_else(|| subkey_name.clone());
                let uninstall_str = read_string_opt(&subkey, "UninstallString");
                let install_loc = read_string_opt(&subkey, "InstallLocation")
                    .map(|s| expand_env_vars(s.trim_matches('"').trim()));

                let missing_install_loc = install_loc
                    .as_deref()
                    .filter(|p| looks_like_absolute_fs_path(p))
                    .filter(|p| !Path::new(p).exists())
                    .map(ToOwned::to_owned);

                let missing_uninst_exe = uninstall_str.as_deref().and_then(|cmd| {
                    if cmd.to_ascii_lowercase().contains("msiexec") {
                        return None;
                    }
                    let exe = expand_and_extract_exe(cmd)?;
                    if looks_like_absolute_fs_path(&exe) && !Path::new(&exe).exists() {
                        Some(exe)
                    } else {
                        None
                    }
                });

                let explanation = match (missing_uninst_exe, missing_install_loc) {
                    (Some(exe), Some(loc)) => format!(
                        "Uninstall entry '{display_name}' references missing uninstaller '{exe}' and missing install folder '{loc}'"
                    ),
                    (Some(exe), None) => format!(
                        "Uninstall entry '{display_name}' references missing uninstaller '{exe}'"
                    ),
                    (None, Some(loc)) => format!(
                        "Uninstall entry '{display_name}' references missing install folder '{loc}'"
                    ),
                    (None, None) => continue,
                };

                out.push(NewRegistryIssue {
                    issue_type: "broken_uninstall",
                    registry_path: format!("{hive_label}\\{base_path}\\{subkey_name}"),
                    explanation,
                    severity: "warning",
                });
            }
        }
    }

    fn scan_broken_startup(out: &mut Vec<NewRegistryIssue>) {
        const RUN_LOCATIONS: &[(HKEY, &str, &str)] = &[
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
                "HKLM",
            ),
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce",
                "HKLM",
            ),
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run",
                "HKLM",
            ),
            (
                HKEY_LOCAL_MACHINE,
                r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\RunOnce",
                "HKLM",
            ),
            (
                HKEY_CURRENT_USER,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
                "HKCU",
            ),
            (
                HKEY_CURRENT_USER,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce",
                "HKCU",
            ),
        ];

        for &(hive, base_path, hive_label) in RUN_LOCATIONS {
            let root = RegKey::predef(hive);
            let Ok(key) = root.open_subkey_with_flags(base_path, KEY_READ) else {
                continue;
            };

            for (name, reg_val) in key.enum_values().filter_map(Result::ok) {
                if name.is_empty() {
                    continue;
                }
                let kind = reg_type_to_kind(&reg_val.vtype);
                if !matches!(kind, RegValueKind::Sz | RegValueKind::ExpandSz) {
                    continue;
                }
                let cmd = decode_utf16le_sz(&reg_val.bytes);
                let Some(exe_path) = expand_and_extract_exe(&cmd) else {
                    continue;
                };
                if looks_like_absolute_fs_path(&exe_path) && !Path::new(&exe_path).exists() {
                    out.push(NewRegistryIssue {
                        issue_type: "broken_startup",
                        registry_path: format!("{hive_label}\\{base_path} [Value: {name}]"),
                        explanation: format!(
                            "Startup entry '{name}' points to missing executable '{exe_path}'"
                        ),
                        severity: "warning",
                    });
                }
            }
        }
    }

    fn scan_dead_com(out: &mut Vec<NewRegistryIssue>) {
        let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
        let Ok(clsid_root) = hkcr.open_subkey_with_flags("CLSID", KEY_READ) else {
            return;
        };

        for clsid_name in clsid_root
            .enum_keys()
            .filter_map(Result::ok)
            .take(MAX_CLSID_SCAN)
        {
            let Ok(clsid_key) = clsid_root.open_subkey_with_flags(&clsid_name, KEY_READ) else {
                continue;
            };

            let mut missing_servers: Vec<(&'static str, String)> = Vec::new();
            let mut has_live_server = false;

            for server_sub in ["InprocServer32", "LocalServer32"] {
                let Ok(srv_key) = clsid_key.open_subkey_with_flags(server_sub, KEY_READ) else {
                    continue;
                };
                let Some(raw_default) = read_string_opt(&srv_key, "") else {
                    continue;
                };
                let Some(target_path) = expand_and_extract_exe(&raw_default) else {
                    continue;
                };
                if is_mscoree(&target_path) || !has_drive_letter_path(&target_path) {
                    has_live_server = true;
                    continue;
                }
                if Path::new(&target_path).exists() {
                    has_live_server = true;
                } else {
                    missing_servers.push((server_sub, target_path));
                }
            }

            if missing_servers.is_empty() {
                continue;
            }

            if !has_live_server {
                let (srv_name, missing_path) = &missing_servers[0];
                out.push(NewRegistryIssue {
                    issue_type: "dead_com",
                    registry_path: format!("HKCR\\CLSID\\{clsid_name}"),
                    explanation: format!(
                        "COM class '{clsid_name}' ({srv_name}) points to missing server binary '{missing_path}'"
                    ),
                    severity: "safe",
                });
            } else {
                for (srv_name, missing_path) in missing_servers {
                    out.push(NewRegistryIssue {
                        issue_type: "dead_com",
                        registry_path: format!("HKCR\\CLSID\\{clsid_name}\\{srv_name}"),
                        explanation: format!(
                            "COM subkey '{clsid_name}\\{srv_name}' points to missing server binary '{missing_path}'"
                        ),
                        severity: "safe",
                    });
                }
            }
        }
    }

    fn scan_invalid_shell_ext(out: &mut Vec<NewRegistryIssue>) {
        const APPROVED_PATH: &str =
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Shell Extensions\Approved";

        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let Ok(approved) = hklm.open_subkey_with_flags(APPROVED_PATH, KEY_READ) else {
            return;
        };
        let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
        let clsid_root = hkcr.open_subkey_with_flags("CLSID", KEY_READ).ok();

        for (clsid_name, _) in approved.enum_values().filter_map(Result::ok) {
            let trimmed = clsid_name.trim();
            if trimmed.is_empty() || !trimmed.starts_with('{') {
                continue;
            }

            let Some(ref clsids) = clsid_root else {
                continue;
            };

            match clsids.open_subkey_with_flags(trimmed, KEY_READ) {
                Err(_) => {
                    out.push(NewRegistryIssue {
                        issue_type: "invalid_shell_ext",
                        registry_path: format!("HKLM\\{APPROVED_PATH} [Value: {clsid_name}]"),
                        explanation: format!(
                            "Approved shell extension '{clsid_name}' references a CLSID absent from HKCR\\CLSID"
                        ),
                        severity: "warning",
                    });
                }
                Ok(clsid_key) => {
                    if let Ok(inproc) = clsid_key.open_subkey_with_flags("InprocServer32", KEY_READ)
                    {
                        if let Some(raw_default) = read_string_opt(&inproc, "") {
                            if let Some(dll_path) = expand_and_extract_exe(&raw_default) {
                                if !is_mscoree(&dll_path)
                                    && has_drive_letter_path(&dll_path)
                                    && !Path::new(&dll_path).exists()
                                {
                                    out.push(NewRegistryIssue {
                                        issue_type: "invalid_shell_ext",
                                        registry_path: format!(
                                            "HKLM\\{APPROVED_PATH} [Value: {clsid_name}]"
                                        ),
                                        explanation: format!(
                                            "Approved shell extension '{clsid_name}' points to missing DLL '{dll_path}'"
                                        ),
                                        severity: "warning",
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    fn scan_invalid_dlls(out: &mut Vec<NewRegistryIssue>) {
        const SHARED_DLLS_PATH: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\SharedDLLs";

        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let Ok(shared) = hklm.open_subkey_with_flags(SHARED_DLLS_PATH, KEY_READ) else {
            return;
        };

        for (value_name, _) in shared.enum_values().filter_map(Result::ok) {
            let trimmed = value_name.trim();
            if trimmed.is_empty() {
                continue;
            }
            let expanded = expand_env_vars(trimmed);
            if has_drive_letter_path(&expanded) && !Path::new(&expanded).exists() {
                out.push(NewRegistryIssue {
                    issue_type: "invalid_dll",
                    registry_path: format!("HKLM\\{SHARED_DLLS_PATH} [Value: {value_name}]"),
                    explanation: format!("SharedDLLs reference counts missing file '{expanded}'"),
                    severity: "safe",
                });
            }
        }
    }

    fn scan_unused_hkcu_software_keys(out: &mut Vec<NewRegistryIssue>) {
        const EXCLUDED: &[&str] = &[
            "microsoft",
            "classes",
            "policies",
            "sentinel",
            "wow6432node",
        ];

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(software) = hkcu.open_subkey_with_flags("Software", KEY_READ) else {
            return;
        };

        for subkey_name in software.enum_keys().filter_map(Result::ok) {
            if EXCLUDED.contains(&subkey_name.to_ascii_lowercase().as_str()) {
                continue;
            }
            let Ok(child) = software.open_subkey_with_flags(&subkey_name, KEY_READ) else {
                continue;
            };
            let has_subkeys = child.enum_keys().next().is_some();
            let has_values = child.enum_values().next().is_some();
            if !has_subkeys && !has_values {
                let full_path = format!("HKCU\\Software\\{subkey_name}");
                if !is_protected_reg_path(&full_path) {
                    out.push(NewRegistryIssue {
                        issue_type: "unused_key",
                        registry_path: full_path.clone(),
                        explanation: format!(
                            "Empty vendor subkey '{full_path}' contains no values or subkeys"
                        ),
                        severity: "safe",
                    });
                }
            }
        }
    }

    pub fn scan_all_issues() -> Vec<NewRegistryIssue> {
        let mut issues = Vec::new();
        scan_broken_uninstall(&mut issues);
        scan_broken_startup(&mut issues);
        scan_dead_com(&mut issues);
        scan_invalid_shell_ext(&mut issues);
        scan_invalid_dlls(&mut issues);
        scan_unused_hkcu_software_keys(&mut issues);
        issues
    }
}

#[cfg(not(windows))]
mod windows_impl {
    use super::*;

    pub fn delete_registry_key(_canonical_hive: &str, _subkey: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "registry access is only available on Windows",
        ))
    }

    pub fn delete_registry_value(
        _canonical_hive: &str,
        _subkey: &str,
        _value_name: &str,
    ) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "registry access is only available on Windows",
        ))
    }

    pub fn set_registry_value(
        _canonical_hive: &str,
        _subkey: &str,
        _name: &str,
        _kind: RegValueKind,
        _bytes: Vec<u8>,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented(
            "registry access is only available on Windows".to_string(),
        ))
    }

    pub fn create_registry_key(
        _canonical_hive: &str,
        _parent_subkey: &str,
        _subkey_name: &str,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented(
            "registry access is only available on Windows".to_string(),
        ))
    }

    pub fn open_regedit_at(_canonical_hive: &str, _subkey: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "regedit is only available on Windows",
        ))
    }

    pub fn export_key_to_reg_file(
        _canonical_hive: &str,
        _subkey: &str,
        _file_path: &Path,
    ) -> SentinelResult<()> {
        Err(SentinelError::NotImplemented(
            "registry export is only available on Windows".to_string(),
        ))
    }

    pub fn browse_registry_key(
        _canonical_hive: &str,
        _subkey: &str,
    ) -> SentinelResult<RegistryBrowseResult> {
        Err(SentinelError::NotImplemented(
            "registry browsing is only available on Windows".to_string(),
        ))
    }

    pub fn search_registry(
        _canonical_hive: &str,
        _subkey: &str,
        _query: &str,
        _max_hits: usize,
    ) -> SentinelResult<Vec<RegistrySearchHit>> {
        Ok(Vec::new())
    }

    pub fn scan_all_issues() -> Vec<NewRegistryIssue> {
        tracing::warn!("registry issue scanning is only supported on Windows");
        Vec::new()
    }
}

// ---------------------------------------------------------------------
// Required pub(crate) raw & connection-backed operations
// ---------------------------------------------------------------------

/// Deletes a registry subkey recursively after enforcing
/// `!crate::safety::is_protected_registry_path(path)`.
pub(crate) fn delete_registry_key_raw(path: &str) -> std::io::Result<()> {
    let (hive, subkey) = parse_hive_and_subkey(path)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let canonical = canonical_from_parts(hive, &subkey);
    if is_protected_reg_path(&canonical) || safety::is_protected_registry_path(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("refused to delete protected registry key: {canonical}"),
        ));
    }
    windows_impl::delete_registry_key(hive, &subkey)
}

fn delete_registry_value_raw(key_path: &str, value_name: &str) -> std::io::Result<()> {
    let (hive, subkey) = parse_hive_and_subkey(key_path)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    if is_protected_value_target(key_path, value_name) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("refused to delete protected registry value: {key_path} [Value: {value_name}]"),
        ));
    }
    windows_impl::delete_registry_value(hive, &subkey, value_name)
}

/// Launches Windows Registry Editor (`regedit.exe`) pre-navigated to `path`.
pub(crate) fn open_regedit_at_raw(path: &str) -> std::io::Result<()> {
    let (hive, subkey) = parse_hive_and_subkey(path)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    windows_impl::open_regedit_at(hive, &subkey)
}

/// Exports `path` to a `.reg` v5.00 backup file under `dest_path` or
/// `crate::logging::registry_backups_dir()`, records the entry in
/// `registry_backups`, and appends an `'export'` row to `action_log`.
pub(crate) fn backup_key_with_conn(
    conn: &rusqlite::Connection,
    path: &str,
    dest_path: Option<&Path>,
    reason: &str,
) -> SentinelResult<RegistryBackupEntry> {
    let (hive, subkey) = parse_hive_and_subkey(path).map_err(SentinelError::Registry)?;
    let canonical = canonical_from_parts(hive, &subkey);
    let file_path = resolve_backup_file_path(&canonical, dest_path)?;
    let file_str = file_path.to_string_lossy().to_string();

    if let Err(err) = windows_impl::export_key_to_reg_file(hive, &subkey, &file_path) {
        let msg = err.to_string();
        safety::log_action(conn, "export", &canonical, false, Some(&msg));
        return Err(err);
    }

    conn.execute(
        "INSERT INTO registry_backups (registry_path, backup_file, reason) VALUES (?1, ?2, ?3)",
        rusqlite::params![canonical, file_str, reason],
    )?;
    let row_id = conn.last_insert_rowid();

    let entry = conn.query_row(
        "SELECT id, registry_path, backup_file, reason, created_at
         FROM registry_backups WHERE id = ?1",
        rusqlite::params![row_id],
        |row| {
            Ok(RegistryBackupEntry {
                id: row.get(0)?,
                registry_path: row.get(1)?,
                backup_file: row.get(2)?,
                reason: row.get(3)?,
                created_at: row.get(4)?,
            })
        },
    )?;

    safety::log_action(
        conn,
        "export",
        &entry.registry_path,
        true,
        Some(&format!("reason={reason}; file={}", entry.backup_file)),
    );

    tracing::info!(
        path = %entry.registry_path,
        file = %entry.backup_file,
        reason,
        "registry backup exported"
    );

    Ok(entry)
}

// ---------------------------------------------------------------------
// Internal DB / logic helpers (reused by Tauri commands & unit tests)
// ---------------------------------------------------------------------

pub(crate) fn get_registry_issues_with_conn(
    conn: &rusqlite::Connection,
) -> SentinelResult<Vec<RegistryIssue>> {
    let mut stmt = conn.prepare(
        "SELECT id, issue_type, registry_path, explanation, severity, discovered_at
         FROM registry_issues
         WHERE resolved_at IS NULL
         ORDER BY CASE severity
                    WHEN 'critical' THEN 0
                    WHEN 'warning' THEN 1
                    ELSE 2
                  END,
                  issue_type ASC,
                  registry_path ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(RegistryIssue {
            id: row.get(0)?,
            issue_type: row.get(1)?,
            registry_path: row.get(2)?,
            explanation: row.get(3)?,
            severity: row.get(4)?,
            discovered_at: row.get(5)?,
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub(crate) fn scan_registry_issues_with_conn(
    conn: &mut rusqlite::Connection,
) -> SentinelResult<Vec<RegistryIssue>> {
    tracing::info!("starting registry issues scan");

    conn.execute(
        "INSERT INTO scan_history (scan_type, status) VALUES ('registry', 'running')",
        [],
    )?;
    let scan_id = conn.last_insert_rowid();

    let raw_issues = windows_impl::scan_all_issues();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut unique_issues = Vec::with_capacity(raw_issues.len());
    for issue in raw_issues {
        let key = (
            issue.issue_type.to_string(),
            issue.registry_path.to_ascii_lowercase(),
        );
        if seen.insert(key) {
            unique_issues.push(issue);
        }
    }

    let found_count = unique_issues.len() as i64;
    let tx_res: SentinelResult<()> = (|| {
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM registry_issues WHERE resolved_at IS NULL", [])?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO registry_issues (issue_type, registry_path, explanation, severity)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for issue in &unique_issues {
                stmt.execute(rusqlite::params![
                    issue.issue_type,
                    issue.registry_path,
                    issue.explanation,
                    issue.severity,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    })();

    if let Err(e) = tx_res {
        let _ = conn.execute(
            "UPDATE scan_history SET status = 'failed', completed_at = datetime('now') WHERE id = ?1",
            rusqlite::params![scan_id],
        );
        safety::log_action(conn, "scan", "registry_issues", false, Some(&e.to_string()));
        return Err(e);
    }

    conn.execute(
        "UPDATE scan_history
         SET status = 'completed', completed_at = datetime('now'), items_found = ?1
         WHERE id = ?2",
        rusqlite::params![found_count, scan_id],
    )?;
    safety::log_action(
        conn,
        "scan",
        "registry_issues",
        true,
        Some(&format!("{found_count} issues found")),
    );

    tracing::info!(found = found_count, "registry issues scan complete");
    get_registry_issues_with_conn(conn)
}

pub(crate) fn fix_registry_issues_with_conn(
    conn: &rusqlite::Connection,
    ids: &[i64],
    dry_run: Option<bool>,
) -> SentinelResult<RegistryCleanReport> {
    let is_dry_run =
        dry_run.unwrap_or_else(|| safety::get_setting_bool(conn, "dry_run_mode", false));
    let mut fixed = 0i64;
    let mut failed = Vec::new();
    let mut backup_files = Vec::new();
    let mut backed_up_keys: HashSet<String> = HashSet::new();
    let mut processed_ids: HashSet<i64> = HashSet::new();

    for &id in ids {
        if !processed_ids.insert(id) {
            continue;
        }

        let row: Result<(String, String), _> = conn.query_row(
            "SELECT issue_type, registry_path
             FROM registry_issues
             WHERE id = ?1 AND resolved_at IS NULL",
            rusqlite::params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        );

        let (issue_type, registry_path) = match row {
            Ok(v) => v,
            Err(_) => {
                failed.push(format!(
                    "registry issue id {id} not found or already resolved"
                ));
                continue;
            }
        };

        let (key_path, value_name) = parse_issue_target(&registry_path);
        let (hive, subkey) = match parse_hive_and_subkey(&key_path) {
            Ok(v) => v,
            Err(e) => {
                safety::log_action(conn, "delete_registry", &registry_path, false, Some(&e));
                failed.push(format!("{registry_path}: {e}"));
                continue;
            }
        };
        let canonical_key = canonical_from_parts(hive, &subkey);

        let is_protected = match value_name.as_deref() {
            Some(val_name) => is_protected_value_target(&canonical_key, val_name),
            None => is_protected_reg_path(&canonical_key),
        };
        if is_protected {
            let reason = "refused to modify protected registry path";
            safety::log_action(conn, "delete_registry", &registry_path, false, Some(reason));
            failed.push(format!("{registry_path}: {reason}"));
            continue;
        }

        if is_dry_run {
            safety::log_action(
                conn,
                "delete_registry",
                &registry_path,
                true,
                Some(&format!("dry_run ({issue_type})")),
            );
            fixed += 1;
            continue;
        }

        if !backed_up_keys.contains(&canonical_key) {
            match backup_key_with_conn(conn, &canonical_key, None, "pre_fix_registry_issue") {
                Ok(entry) => {
                    backed_up_keys.insert(canonical_key.clone());
                    backup_files.push(entry.backup_file);
                }
                Err(e) => {
                    let msg = format!("backup failed before fix: {e}");
                    safety::log_action(conn, "delete_registry", &registry_path, false, Some(&msg));
                    failed.push(format!("{registry_path}: {msg}"));
                    continue;
                }
            }
        }

        let delete_res = match value_name {
            Some(ref val_name) => delete_registry_value_raw(&canonical_key, val_name),
            None => delete_registry_key_raw(&canonical_key),
        };

        match delete_res {
            Ok(()) => {
                conn.execute(
                    "UPDATE registry_issues SET resolved_at = datetime('now') WHERE id = ?1",
                    rusqlite::params![id],
                )?;
                safety::log_action(
                    conn,
                    "delete_registry",
                    &registry_path,
                    true,
                    Some(&issue_type),
                );
                fixed += 1;
            }
            Err(e) => {
                let err_msg = e.to_string();
                safety::log_action(
                    conn,
                    "delete_registry",
                    &registry_path,
                    false,
                    Some(&err_msg),
                );
                failed.push(format!("{registry_path}: {err_msg}"));
            }
        }
    }

    tracing::info!(
        fixed,
        failed = failed.len(),
        dry_run = is_dry_run,
        "registry fix batch complete"
    );

    Ok(RegistryCleanReport {
        fixed,
        failed,
        backup_files,
        dry_run: is_dry_run,
    })
}

pub(crate) fn browse_registry_key_raw(path: &str) -> SentinelResult<RegistryBrowseResult> {
    let (hive, subkey) = parse_hive_and_subkey(path).map_err(SentinelError::Registry)?;
    windows_impl::browse_registry_key(hive, &subkey)
}

pub(crate) fn search_registry_raw(
    root_path: &str,
    query: &str,
    max_results: Option<usize>,
) -> SentinelResult<Vec<RegistrySearchHit>> {
    let (hive, subkey) = parse_hive_and_subkey(root_path).map_err(SentinelError::Registry)?;
    let cap = max_results.unwrap_or(100).min(2000);
    windows_impl::search_registry(hive, &subkey, query, cap)
}

pub(crate) fn set_registry_value_with_conn(
    conn: &rusqlite::Connection,
    path: &str,
    name: &str,
    value_type: &str,
    data: &str,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let (hive, subkey) = parse_hive_and_subkey(path).map_err(SentinelError::Registry)?;
    let canonical = canonical_from_parts(hive, &subkey);
    let target_label = if name.is_empty() {
        format!("{canonical} [Value: (Default)]")
    } else {
        format!("{canonical} [Value: {name}]")
    };

    if is_protected_reg_path(&canonical) {
        let msg = format!("refused to modify value in protected registry key '{canonical}'");
        safety::log_action(conn, "set_registry", &target_label, false, Some(&msg));
        return Err(SentinelError::Registry(msg));
    }

    let (kind, bytes) = match encode_reg_value_data(value_type, data) {
        Ok(v) => v,
        Err(e) => {
            safety::log_action(
                conn,
                "set_registry",
                &target_label,
                false,
                Some(&e.to_string()),
            );
            return Err(e);
        }
    };

    let auto_backup = safety::get_setting_bool(conn, "auto_reg_backup", true);
    let backup = if auto_backup {
        Some(backup_key_with_conn(
            conn,
            &canonical,
            None,
            "pre_set_registry_value",
        )?)
    } else {
        None
    };

    match windows_impl::set_registry_value(hive, &subkey, name, kind, bytes) {
        Ok(()) => {
            safety::log_action(
                conn,
                "set_registry",
                &target_label,
                true,
                Some(&format!("type={value_type}")),
            );
            Ok(backup)
        }
        Err(e) => {
            safety::log_action(
                conn,
                "set_registry",
                &target_label,
                false,
                Some(&e.to_string()),
            );
            Err(e)
        }
    }
}

pub(crate) fn create_registry_key_with_conn(
    conn: &rusqlite::Connection,
    parent_path: &str,
    subkey_name: &str,
) -> SentinelResult<()> {
    let trimmed_name = subkey_name.trim();
    if trimmed_name.is_empty() || subkey_name.contains('\\') || subkey_name.contains('\0') {
        let msg = format!("invalid registry subkey name '{subkey_name}'");
        safety::log_action(conn, "create_registry", parent_path, false, Some(&msg));
        return Err(SentinelError::Registry(msg));
    }

    let (hive, parent_subkey) =
        parse_hive_and_subkey(parent_path).map_err(SentinelError::Registry)?;
    let canonical_parent = canonical_from_parts(hive, &parent_subkey);
    let full_new_path = format!("{canonical_parent}\\{trimmed_name}");

    if is_protected_reg_path(&canonical_parent) || is_protected_reg_path(&full_new_path) {
        let msg =
            format!("refused to create subkey under protected registry path '{canonical_parent}'");
        safety::log_action(conn, "create_registry", &full_new_path, false, Some(&msg));
        return Err(SentinelError::Registry(msg));
    }

    match windows_impl::create_registry_key(hive, &parent_subkey, trimmed_name) {
        Ok(()) => {
            safety::log_action(conn, "create_registry", &full_new_path, true, None);
            Ok(())
        }
        Err(e) => {
            safety::log_action(
                conn,
                "create_registry",
                &full_new_path,
                false,
                Some(&e.to_string()),
            );
            Err(e)
        }
    }
}

pub(crate) fn delete_registry_value_with_conn(
    conn: &rusqlite::Connection,
    path: &str,
    name: &str,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let (hive, subkey) = parse_hive_and_subkey(path).map_err(SentinelError::Registry)?;
    let canonical = canonical_from_parts(hive, &subkey);
    let target_label = format!("{canonical} [Value: {name}]");

    if is_protected_reg_path(&canonical) {
        let msg = format!("refused to delete value from protected registry key '{canonical}'");
        safety::log_action(conn, "delete_registry", &target_label, false, Some(&msg));
        return Err(SentinelError::Registry(msg));
    }

    let auto_backup = safety::get_setting_bool(conn, "auto_reg_backup", true);
    let backup = if auto_backup {
        Some(backup_key_with_conn(
            conn,
            &canonical,
            None,
            "pre_delete_registry_value",
        )?)
    } else {
        None
    };

    match windows_impl::delete_registry_value(hive, &subkey, name) {
        Ok(()) => {
            safety::log_action(conn, "delete_registry", &target_label, true, Some("value"));
            Ok(backup)
        }
        Err(e) => {
            let err_msg = e.to_string();
            safety::log_action(
                conn,
                "delete_registry",
                &target_label,
                false,
                Some(&err_msg),
            );
            Err(SentinelError::Io(e))
        }
    }
}

pub(crate) fn delete_registry_key_with_conn(
    conn: &rusqlite::Connection,
    path: &str,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let (hive, subkey) = parse_hive_and_subkey(path).map_err(SentinelError::Registry)?;
    let canonical = canonical_from_parts(hive, &subkey);

    if is_protected_reg_path(&canonical) {
        let msg = format!("refused to delete protected registry key '{canonical}'");
        safety::log_action(conn, "delete_registry", &canonical, false, Some(&msg));
        return Err(SentinelError::Registry(msg));
    }

    let auto_backup = safety::get_setting_bool(conn, "auto_reg_backup", true);
    let backup = if auto_backup {
        Some(backup_key_with_conn(
            conn,
            &canonical,
            None,
            "pre_delete_registry_key",
        )?)
    } else {
        None
    };

    match delete_registry_key_raw(&canonical) {
        Ok(()) => {
            safety::log_action(conn, "delete_registry", &canonical, true, Some("key"));
            Ok(backup)
        }
        Err(e) => {
            let err_msg = e.to_string();
            safety::log_action(conn, "delete_registry", &canonical, false, Some(&err_msg));
            Err(SentinelError::Io(e))
        }
    }
}

pub(crate) fn list_registry_backups_with_conn(
    conn: &rusqlite::Connection,
) -> SentinelResult<Vec<RegistryBackupEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, registry_path, backup_file, reason, created_at
         FROM registry_backups
         ORDER BY created_at DESC, id DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(RegistryBackupEntry {
            id: row.get(0)?,
            registry_path: row.get(1)?,
            backup_file: row.get(2)?,
            reason: row.get(3)?,
            created_at: row.get(4)?,
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

// ---------------------------------------------------------------------
// Tauri Commands
// ---------------------------------------------------------------------

#[tauri::command]
pub async fn scan_registry_issues(pool: State<'_, DbPool>) -> SentinelResult<Vec<RegistryIssue>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let mut conn = pool.get()?;
        scan_registry_issues_with_conn(&mut conn)
    })
    .await
    .map_err(|e| SentinelError::System(format!("registry scan task failed: {e}")))?
}

#[tauri::command]
pub async fn get_registry_issues(pool: State<'_, DbPool>) -> SentinelResult<Vec<RegistryIssue>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        get_registry_issues_with_conn(&conn)
    })
    .await
    .map_err(|e| SentinelError::System(format!("registry query task failed: {e}")))?
}

#[tauri::command]
pub async fn fix_registry_issues(
    pool: State<'_, DbPool>,
    ids: Vec<i64>,
    dry_run: Option<bool>,
) -> SentinelResult<RegistryCleanReport> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        fix_registry_issues_with_conn(&conn, &ids, dry_run)
    })
    .await
    .map_err(|e| SentinelError::System(format!("registry fix task failed: {e}")))?
}

#[tauri::command]
pub fn list_registry_hives() -> Vec<String> {
    vec![
        "HKCU".to_string(),
        "HKLM".to_string(),
        "HKCR".to_string(),
        "HKU".to_string(),
        "HKCC".to_string(),
    ]
}

#[tauri::command]
pub async fn browse_registry_key(path: String) -> SentinelResult<RegistryBrowseResult> {
    tokio::task::spawn_blocking(move || browse_registry_key_raw(&path))
        .await
        .map_err(|e| SentinelError::System(format!("registry browse task failed: {e}")))?
}

#[tauri::command]
pub async fn search_registry(
    root_path: String,
    query: String,
    max_results: Option<usize>,
) -> SentinelResult<Vec<RegistrySearchHit>> {
    tokio::task::spawn_blocking(move || search_registry_raw(&root_path, &query, max_results))
        .await
        .map_err(|e| SentinelError::System(format!("registry search task failed: {e}")))?
}

#[tauri::command]
pub async fn set_registry_value(
    pool: State<'_, DbPool>,
    path: String,
    name: String,
    value_type: String,
    data: String,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        set_registry_value_with_conn(&conn, &path, &name, &value_type, &data)
    })
    .await
    .map_err(|e| SentinelError::System(format!("set registry value task failed: {e}")))?
}

#[tauri::command]
pub async fn create_registry_key(
    pool: State<'_, DbPool>,
    parent_path: String,
    subkey_name: String,
) -> SentinelResult<()> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        create_registry_key_with_conn(&conn, &parent_path, &subkey_name)
    })
    .await
    .map_err(|e| SentinelError::System(format!("create registry key task failed: {e}")))?
}

#[tauri::command]
pub async fn delete_registry_value(
    pool: State<'_, DbPool>,
    path: String,
    name: String,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        delete_registry_value_with_conn(&conn, &path, &name)
    })
    .await
    .map_err(|e| SentinelError::System(format!("delete registry value task failed: {e}")))?
}

#[tauri::command]
pub async fn delete_registry_key_cmd(
    pool: State<'_, DbPool>,
    path: String,
) -> SentinelResult<Option<RegistryBackupEntry>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        delete_registry_key_with_conn(&conn, &path)
    })
    .await
    .map_err(|e| SentinelError::System(format!("delete registry key task failed: {e}")))?
}

#[tauri::command]
pub async fn export_registry_backup(
    pool: State<'_, DbPool>,
    path: String,
    dest_path: Option<String>,
    reason: Option<String>,
) -> SentinelResult<RegistryBackupEntry> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        let dest = dest_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        let why = reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("manual_export");
        backup_key_with_conn(&conn, &path, dest, why)
    })
    .await
    .map_err(|e| SentinelError::System(format!("export registry backup task failed: {e}")))?
}

#[tauri::command]
pub async fn list_registry_backups(
    pool: State<'_, DbPool>,
) -> SentinelResult<Vec<RegistryBackupEntry>> {
    let pool = pool.inner().clone();
    tokio::task::spawn_blocking(move || {
        let conn = pool.get()?;
        list_registry_backups_with_conn(&conn)
    })
    .await
    .map_err(|e| SentinelError::System(format!("list registry backups task failed: {e}")))?
}

#[tauri::command]
pub fn open_regedit_at_path(path: String) -> SentinelResult<()> {
    open_regedit_at_raw(&path).map_err(SentinelError::from)
}

// ---------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_pool_at;
    use std::collections::HashMap;

    fn temp_dir(tag: &str) -> PathBuf {
        let seq = BACKUP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "sentinel_reg_test_{tag}_{}_{}",
            std::process::id(),
            seq
        ));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn parse_hive_and_subkey_supports_short_and_long_hives() {
        assert_eq!(
            parse_hive_and_subkey(r"HKCU\Software\MyVendor\App").unwrap(),
            ("HKCU", r"Software\MyVendor\App".to_string())
        );
        assert_eq!(
            parse_hive_and_subkey(r"HKEY_CURRENT_USER\Software\MyVendor\").unwrap(),
            ("HKCU", r"Software\MyVendor".to_string())
        );
        assert_eq!(
            parse_hive_and_subkey(r"hkey_local_machine\SOFTWARE\Microsoft").unwrap(),
            ("HKLM", r"SOFTWARE\Microsoft".to_string())
        );
        assert_eq!(
            parse_hive_and_subkey(r"HKEY_CLASSES_ROOT\MIME\Database\Content Type\text/plain")
                .unwrap(),
            ("HKCR", r"MIME\Database\Content Type\text/plain".to_string())
        );
        assert_eq!(
            parse_hive_and_subkey("HKEY_USERS\\.DEFAULT").unwrap(),
            ("HKU", ".DEFAULT".to_string())
        );
        assert_eq!(
            parse_hive_and_subkey("hkcc").unwrap(),
            ("HKCC", String::new())
        );
        assert_eq!(
            parse_hive_and_subkey("HKEY_CURRENT_CONFIG\\System\\").unwrap(),
            ("HKCC", "System".to_string())
        );

        assert!(parse_hive_and_subkey("").is_err());
        assert!(parse_hive_and_subkey(r"HKFOO\Software").is_err());
        assert!(parse_hive_and_subkey(r"Computer\HKLM\Software").is_err());
    }

    #[test]
    fn expand_and_extract_exe_handles_quotes_spaces_and_all_env_vars() {
        let env: HashMap<&str, &str> = HashMap::from([
            ("SystemRoot", r"C:\Windows"),
            ("ProgramFiles", r"C:\Program Files"),
            ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
            ("ProgramData", r"C:\ProgramData"),
            ("LocalAppData", r"C:\Users\alice\AppData\Local"),
            ("AppData", r"C:\Users\alice\AppData\Roaming"),
            ("USERPROFILE", r"C:\Users\alice"),
            ("WINDIR", r"C:\Windows"),
        ]);
        let lookup = |k: &str| -> Option<String> {
            env.iter()
                .find(|(ek, _)| ek.eq_ignore_ascii_case(k))
                .map(|(_, ev)| (*ev).to_string())
        };

        assert_eq!(
            expand_and_extract_exe_with(
                r#""%ProgramFiles%\My Vendor\App\unins000.exe" /VERYSILENT /NORESTART"#,
                &lookup
            )
            .as_deref(),
            Some(r"C:\Program Files\My Vendor\App\unins000.exe")
        );

        assert_eq!(
            expand_and_extract_exe_with(
                r"%programfiles(x86)%\Legacy Tool\tool.exe -minimized --flag",
                &lookup
            )
            .as_deref(),
            Some(r"C:\Program Files (x86)\Legacy Tool\tool.exe")
        );

        assert_eq!(
            expand_and_extract_exe_with(
                r"%SystemRoot%\System32\rundll32.exe shell32.dll,Control_RunDLL",
                &lookup
            )
            .as_deref(),
            Some(r"C:\Windows\System32\rundll32.exe")
        );

        assert_eq!(
            expand_and_extract_exe_with(r"%WINDIR%\notepad.exe C:\foo.txt", &lookup).as_deref(),
            Some(r"C:\Windows\notepad.exe")
        );
        assert_eq!(
            expand_and_extract_exe_with(r"%ProgramData%\Helper\svc.exe", &lookup).as_deref(),
            Some(r"C:\ProgramData\Helper\svc.exe")
        );
        assert_eq!(
            expand_and_extract_exe_with(r"%LocalAppData%\Programs\MyApp\app.exe", &lookup)
                .as_deref(),
            Some(r"C:\Users\alice\AppData\Local\Programs\MyApp\app.exe")
        );
        assert_eq!(
            expand_and_extract_exe_with(r"%AppData%\Vendor\agent.exe --tray", &lookup).as_deref(),
            Some(r"C:\Users\alice\AppData\Roaming\Vendor\agent.exe")
        );
        assert_eq!(
            expand_and_extract_exe_with(r"%USERPROFILE%\bin\cli.exe", &lookup).as_deref(),
            Some(r"C:\Users\alice\bin\cli.exe")
        );
        assert_eq!(
            expand_and_extract_exe_with(r"C:\Program Files\Com Addin\addin.dll", &lookup)
                .as_deref(),
            Some(r"C:\Program Files\Com Addin\addin.dll")
        );

        assert_eq!(
            expand_and_extract_exe_with(r"%1 %SystemRoot%\regedit.exe", &lookup).as_deref(),
            Some(r"%1")
        );
        assert_eq!(
            expand_env_vars_with(r"%1 %SystemRoot%\regedit.exe", &lookup),
            r"%1 C:\Windows\regedit.exe"
        );

        assert_eq!(expand_and_extract_exe_with("", &lookup), None);
        assert_eq!(expand_and_extract_exe_with("   ", &lookup), None);
        assert_eq!(expand_and_extract_exe_with(r#""""#, &lookup), None);

        // Real host lookup sanity check.
        assert_eq!(
            expand_and_extract_exe(r#""C:\Foo Bar\test.exe" --arg"#).as_deref(),
            Some(r"C:\Foo Bar\test.exe")
        );
    }

    #[test]
    fn parse_issue_target_extracts_key_and_optional_value() {
        assert_eq!(
            parse_issue_target(r"HKCU\Software\StaleApp"),
            (r"HKCU\Software\StaleApp".to_string(), None)
        );
        assert_eq!(
            parse_issue_target(
                r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run [Value: GhostApp]"
            ),
            (
                r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run".to_string(),
                Some("GhostApp".to_string())
            )
        );
        assert_eq!(
            parse_issue_target(
                r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\SharedDLLs [Value: C:\Program Files\App [v2]\lib.dll]"
            ),
            (
                r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\SharedDLLs".to_string(),
                Some(r"C:\Program Files\App [v2]\lib.dll".to_string())
            )
        );
        assert_eq!(
            parse_issue_target(r"HKCU\Software\MyKey [Value: ]"),
            (r"HKCU\Software\MyKey".to_string(), Some(String::new()))
        );
    }

    #[test]
    fn format_reg_v5_and_value_encoding_round_trip() {
        let (_, sz_bytes) = encode_reg_value_data("REG_SZ", r#"C:\App\"quoted"\run.exe"#).unwrap();
        let (_, exp_bytes) = encode_reg_value_data("REG_EXPAND_SZ", r"%ProgramFiles%\App").unwrap();
        let (_, dw_bytes) = encode_reg_value_data("REG_DWORD", "0x2a").unwrap();
        let (_, qw_bytes) = encode_reg_value_data("REG_QWORD", "1234567890123").unwrap();
        let (_, multi_bytes) = encode_reg_value_data("REG_MULTI_SZ", "first\nsecond").unwrap();
        let (_, bin_bytes) = encode_reg_value_data("REG_BINARY", "01 ab FF").unwrap();

        assert_eq!(
            decode_reg_value_kind(RegValueKind::Sz, &sz_bytes),
            (
                "REG_SZ".to_string(),
                r#"C:\App\"quoted"\run.exe"#.to_string()
            )
        );
        assert_eq!(
            decode_reg_value_kind(RegValueKind::ExpandSz, &exp_bytes),
            (
                "REG_EXPAND_SZ".to_string(),
                r"%ProgramFiles%\App".to_string()
            )
        );
        assert_eq!(
            decode_reg_value_kind(RegValueKind::Dword, &dw_bytes),
            ("REG_DWORD".to_string(), "42".to_string())
        );
        assert_eq!(
            decode_reg_value_kind(RegValueKind::Qword, &qw_bytes),
            ("REG_QWORD".to_string(), "1234567890123".to_string())
        );
        assert_eq!(
            decode_reg_value_kind(RegValueKind::MultiSz, &multi_bytes),
            ("REG_MULTI_SZ".to_string(), "first\nsecond".to_string())
        );
        assert_eq!(
            decode_reg_value_kind(RegValueKind::Binary, &bin_bytes),
            ("REG_BINARY".to_string(), "01 ab ff".to_string())
        );

        let reg_text = format_reg_v5_text(&[RegExportKey {
            long_path: r"HKEY_CURRENT_USER\Software\SentinelTest".to_string(),
            values: vec![
                RegExportValue {
                    name: String::new(),
                    kind: RegValueKind::Sz,
                    bytes: encode_utf16le_sz("DefaultVal"),
                },
                RegExportValue {
                    name: r#"Path\With"Quote"#.to_string(),
                    kind: RegValueKind::Sz,
                    bytes: sz_bytes,
                },
                RegExportValue {
                    name: "Count".to_string(),
                    kind: RegValueKind::Dword,
                    bytes: dw_bytes,
                },
                RegExportValue {
                    name: "Blob".to_string(),
                    kind: RegValueKind::Binary,
                    bytes: bin_bytes,
                },
                RegExportValue {
                    name: "Exp".to_string(),
                    kind: RegValueKind::ExpandSz,
                    bytes: exp_bytes,
                },
                RegExportValue {
                    name: "Lines".to_string(),
                    kind: RegValueKind::MultiSz,
                    bytes: multi_bytes,
                },
                RegExportValue {
                    name: "Big".to_string(),
                    kind: RegValueKind::Qword,
                    bytes: qw_bytes,
                },
            ],
        }]);

        assert!(reg_text.starts_with("Windows Registry Editor Version 5.00\r\n"));
        assert!(reg_text.contains("[HKEY_CURRENT_USER\\Software\\SentinelTest]\r\n"));
        assert!(reg_text.contains("@=\"DefaultVal\"\r\n"));
        assert!(reg_text.contains(r#""Path\\With\"Quote"="C:\\App\\\"quoted\"\\run.exe""#));
        assert!(reg_text.contains("\"Count\"=dword:0000002a\r\n"));
        assert!(reg_text.contains("\"Blob\"=hex:01,ab,ff\r\n"));
        assert!(reg_text.contains("\"Exp\"=hex(2):"));
        assert!(reg_text.contains("\"Lines\"=hex(7):"));
        assert!(reg_text.contains("\"Big\"=hex(b):"));
    }

    #[test]
    fn protected_registry_paths_are_rejected_everywhere() {
        let dir = temp_dir("protected");
        let pool = init_pool_at(&dir.join("sentinel.db")).unwrap();
        let conn = pool.get().unwrap();

        assert!(is_protected_reg_path("HKLM"));
        assert!(is_protected_reg_path(
            r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
        ));
        assert!(is_protected_reg_path(
            r"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run"
        ));
        assert!(is_protected_reg_path(r"HKEY_LOCAL_MACHINE\SAM\Domains"));
        assert!(!is_protected_reg_path(r"HKCU\Software\MyVendor\TestApp"));

        let del_err = delete_registry_key_raw(r"HKEY_LOCAL_MACHINE\SAM\Domains").unwrap_err();
        assert_eq!(del_err.kind(), std::io::ErrorKind::PermissionDenied);

        assert!(set_registry_value_with_conn(
            &conn,
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "Test",
            "REG_SZ",
            "calc.exe",
        )
        .is_err());

        assert!(create_registry_key_with_conn(&conn, r"HKCU\Software", "ValidName").is_err());
        assert!(
            create_registry_key_with_conn(&conn, r"HKCU\Software\Sentinel", r"Bad\Name").is_err()
        );
        assert!(create_registry_key_with_conn(&conn, r"HKCU\Software\Sentinel", "   ").is_err());

        assert!(delete_registry_value_with_conn(
            &conn,
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\SharedDLLs",
            r"C:\foo.dll"
        )
        .is_err());

        assert!(delete_registry_key_with_conn(
            &conn,
            r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\Notify"
        )
        .is_err());

        let logged_failures: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE success = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(logged_failures >= 4);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn db_issues_backups_and_dry_run_fix_work() {
        let dir = temp_dir("db_ops");
        let pool = init_pool_at(&dir.join("sentinel.db")).unwrap();
        let conn = pool.get().unwrap();

        conn.execute(
            "INSERT INTO registry_issues (issue_type, registry_path, explanation, severity)
             VALUES ('unused_key', 'HKCU\\Software\\OldVendor', 'empty key', 'safe')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO registry_issues (issue_type, registry_path, explanation, severity)
             VALUES ('broken_startup', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run [Value: DeadApp]', 'missing exe', 'warning')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO registry_issues (issue_type, registry_path, explanation, severity)
             VALUES ('invalid_shell_ext', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon [Value: Evil]', 'protected prefix', 'critical')",
            [],
        )
        .unwrap();

        let issues = get_registry_issues_with_conn(&conn).unwrap();
        assert_eq!(issues.len(), 3);
        assert_eq!(issues[0].severity, "critical");
        assert_eq!(issues[1].severity, "warning");
        assert_eq!(issues[2].severity, "safe");

        let ids: Vec<i64> = issues.iter().map(|i| i.id).collect();
        let report = fix_registry_issues_with_conn(&conn, &ids, Some(true)).unwrap();
        assert!(report.dry_run);
        assert_eq!(report.fixed, 2);
        assert_eq!(report.failed.len(), 1);
        assert!(report.backup_files.is_empty());

        // Dry run must leave all 3 issues unresolved.
        assert_eq!(get_registry_issues_with_conn(&conn).unwrap().len(), 3);

        conn.execute(
            "INSERT INTO registry_backups (registry_path, backup_file, reason)
             VALUES ('HKCU\\Software\\TestA', 'C:\\tmp\\a.reg', 'manual_export'),
                    ('HKCU\\Software\\TestB', 'C:\\tmp\\b.reg', 'pre_delete')",
            [],
        )
        .unwrap();
        let backups = list_registry_backups_with_conn(&conn).unwrap();
        assert_eq!(backups.len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_read_only_browse_and_backup_export_work() {
        let dir = temp_dir("win_export");
        let pool = init_pool_at(&dir.join("sentinel.db")).unwrap();
        let conn = pool.get().unwrap();

        let browse = browse_registry_key_raw(r"HKEY_CURRENT_USER\Environment").unwrap();
        assert_eq!(browse.hive, "HKCU");
        assert_eq!(browse.path, r"HKCU\Environment");
        assert!(!browse.is_protected);

        let backup_dir = dir.join("backups");
        let entry =
            backup_key_with_conn(&conn, r"HKCU\Environment", Some(&backup_dir), "unit_test")
                .unwrap();

        assert_eq!(entry.registry_path, r"HKCU\Environment");
        assert_eq!(entry.reason, "unit_test");
        let reg_path = Path::new(&entry.backup_file);
        assert!(reg_path.exists());
        let raw = std::fs::read(reg_path).unwrap();
        assert!(raw.len() > 20);

        let backups = list_registry_backups_with_conn(&conn).unwrap();
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].id, entry.id);

        let export_logs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_log WHERE action_type = 'export' AND success = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(export_logs, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
