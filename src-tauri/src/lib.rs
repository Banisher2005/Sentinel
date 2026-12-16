pub mod commands;
pub mod db;
pub mod error;
pub mod logging;
pub mod safety;

use tauri::Manager;
use tracing_appender::non_blocking::WorkerGuard;

/// Holds resources that must live for the entire process lifetime.
/// Stored in Tauri's managed state so it isn't dropped (and, in the case
/// of the log guard, doesn't stop flushing) while the app is running.
struct AppLifetime {
    _log_guard: WorkerGuard,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let log_guard = logging::init_logging().expect("failed to initialize logging");

    tracing::info!("Sentinel starting up");

    let db_pool = db::init_pool().expect("failed to initialize database");

    tauri::Builder::default()
        .manage(db_pool)
        .manage(AppLifetime {
            _log_guard: log_guard,
        })
        .setup(|app| {
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                if let Err(err) = window_vibrancy::apply_acrylic(&window, Some((10, 10, 14, 185)))
                {
                    tracing::debug!(error = %err, "apply_acrylic unavailable, falling back to mica");
                    let _ = window_vibrancy::apply_mica(&window, Some(true));
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // System & Dashboard
            commands::system::get_system_metrics,
            commands::system::get_dashboard_summary,
            // Installed Apps
            commands::apps::scan_installed_apps,
            commands::apps::get_installed_apps,
            commands::apps::launch_app,
            commands::apps::modify_app,
            commands::apps::open_app_folder,
            commands::apps::open_app_registry,
            commands::apps::uninstall_app,
            commands::apps::advanced_uninstall_app,
            // Leftovers & Caches
            commands::leftovers::scan_leftovers,
            commands::leftovers::scan_leftovers_for_app,
            commands::leftovers::get_leftovers,
            commands::leftovers::delete_leftover_items,
            // Built-in Explorer & Disk Cleanup
            commands::explorer::get_explorer_roots,
            commands::explorer::list_directory,
            commands::explorer::calculate_folder_sizes,
            commands::explorer::search_directory,
            commands::explorer::open_in_native_explorer,
            commands::explorer::launch_file,
            commands::explorer::delete_explorer_paths,
            commands::explorer::scan_disk_cleanup,
            commands::explorer::clean_disk_targets,
            // Registry Inspector, Cleaner & Editor
            commands::registry::scan_registry_issues,
            commands::registry::get_registry_issues,
            commands::registry::fix_registry_issues,
            commands::registry::list_registry_hives,
            commands::registry::browse_registry_key,
            commands::registry::search_registry,
            commands::registry::set_registry_value,
            commands::registry::create_registry_key,
            commands::registry::delete_registry_value,
            commands::registry::delete_registry_key_cmd,
            commands::registry::export_registry_backup,
            commands::registry::list_registry_backups,
            commands::registry::open_regedit_at_path,
            // Startup Manager
            commands::startup::scan_startup_items,
            commands::startup::get_startup_items,
            commands::startup::toggle_startup_item,
            commands::startup::delete_startup_item,
            // Safety, Restore Points & Audit Logs
            commands::restore::create_restore_point_cmd,
            commands::restore::get_restore_points,
            commands::restore::get_action_logs,
            commands::restore::get_safety_settings,
            commands::restore::update_safety_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sentinel");
}

#[cfg(test)]
mod host_smoke_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn live_windows_read_only_host_smoke() {
        let tmp_dir =
            std::env::temp_dir().join(format!("sentinel_live_smoke_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let pool = db::init_pool_at(&tmp_dir.join("smoke.db")).expect("init smoke db");
        let mut conn = pool.get().expect("db conn");

        let t0 = Instant::now();
        let metrics = commands::system::collect_system_metrics();
        assert!(metrics.cpu_core_count > 0);
        assert!(metrics.total_memory_bytes > 0);
        assert!(!metrics.disks.is_empty());
        println!(
            "[smoke] metrics: {:.2}s, cpu_cores={}, disks={}",
            t0.elapsed().as_secs_f32(),
            metrics.cpu_core_count,
            metrics.disks.len()
        );

        let t1 = Instant::now();
        let apps = commands::apps::scan_installed_apps_with_sources(
            &conn,
            commands::apps::collect_all_system_apps,
        )
        .expect("scan_installed_apps");
        assert!(!apps.is_empty());
        let mut by_source = std::collections::BTreeMap::<String, usize>::new();
        for a in &apps {
            *by_source.entry(a.source.clone()).or_insert(0) += 1;
        }
        println!(
            "[smoke] apps: {:.2}s, total={}, by_source={:?}",
            t1.elapsed().as_secs_f32(),
            apps.len(),
            by_source
        );

        let t2 = Instant::now();
        let roots = commands::explorer::get_explorer_roots();
        assert!(!roots.drives.is_empty());
        let listing = commands::explorer::list_directory_sync(
            roots.drives[0].mount_point.clone(),
            false,
            false,
            None,
        )
        .expect("list root drive");
        assert!(!listing.entries.is_empty());
        let cleanup = commands::explorer::scan_disk_cleanup_sync(Some(true), Some(100))
            .expect("scan_disk_cleanup");
        println!(
            "[smoke] explorer+cleanup: {:.2}s, pins={}, root_entries={}, cleanup_categories={}",
            t2.elapsed().as_secs_f32(),
            roots.pins.len(),
            listing.entries.len(),
            cleanup.len()
        );

        let t3 = Instant::now();
        let leftovers = commands::leftovers::scan_leftovers_conn(&conn).expect("scan_leftovers");
        println!(
            "[smoke] leftovers: {:.2}s, count={}",
            t3.elapsed().as_secs_f32(),
            leftovers.len()
        );

        let t4 = Instant::now();
        let reg_issues =
            commands::registry::scan_registry_issues_with_conn(&mut conn).expect("scan_registry");
        let browse = commands::registry::browse_registry_key_raw(r"HKCU\Software")
            .expect("browse HKCU\\Software");
        assert!(!browse.subkeys.is_empty());
        println!(
            "[smoke] registry: {:.2}s, issues={}, hkcu_software_subkeys={}",
            t4.elapsed().as_secs_f32(),
            reg_issues.len(),
            browse.subkeys.len()
        );

        let t5 = Instant::now();
        let startup =
            commands::startup::scan_startup_items_with_conn(&mut conn).expect("scan_startup");
        println!(
            "[smoke] startup: {:.2}s, items={}",
            t5.elapsed().as_secs_f32(),
            startup.len()
        );

        let summary = commands::system::build_dashboard_summary_with_metrics(&conn, metrics)
            .expect("dashboard summary");
        println!(
            "[smoke] summary: health={}, apps={}, startup={}, leftovers={}, reg_issues={}, reclaimable_bytes={}",
            summary.health.overall_score,
            summary.installed_app_count,
            summary.startup_item_count,
            summary.leftover_item_count,
            summary.registry_issue_count,
            summary.reclaimable_bytes
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
