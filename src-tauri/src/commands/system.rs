use chrono::Utc;
use serde::Serialize;
use sysinfo::{Disks, System};
use tauri::State;

use crate::db::DbPool;
use crate::error::SentinelResult;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub struct DiskInfo {
    pub mount_point: String,
    pub volume_name: String,
    pub file_system: String,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub is_removable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct SystemMetrics {
    pub cpu_usage_percent: f32,
    pub cpu_brand: String,
    pub cpu_core_count: usize,
    pub total_memory_bytes: u64,
    pub used_memory_bytes: u64,
    pub total_swap_bytes: u64,
    pub used_swap_bytes: u64,
    pub disks: Vec<DiskInfo>,
    pub os_name: String,
    pub os_version: String,
    pub kernel_version: String,
    pub host_name: String,
    pub uptime_seconds: u64,
    pub collected_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct HealthScoreBreakdown {
    pub storage_score: u8,
    pub memory_score: u8,
    pub startup_score: u8,
    pub privacy_score: u8,
    pub overall_score: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct DashboardSummary {
    pub metrics: SystemMetrics,
    pub health: HealthScoreBreakdown,
    pub installed_app_count: i64,
    pub startup_item_count: i64,
    pub running_service_count: i64,
    pub leftover_item_count: i64,
    pub registry_issue_count: i64,
    pub reclaimable_bytes: i64,
    pub action_log_count: i64,
    pub backup_count: i64,
    pub last_scan_at: Option<String>,
}

/// Collects a fresh snapshot of CPU, memory, disk, and OS metrics.
///
/// `sysinfo` reads these via native OS interfaces on each platform — on
/// Windows this means PDH counters for CPU usage, `GlobalMemoryStatusEx`
/// for memory, and the volume management APIs for disks. No values here
/// are simulated; every field is a live read of the host machine.
pub fn collect_system_metrics() -> SystemMetrics {
    let mut sys = System::new_all();
    // A first refresh establishes a baseline; sysinfo's CPU usage is
    // computed as a delta, so refreshing twice with a short sleep yields
    // an accurate instantaneous reading instead of 0% on the first call.
    sys.refresh_cpu_usage();
    std::thread::sleep(std::time::Duration::from_millis(150));
    sys.refresh_cpu_usage();
    sys.refresh_memory();

    let raw_cpu = sys.global_cpu_usage();
    let cpu_usage_percent = if raw_cpu.is_finite() {
        raw_cpu.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let cpu_brand = sys
        .cpus()
        .first()
        .map(|c| c.brand().to_string())
        .unwrap_or_else(|| "Unknown CPU".to_string());

    let disks = Disks::new_with_refreshed_list();
    let disk_infos = disks
        .list()
        .iter()
        .map(|d| DiskInfo {
            mount_point: d.mount_point().to_string_lossy().to_string(),
            volume_name: d.name().to_string_lossy().to_string(),
            file_system: d.file_system().to_string_lossy().to_string(),
            total_bytes: d.total_space(),
            available_bytes: d.available_space(),
            is_removable: d.is_removable(),
        })
        .collect();

    SystemMetrics {
        cpu_usage_percent,
        cpu_brand,
        cpu_core_count: sys.cpus().len(),
        total_memory_bytes: sys.total_memory(),
        used_memory_bytes: sys.used_memory(),
        total_swap_bytes: sys.total_swap(),
        used_swap_bytes: sys.used_swap(),
        disks: disk_infos,
        os_name: System::name().unwrap_or_else(|| "Unknown".to_string()),
        os_version: System::os_version().unwrap_or_else(|| "Unknown".to_string()),
        kernel_version: System::kernel_version().unwrap_or_else(|| "Unknown".to_string()),
        host_name: System::host_name().unwrap_or_else(|| "Unknown".to_string()),
        uptime_seconds: System::uptime(),
        collected_at: Utc::now().to_rfc3339(),
    }
}

/// Computes weighted storage score across fixed (non-removable) disks,
/// falling back to all disks with non-zero capacity if only removable
/// volumes are present.
fn compute_storage_score(disks: &[DiskInfo]) -> u8 {
    let sum_capacity = |only_fixed: bool| -> (u128, u128) {
        disks
            .iter()
            .filter(|d| d.total_bytes > 0 && (!only_fixed || !d.is_removable))
            .fold((0u128, 0u128), |(avail_acc, total_acc), d| {
                let clamped_avail = d.available_bytes.min(d.total_bytes) as u128;
                (
                    avail_acc.saturating_add(clamped_avail),
                    total_acc.saturating_add(d.total_bytes as u128),
                )
            })
    };

    let (avail, total) = match sum_capacity(true) {
        (a, t) if t > 0 => (a, t),
        _ => sum_capacity(false),
    };

    if total == 0 {
        return 100;
    }

    let free_ratio = avail as f64 / total as f64;
    (free_ratio * 100.0).round().clamp(0.0, 100.0) as u8
}

/// Computes the 0-100 health score from live metrics plus persisted scan
/// findings (enabled startup items, unresolved leftovers, and registry issues).
pub fn compute_health_score(
    metrics: &SystemMetrics,
    startup_item_count: i64,
    leftover_item_count: i64,
    registry_issue_count: i64,
) -> HealthScoreBreakdown {
    let storage_score = compute_storage_score(&metrics.disks);

    let memory_score = if metrics.total_memory_bytes == 0 {
        100u8
    } else {
        let used = metrics.used_memory_bytes.min(metrics.total_memory_bytes);
        let free_ratio = 1.0 - (used as f64 / metrics.total_memory_bytes as f64);
        (free_ratio * 100.0).round().clamp(0.0, 100.0) as u8
    };

    let startup_excess = (startup_item_count.max(0) - 5).max(0);
    let startup_penalty = startup_excess.saturating_mul(4).min(60) as u8;
    let startup_score = 100u8.saturating_sub(startup_penalty);

    let hygiene_issues = leftover_item_count
        .max(0)
        .saturating_add(registry_issue_count.max(0));
    let privacy_penalty = hygiene_issues.saturating_mul(2).min(70) as u8;
    let privacy_score = 100u8.saturating_sub(privacy_penalty);

    let overall_score =
        ((storage_score as u32 + memory_score as u32 + startup_score as u32 + privacy_score as u32)
            / 4) as u8;

    HealthScoreBreakdown {
        storage_score,
        memory_score,
        startup_score,
        privacy_score,
        overall_score,
    }
}

pub(crate) fn build_dashboard_summary_with_metrics(
    conn: &rusqlite::Connection,
    metrics: SystemMetrics,
) -> SentinelResult<DashboardSummary> {
    let installed_app_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM installed_apps", [], |r| r.get(0))?;
    let startup_item_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM startup_items WHERE enabled = 1",
        [],
        |r| r.get(0),
    )?;
    let running_service_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM services_snapshot WHERE status = 'running'",
        [],
        |r| r.get(0),
    )?;
    let leftover_item_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM leftover_items WHERE resolved_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let registry_issue_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM registry_issues WHERE resolved_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let reclaimable_bytes: i64 = conn.query_row(
        "SELECT COALESCE(SUM(CASE WHEN size_bytes > 0 THEN size_bytes ELSE 0 END), 0)
         FROM leftover_items
         WHERE resolved_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let action_log_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM action_log", [], |r| r.get(0))?;
    let backup_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM registry_backups", [], |r| r.get(0))?;
    let last_scan_at: Option<String> = conn
        .query_row(
            "SELECT completed_at
             FROM scan_history
             WHERE status = 'completed' AND completed_at IS NOT NULL
             ORDER BY completed_at DESC, id DESC
             LIMIT 1",
            [],
            |r| r.get(0),
        )
        .ok();

    let health = compute_health_score(
        &metrics,
        startup_item_count,
        leftover_item_count,
        registry_issue_count,
    );

    Ok(DashboardSummary {
        metrics,
        health,
        installed_app_count,
        startup_item_count,
        running_service_count,
        leftover_item_count,
        registry_issue_count,
        reclaimable_bytes,
        action_log_count,
        backup_count,
        last_scan_at,
    })
}

#[tauri::command]
pub async fn get_system_metrics() -> SentinelResult<SystemMetrics> {
    tracing::debug!("get_system_metrics invoked");
    crate::error::spawn_blocking_cmd("get_system_metrics", || Ok(collect_system_metrics())).await
}

#[tauri::command]
pub async fn get_dashboard_summary(pool: State<'_, DbPool>) -> SentinelResult<DashboardSummary> {
    tracing::debug!("get_dashboard_summary invoked");
    let pool = pool.inner().clone();
    crate::error::spawn_blocking_cmd("get_dashboard_summary", move || {
        let metrics = collect_system_metrics();
        let conn = pool.get()?;
        build_dashboard_summary_with_metrics(&conn, metrics)
    })
    .await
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
                "sentinel_system_test_{label}_{}_{}",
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

    fn sample_metrics(disks: Vec<DiskInfo>, total_mem: u64, used_mem: u64) -> SystemMetrics {
        SystemMetrics {
            cpu_usage_percent: 12.5,
            cpu_brand: "Test CPU".to_string(),
            cpu_core_count: 8,
            total_memory_bytes: total_mem,
            used_memory_bytes: used_mem,
            total_swap_bytes: 0,
            used_swap_bytes: 0,
            disks,
            os_name: "Windows".to_string(),
            os_version: "11".to_string(),
            kernel_version: "26100".to_string(),
            host_name: "TEST-HOST".to_string(),
            uptime_seconds: 3600,
            collected_at: "2026-12-15T19:20:16Z".to_string(),
        }
    }

    fn make_disk(mount: &str, total: u64, available: u64, is_removable: bool) -> DiskInfo {
        DiskInfo {
            mount_point: mount.to_string(),
            volume_name: "Disk".to_string(),
            file_system: "NTFS".to_string(),
            total_bytes: total,
            available_bytes: available,
            is_removable,
        }
    }

    #[test]
    fn health_score_perfect_and_zero_capacity_edge_cases() {
        let perfect = sample_metrics(vec![make_disk(r"C:\", 1000, 1000, false)], 1000, 0);
        assert_eq!(
            compute_health_score(&perfect, 0, 0, 0),
            HealthScoreBreakdown {
                storage_score: 100,
                memory_score: 100,
                startup_score: 100,
                privacy_score: 100,
                overall_score: 100,
            }
        );

        let zero_caps = sample_metrics(vec![], 0, 0);
        assert_eq!(
            compute_health_score(&zero_caps, 5, 0, 0),
            HealthScoreBreakdown {
                storage_score: 100,
                memory_score: 100,
                startup_score: 100,
                privacy_score: 100,
                overall_score: 100,
            }
        );

        let full_and_clamped = sample_metrics(
            vec![make_disk(r"C:\", 1000, 0, false)],
            1000,
            1500, // exceeds total_memory_bytes -> clamped to 0% free
        );
        let breakdown = compute_health_score(&full_and_clamped, 5, 0, 0);
        assert_eq!(breakdown.storage_score, 0);
        assert_eq!(breakdown.memory_score, 0);
        assert_eq!(breakdown.startup_score, 100);
        assert_eq!(breakdown.privacy_score, 100);
        assert_eq!(breakdown.overall_score, 50);
    }

    #[test]
    fn health_score_weights_fixed_disks_and_ignores_removable_when_fixed_present() {
        let metrics = sample_metrics(
            vec![
                make_disk(r"C:\", 1000, 800, false),
                make_disk(r"D:\", 1000, 600, false),
                make_disk(r"E:\", 1000, 0, true), // full USB drive ignored
            ],
            1000,
            250, // 75% free RAM
        );
        // Fixed weighted storage: (800 + 600) / (1000 + 1000) = 70%
        let breakdown = compute_health_score(&metrics, 5, 0, 0);
        assert_eq!(breakdown.storage_score, 70);
        assert_eq!(breakdown.memory_score, 75);

        // Fallback to removable disks if no fixed disks exist
        let removable_only = sample_metrics(vec![make_disk(r"E:\", 1000, 200, true)], 1000, 500);
        let fallback_breakdown = compute_health_score(&removable_only, 5, 0, 0);
        assert_eq!(fallback_breakdown.storage_score, 20);
        assert_eq!(fallback_breakdown.memory_score, 50);
    }

    #[test]
    fn health_score_startup_and_privacy_penalties_and_caps() {
        let metrics = sample_metrics(vec![make_disk(r"C:\", 1000, 1000, false)], 1000, 0);

        // Startup threshold: <= 5 has 0 penalty; > 5 loses 4 pts each, capped at 60 (min score 40)
        assert_eq!(compute_health_score(&metrics, -3, 0, 0).startup_score, 100);
        assert_eq!(compute_health_score(&metrics, 5, 0, 0).startup_score, 100);
        assert_eq!(compute_health_score(&metrics, 6, 0, 0).startup_score, 96);
        assert_eq!(compute_health_score(&metrics, 10, 0, 0).startup_score, 80);
        assert_eq!(compute_health_score(&metrics, 20, 0, 0).startup_score, 40);
        assert_eq!(compute_health_score(&metrics, 999, 0, 0).startup_score, 40);
        assert_eq!(
            compute_health_score(&metrics, i64::MAX, 0, 0).startup_score,
            40
        );

        // Privacy hygiene: 2 pts per leftover/registry issue, capped at 70 (min score 30)
        assert_eq!(compute_health_score(&metrics, 0, -5, -2).privacy_score, 100);
        assert_eq!(compute_health_score(&metrics, 0, 5, 10).privacy_score, 70);
        assert_eq!(compute_health_score(&metrics, 0, 20, 20).privacy_score, 30);
        assert_eq!(
            compute_health_score(&metrics, 0, i64::MAX, i64::MAX).privacy_score,
            30
        );

        // Overall is average of the 4 subscores
        // storage=100, memory=100, startup(10)=80, privacy(5,10)=70 -> (100+100+80+70)/4 = 87
        let combined = compute_health_score(&metrics, 10, 5, 10);
        assert_eq!(combined.overall_score, 87);
    }

    #[test]
    fn dashboard_summary_db_aggregation_empty_and_populated() {
        let db = TempDb::new("dashboard_summary");
        let conn = db.pool.get().unwrap();
        let metrics = sample_metrics(vec![make_disk(r"C:\", 1000, 800, false)], 1000, 200);

        let empty = build_dashboard_summary_with_metrics(&conn, metrics.clone()).unwrap();
        assert_eq!(empty.installed_app_count, 0);
        assert_eq!(empty.startup_item_count, 0);
        assert_eq!(empty.running_service_count, 0);
        assert_eq!(empty.leftover_item_count, 0);
        assert_eq!(empty.registry_issue_count, 0);
        assert_eq!(empty.reclaimable_bytes, 0);
        assert_eq!(empty.action_log_count, 0);
        assert_eq!(empty.backup_count, 0);
        assert_eq!(empty.last_scan_at, None);
        assert_eq!(empty.health.storage_score, 80);
        assert_eq!(empty.health.memory_score, 80);
        assert_eq!(empty.health.startup_score, 100);
        assert_eq!(empty.health.privacy_score, 100);
        assert_eq!(empty.health.overall_score, 90);

        // Populate every table aggregated by DashboardSummary
        conn.execute_batch(
            "INSERT INTO installed_apps (name, registry_path, source) VALUES
                ('App One', 'HKLM\\\\Software\\\\AppOne', 'registry'),
                ('App Two', 'HKLM\\\\Software\\\\AppTwo', 'registry');

             INSERT INTO startup_items (name, location_type, location_path, enabled) VALUES
                ('S1', 'registry_run', 'HKCU\\\\Run', 1),
                ('S2', 'registry_run', 'HKCU\\\\Run', 1),
                ('S3', 'registry_run', 'HKCU\\\\Run', 1),
                ('S4', 'registry_run', 'HKCU\\\\Run', 1),
                ('S5', 'registry_run', 'HKCU\\\\Run', 1),
                ('S6', 'registry_run', 'HKCU\\\\Run', 1),
                ('S7', 'registry_run', 'HKCU\\\\Run', 1),
                ('S8', 'registry_run', 'HKCU\\\\Run', 1),
                ('S9_disabled', 'registry_run', 'HKCU\\\\Run', 0),
                ('S10_disabled', 'registry_run', 'HKCU\\\\Run', 0);

             INSERT INTO services_snapshot (service_name, status) VALUES
                ('Svc1', 'running'),
                ('Svc2', 'running'),
                ('Svc3', 'running'),
                ('Svc4', 'stopped');

             INSERT INTO leftover_items (category, path, severity, size_bytes, resolved_at) VALUES
                ('files', 'C:\\\\Temp\\\\a', 'safe', 1024, NULL),
                ('files', 'C:\\\\Temp\\\\b', 'safe', 2048, NULL),
                ('registry', 'HKCU\\\\Software\\\\Orphan', 'warning', NULL, NULL),
                ('files', 'C:\\\\Temp\\\\cleaned', 'safe', 99999, '2026-12-15 00:00:00');

             INSERT INTO registry_issues (issue_type, registry_path, explanation, severity, resolved_at) VALUES
                ('broken_uninstall', 'HKLM\\\\Software\\\\A', 'Missing exe', 'safe', NULL),
                ('broken_uninstall', 'HKLM\\\\Software\\\\B', 'Missing exe', 'safe', NULL),
                ('dead_com', 'HKCR\\\\CLSID\\\\{1}', 'Missing dll', 'warning', NULL),
                ('invalid_font', 'HKLM\\\\Fonts\\\\X', 'Missing font', 'safe', NULL),
                ('broken_uninstall', 'HKLM\\\\Software\\\\Fixed', 'Fixed', 'safe', '2026-12-15 01:00:00');

             INSERT INTO action_log (action_type, target, success) VALUES
                ('scan', 'apps', 1),
                ('scan', 'leftovers', 1),
                ('export', 'reg1', 1),
                ('restore_point', 'Manual', 0),
                ('safety_settings', 'app_settings', 1);

             INSERT INTO registry_backups (registry_path, backup_file, reason) VALUES
                ('HKCU\\\\Software\\\\A', 'a.reg', 'pre-delete'),
                ('HKCU\\\\Software\\\\B', 'b.reg', 'manual');

             INSERT INTO scan_history (scan_type, completed_at, items_found, status) VALUES
                ('apps', '2026-12-15 10:00:00', 2, 'completed'),
                ('full', '2026-12-15 12:30:00', 7, 'completed'),
                ('registry', '2026-12-15 13:00:00', 0, 'running');",
        )
        .unwrap();

        let populated = build_dashboard_summary_with_metrics(&conn, metrics).unwrap();
        assert_eq!(populated.installed_app_count, 2);
        assert_eq!(populated.startup_item_count, 8);
        assert_eq!(populated.running_service_count, 3);
        assert_eq!(populated.leftover_item_count, 3);
        assert_eq!(populated.registry_issue_count, 4);
        assert_eq!(populated.reclaimable_bytes, 3072);
        assert_eq!(populated.action_log_count, 5);
        assert_eq!(populated.backup_count, 2);
        assert_eq!(
            populated.last_scan_at.as_deref(),
            Some("2026-12-15 12:30:00")
        );

        // Startup: 8 enabled -> 100 - (8 - 5) * 4 = 88
        // Privacy: 3 leftovers + 4 registry issues = 7 -> 100 - 7 * 2 = 86
        // Overall: (80 + 80 + 88 + 86) / 4 = 334 / 4 = 83
        assert_eq!(populated.health.storage_score, 80);
        assert_eq!(populated.health.memory_score, 80);
        assert_eq!(populated.health.startup_score, 88);
        assert_eq!(populated.health.privacy_score, 86);
        assert_eq!(populated.health.overall_score, 83);
    }

    #[test]
    fn collect_system_metrics_returns_valid_snapshot() {
        let metrics = collect_system_metrics();
        assert!(metrics.cpu_usage_percent.is_finite());
        assert!((0.0..=100.0).contains(&metrics.cpu_usage_percent));
        assert!(!metrics.collected_at.is_empty());
        assert!(metrics.used_memory_bytes <= metrics.total_memory_bytes);
    }
}
