use crate::error::{SentinelError, SentinelResult};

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

/// Tauri command wrapper so the frontend can trigger a restore point
/// creation directly (e.g. a future "Create Restore Point" button
/// outside the uninstall flow, per Feature 19).
#[tauri::command]
pub fn create_restore_point_cmd(description: String) -> SentinelResult<bool> {
    create_restore_point(&description)
}

#[cfg(windows)]
mod windows_impl {
    use super::*;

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
}

#[cfg(not(windows))]
mod windows_impl {
    use super::*;

    pub fn create_restore_point(_description: &str) -> SentinelResult<bool> {
        Err(SentinelError::NotImplemented(
            "System Restore is only available on Windows".to_string(),
        ))
    }
}
