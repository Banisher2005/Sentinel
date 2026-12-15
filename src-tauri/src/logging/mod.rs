use std::path::PathBuf;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::{fmt, EnvFilter};

/// Returns the directory Sentinel writes logs, its database, and cached
/// scan data into: `%APPDATA%/Sentinel` on Windows, falling back to the
/// platform-appropriate `dirs::data_dir()` elsewhere (e.g. during
/// development on non-Windows hosts).
pub fn app_data_dir() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
    base.join("Sentinel")
}

pub fn logs_dir() -> PathBuf {
    app_data_dir().join("logs")
}

pub fn registry_backups_dir() -> PathBuf {
    app_data_dir().join("backups").join("registry")
}

/// Initializes the global tracing subscriber. Returns a `WorkerGuard` that
/// MUST be kept alive for the lifetime of the process (dropping it flushes
/// and stops the background writer thread), so the caller stores it in
/// `AppState` / a `main`-local binding rather than discarding it.
pub fn init_logging() -> anyhow::Result<WorkerGuard> {
    let log_dir = logs_dir();
    std::fs::create_dir_all(&log_dir)?;

    let file_appender = tracing_appender::rolling::daily(&log_dir, "sentinel.log");
    let (non_blocking, guard) = tracing_appender::non_blocking(file_appender);

    let env_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("sentinel_lib=debug,tauri=info,info"));

    let file_layer = fmt::layer()
        .with_writer(non_blocking)
        .with_ansi(false)
        .with_target(true)
        .with_thread_ids(false);

    let stdout_layer = fmt::layer().with_target(false).compact();

    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    tracing_subscriber::registry()
        .with(env_filter)
        .with(file_layer)
        .with(stdout_layer)
        .try_init()
        .map_err(|e| anyhow::anyhow!("failed to init tracing subscriber: {e}"))?;

    tracing::info!(dir = %log_dir.display(), "logging initialized");

    Ok(guard)
}
