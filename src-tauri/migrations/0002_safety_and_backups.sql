-- Sentinel migration 0002: safety settings, registry backups, and extra app metadata.

ALTER TABLE installed_apps ADD COLUMN modify_path TEXT;

ALTER TABLE leftover_items ADD COLUMN detail TEXT;

CREATE TABLE IF NOT EXISTS app_settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO app_settings (key, value) VALUES
    ('use_recycle_bin', 'true'),
    ('auto_reg_backup', 'true'),
    ('dry_run_mode', 'false');

CREATE TABLE IF NOT EXISTS registry_backups (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    registry_path   TEXT NOT NULL,
    backup_file     TEXT NOT NULL,
    reason          TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_registry_backups_created ON registry_backups(created_at);
CREATE INDEX IF NOT EXISTS idx_registry_issues_type ON registry_issues(issue_type);
