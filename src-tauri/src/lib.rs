pub mod commands;
pub mod db;
pub mod error;
pub mod logging;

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
        .invoke_handler(tauri::generate_handler![
            commands::system::get_system_metrics,
            commands::system::get_dashboard_summary,
            commands::apps::scan_installed_apps,
            commands::apps::get_installed_apps,
            commands::apps::launch_app,
            commands::apps::open_app_folder,
            commands::apps::open_app_registry,
            commands::apps::uninstall_app,
            commands::apps::advanced_uninstall_app,
            commands::restore::create_restore_point_cmd,
            commands::leftovers::scan_leftovers,
            commands::leftovers::get_leftovers,
            commands::leftovers::delete_leftover_items,
            commands::startup::scan_startup_items,
            commands::startup::get_startup_items,
            commands::startup::toggle_startup_item,
            commands::startup::delete_startup_item,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sentinel");
}
