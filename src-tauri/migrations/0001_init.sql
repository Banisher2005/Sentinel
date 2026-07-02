-- Sentinel initial schema.
-- Tables are created now (Feature 0: foundation) so later features
-- (Installed Apps, Leftover Scanner, Installation Monitor, etc.) attach to
-- a stable, already-migrated schema instead of each needing its own
-- migration and version bump.

CREATE TABLE IF NOT EXISTS installed_apps (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT NOT NULL,
    version             TEXT,
    publisher           TEXT,
    install_date        TEXT,
    install_size_bytes  INTEGER,
    architecture        TEXT,
    install_path        TEXT,
    registry_path       TEXT NOT NULL,
    executable_path     TEXT,
    uninstall_string    TEXT,
    quiet_uninstall_string TEXT,
    icon_path           TEXT,
    source              TEXT NOT NULL, -- 'registry' | 'msi' | 'store' | 'winget' | 'portable'
    is_system_component INTEGER NOT NULL DEFAULT 0,
    first_seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(registry_path, source)
);

CREATE TABLE IF NOT EXISTS startup_items (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL,
    command         TEXT,
    location_type   TEXT NOT NULL, -- 'registry_run' | 'startup_folder' | 'scheduled_task' | 'service'
    location_path   TEXT NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    impact_score    INTEGER,
    last_seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(location_type, location_path, name)
);

CREATE TABLE IF NOT EXISTS services_snapshot (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    service_name    TEXT NOT NULL UNIQUE,
    display_name    TEXT,
    executable_path TEXT,
    start_type      TEXT, -- 'automatic' | 'manual' | 'disabled'
    status          TEXT, -- 'running' | 'stopped'
    is_signed       INTEGER,
    last_seen_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scheduled_tasks_snapshot (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    task_path       TEXT NOT NULL UNIQUE,
    task_name       TEXT NOT NULL,
    publisher       TEXT,
    enabled         INTEGER NOT NULL DEFAULT 1,
    last_run_time   TEXT,
    next_run_time   TEXT,
    last_seen_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS drivers_snapshot (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    device_name     TEXT NOT NULL,
    inf_name        TEXT,
    provider        TEXT,
    driver_version  TEXT,
    is_signed       INTEGER,
    install_date    TEXT,
    last_seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(device_name, inf_name)
);

CREATE TABLE IF NOT EXISTS leftover_items (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    related_app_id  INTEGER REFERENCES installed_apps(id) ON DELETE SET NULL,
    category        TEXT NOT NULL, -- 'files' | 'registry' | 'service' | 'scheduled_task' | 'firewall' | 'env_var' | 'shell_extension' | 'file_association' | 'context_menu'
    path             TEXT NOT NULL,
    severity        TEXT NOT NULL, -- 'safe' | 'warning' | 'critical'
    size_bytes      INTEGER,
    discovered_at   TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at     TEXT
);

CREATE TABLE IF NOT EXISTS registry_issues (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_type      TEXT NOT NULL, -- 'broken_uninstall' | 'broken_startup' | 'dead_com' | 'invalid_dll' | 'invalid_shell_ext' | 'broken_service' | 'broken_clsid' | 'invalid_font' | 'unused_key'
    registry_path   TEXT NOT NULL,
    explanation     TEXT NOT NULL,
    severity        TEXT NOT NULL,
    discovered_at   TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at     TEXT
);

CREATE TABLE IF NOT EXISTS install_snapshots (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    label           TEXT NOT NULL,
    taken_at        TEXT NOT NULL DEFAULT (datetime('now')),
    phase           TEXT NOT NULL -- 'before' | 'after'
);

CREATE TABLE IF NOT EXISTS install_snapshot_entries (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id     INTEGER NOT NULL REFERENCES install_snapshots(id) ON DELETE CASCADE,
    entry_type      TEXT NOT NULL, -- 'file' | 'registry' | 'service' | 'driver' | 'env_var' | 'firewall_rule' | 'scheduled_task' | 'context_menu'
    entry_path      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_history (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    scan_type       TEXT NOT NULL, -- 'full' | 'apps' | 'leftovers' | 'registry' | 'startup' | 'junk' | 'privacy'
    started_at      TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at    TEXT,
    items_found     INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'running' -- 'running' | 'completed' | 'failed'
);

CREATE TABLE IF NOT EXISTS action_log (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type     TEXT NOT NULL, -- 'uninstall' | 'delete_leftover' | 'delete_registry' | 'disable_startup' | 'restore_point' | 'export' | 'scan'
    target          TEXT NOT NULL,
    success         INTEGER NOT NULL,
    detail          TEXT,
    occurred_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_leftover_items_app ON leftover_items(related_app_id);
CREATE INDEX IF NOT EXISTS idx_leftover_items_severity ON leftover_items(severity);
CREATE INDEX IF NOT EXISTS idx_installed_apps_name ON installed_apps(name);
CREATE INDEX IF NOT EXISTS idx_action_log_occurred_at ON action_log(occurred_at);
