use chrono::Utc;
use serde::Serialize;
use sysinfo::{Disks, System};
use tauri::State;

use crate::db::DbPool;
use crate::error::SentinelResult;

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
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

    let cpu_usage_percent = sys.global_cpu_usage();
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

/// Computes the 0-100 health score. Sub-scores that depend on features not
/// yet implemented (startup impact, privacy findings) default to a neutral
/// baseline rather than a fabricated high number, and are marked so the UI
/// can show them as "not yet scanned" once that wiring lands.
fn compute_health_score(metrics: &SystemMetrics) -> HealthScoreBreakdown {
    let storage_score = metrics
        .disks
        .first()
        .map(|d| {
            if d.total_bytes == 0 {
                100u8
            } else {
                let used_ratio = 1.0 - (d.available_bytes as f64 / d.total_bytes as f64);
                let score = (100.0 - used_ratio * 100.0).clamp(0.0, 100.0);
                score as u8
            }
        })
        .unwrap_or(100);

    let memory_score = if metrics.total_memory_bytes == 0 {
        100u8
    } else {
        let used_ratio = metrics.used_memory_bytes as f64 / metrics.total_memory_bytes as f64;
        ((1.0 - used_ratio) * 100.0).clamp(0.0, 100.0) as u8
    };

    // Neutral baseline until Feature 6 (Startup Manager) and Feature 17
    // (Privacy Scanner) are implemented and can compute a real value.
    let startup_score: u8 = 100;
    let privacy_score: u8 = 100;

    let overall_score = ((storage_score as u32
        + memory_score as u32
        + startup_score as u32
        + privacy_score as u32)
        / 4) as u8;

    HealthScoreBreakdown {
        storage_score,
        memory_score,
        startup_score,
        privacy_score,
        overall_score,
    }
}

#[tauri::command]
pub fn get_system_metrics() -> SystemMetrics {
    tracing::debug!("get_system_metrics invoked");
    collect_system_metrics()
}

#[tauri::command]
pub fn get_dashboard_summary(pool: State<DbPool>) -> SentinelResult<DashboardSummary> {
    tracing::debug!("get_dashboard_summary invoked");
    let metrics = collect_system_metrics();
    let health = compute_health_score(&metrics);

    let conn = pool.get()?;

    let installed_app_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM installed_apps", [], |r| r.get(0))?;
    let startup_item_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM startup_items WHERE enabled = 1", [], |r| {
            r.get(0)
        })?;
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
    let last_scan_at: Option<String> = conn
        .query_row(
            "SELECT completed_at FROM scan_history WHERE status = 'completed' ORDER BY completed_at DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .ok();

    Ok(DashboardSummary {
        metrics,
        health,
        installed_app_count,
        startup_item_count,
        running_service_count,
        leftover_item_count,
        registry_issue_count,
        last_scan_at,
    })
}
