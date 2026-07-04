export interface DiskInfo {
  mount_point: string;
  volume_name: string;
  file_system: string;
  total_bytes: number;
  available_bytes: number;
  is_removable: boolean;
}

export interface SystemMetrics {
  cpu_usage_percent: number;
  cpu_brand: string;
  cpu_core_count: number;
  total_memory_bytes: number;
  used_memory_bytes: number;
  total_swap_bytes: number;
  used_swap_bytes: number;
  disks: DiskInfo[];
  os_name: string;
  os_version: string;
  kernel_version: string;
  host_name: string;
  uptime_seconds: number;
  collected_at: string;
}

export interface HealthScoreBreakdown {
  storage_score: number;
  memory_score: number;
  startup_score: number;
  privacy_score: number;
  overall_score: number;
}

export interface InstalledApp {
  id: number;
  name: string;
  version: string | null;
  publisher: string | null;
  install_date: string | null;
  install_size_bytes: number | null;
  architecture: string | null;
  install_path: string | null;
  registry_path: string;
  executable_path: string | null;
  uninstall_string: string | null;
  quiet_uninstall_string: string | null;
  icon_path: string | null;
  source: string;
  is_system_component: boolean;
  first_seen_at: string;
  last_seen_at: string;
}

export type UninstallMode = "normal" | "silent" | "force";

export interface AdvancedUninstallOptions {
  mode: UninstallMode;
  create_restore_point: boolean;
  remove_leftovers: boolean;
}

export interface AdvancedUninstallReport {
  app_name: string;
  restore_point_requested: boolean;
  restore_point_created: boolean;
  uninstaller_command: string | null;
  uninstaller_ran: boolean;
  uninstaller_success: boolean;
  used_silent_heuristic: boolean;
  registry_key_removed: boolean;
  install_folder_removed: boolean;
  warnings: string[];
}

export interface LeftoverItem {
  id: number;
  related_app_id: number | null;
  category: string;
  path: string;
  severity: "safe" | "warning" | "critical";
  size_bytes: number | null;
  discovered_at: string;
}

export interface DeleteLeftoversReport {
  deleted: number;
  failed: string[];
}

export interface StartupItem {
  id: number;
  name: string;
  command: string | null;
  location_type: "registry_run" | "run_once" | "startup_folder" | "service";
  location_path: string;
  enabled: boolean;
  impact_score: number | null;
  last_seen_at: string;
}

export interface DashboardSummary {
  metrics: SystemMetrics;
  health: HealthScoreBreakdown;
  installed_app_count: number;
  startup_item_count: number;
  running_service_count: number;
  leftover_item_count: number;
  registry_issue_count: number;
  last_scan_at: string | null;
}
