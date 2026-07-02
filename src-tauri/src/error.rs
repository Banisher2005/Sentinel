use serde::Serialize;

/// The single error type returned from every Tauri command. Every variant
/// carries enough context to be shown directly in the UI and to be logged
/// with `tracing` at the point it is constructed (see call sites).
#[derive(Debug, thiserror::Error)]
pub enum SentinelError {
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("database pool error: {0}")]
    Pool(#[from] r2d2::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("system query failed: {0}")]
    System(String),

    #[error("registry error: {0}")]
    Registry(String),

    #[error("not implemented yet: {0}")]
    NotImplemented(String),

    #[error("{0}")]
    Other(String),
}

/// Tauri requires command errors to implement `Serialize` so they can be
/// sent back across the IPC boundary as a JS-catchable rejection.
impl Serialize for SentinelError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type SentinelResult<T> = Result<T, SentinelError>;
