use r2d2_sqlite::SqliteConnectionManager;
use crate::error::SentinelResult;
use crate::logging::app_data_dir;

pub type DbPool = r2d2::Pool<SqliteConnectionManager>;

const MIGRATION_0001: &str = include_str!("../../migrations/0001_init.sql");

/// Opens (creating if necessary) the SQLite database at
/// `%APPDATA%/Sentinel/sentinel.db`, builds a connection pool, and applies
/// all migrations idempotently.
pub fn init_pool() -> SentinelResult<DbPool> {
    let dir = app_data_dir();
    std::fs::create_dir_all(&dir)?;
    let db_path = dir.join("sentinel.db");

    tracing::info!(path = %db_path.display(), "opening database");

    let manager = SqliteConnectionManager::file(&db_path).with_init(|conn| {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA synchronous = NORMAL;",
        )?;
        Ok(())
    });

    let pool = r2d2::Pool::builder()
        .max_size(8)
        .build(manager)
        .map_err(crate::error::SentinelError::from)?;

    run_migrations(&pool)?;

    Ok(pool)
}

fn run_migrations(pool: &DbPool) -> SentinelResult<()> {
    let conn = pool.get().map_err(crate::error::SentinelError::from)?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version     INTEGER PRIMARY KEY,
            applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
        );",
    )?;

    let already_applied: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 1)",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);

    if !already_applied {
        tracing::info!("applying migration 0001_init");
        conn.execute_batch(MIGRATION_0001)?;
        conn.execute(
            "INSERT INTO schema_migrations (version) VALUES (1)",
            [],
        )?;
    }

    Ok(())
}
