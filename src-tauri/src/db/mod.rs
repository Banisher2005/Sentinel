use crate::error::SentinelResult;
use crate::logging::app_data_dir;
use r2d2_sqlite::SqliteConnectionManager;

pub type DbPool = r2d2::Pool<SqliteConnectionManager>;

const MIGRATION_0001: &str = include_str!("../../migrations/0001_init.sql");
const MIGRATION_0002: &str = include_str!("../../migrations/0002_safety_and_backups.sql");

/// Opens (creating if necessary) the SQLite database at
/// `%APPDATA%/Sentinel/sentinel.db`, builds a connection pool, and applies
/// all migrations idempotently.
pub fn init_pool() -> SentinelResult<DbPool> {
    let dir = app_data_dir();
    std::fs::create_dir_all(&dir)?;
    let db_path = dir.join("sentinel.db");
    init_pool_at(&db_path)
}

/// Opens a pool at an explicit SQLite file path (also used by integration tests).
pub fn init_pool_at(db_path: &std::path::Path) -> SentinelResult<DbPool> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    tracing::info!(path = %db_path.display(), "opening database");

    let manager = SqliteConnectionManager::file(db_path).with_init(|conn| {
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

/// Applies all schema migrations idempotently against the given pool.
pub fn run_migrations(pool: &DbPool) -> SentinelResult<()> {
    let conn = pool.get().map_err(crate::error::SentinelError::from)?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version     INTEGER PRIMARY KEY,
            applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
        );",
    )?;

    let migrations: &[(i64, &str)] = &[(1, MIGRATION_0001), (2, MIGRATION_0002)];

    for &(version, sql) in migrations {
        let already_applied: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
                rusqlite::params![version],
                |row| row.get(0),
            )
            .unwrap_or(false);

        if !already_applied {
            tracing::info!(version, "applying database migration");
            conn.execute_batch(sql)?;
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES (?1)",
                rusqlite::params![version],
            )?;
        }
    }

    Ok(())
}
