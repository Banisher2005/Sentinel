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
  modify_path: string | null;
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
  use_recycle_bin?: boolean;
  dry_run?: boolean;
  scan_leftovers_after?: boolean;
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
  registry_backup_file: string | null;
  leftovers_detected: number;
  dry_run: boolean;
  warnings: string[];
}

export interface LeftoverItem {
  id: number;
  related_app_id: number | null;
  category: string;
  path: string;
  severity: "safe" | "warning" | "critical";
  size_bytes: number | null;
  detail: string | null;
  discovered_at: string;
}

export interface DeleteLeftoversReport {
  deleted: number;
  failed: string[];
  backup_files: string[];
  moved_to_recycle_bin: boolean;
  dry_run: boolean;
}

export interface StartupItem {
  id: number;
  name: string;
  command: string | null;
  location_type: "registry_run" | "run_once" | "startup_folder" | "scheduled_task" | "service";
  location_path: string;
  enabled: boolean;
  impact_score: number | null;
  last_seen_at: string;
}

export interface QuickPin {
  label: string;
  path: string;
  kind: string;
}

export interface ExplorerRoots {
  drives: DiskInfo[];
  pins: QuickPin[];
}

export interface FsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_hidden: boolean;
  is_system: boolean;
  size_bytes: number;
  size_calculated: boolean;
  modified_at: string | null;
  extension: string | null;
  item_count: number | null;
}

export interface DirectoryListing {
  current_path: string;
  parent_path: string | null;
  entries: FsEntry[];
  total_size_bytes: number;
  truncated: boolean;
}

export interface FolderSizeResult {
  path: string;
  size_bytes: number;
  truncated: boolean;
}

export interface CleanupTarget {
  path: string;
  name: string;
  category_id: string;
  size_bytes: number;
  modified_at: string | null;
  is_dir: boolean;
  safety_level: "safe" | "caution";
}

export interface CleanupCategory {
  id: string;
  label: string;
  description: string;
  total_bytes: number;
  item_count: number;
  safety_level: "safe" | "caution";
  items: CleanupTarget[];
}

export interface ExplorerDeleteReport {
  deleted: number;
  freed_bytes: number;
  failed: string[];
  moved_to_recycle_bin: boolean;
  dry_run: boolean;
}

export interface RegistryIssue {
  id: number;
  issue_type: string;
  registry_path: string;
  explanation: string;
  severity: "safe" | "warning" | "critical";
  discovered_at: string;
}

export interface RegistryCleanReport {
  fixed: number;
  failed: string[];
  backup_files: string[];
  dry_run: boolean;
}

export interface RegistryValueEntry {
  name: string;
  value_type: string;
  data: string;
  raw_size: number;
}

export interface RegistryBrowseResult {
  path: string;
  hive: string;
  subkeys: string[];
  values: RegistryValueEntry[];
  is_protected: boolean;
}

export interface RegistrySearchHit {
  registry_path: string;
  value_name: string | null;
  value_data: string | null;
  match_kind: "key" | "value_name" | "value_data";
}

export interface RegistryBackupEntry {
  id: number;
  registry_path: string;
  backup_file: string;
  reason: string;
  created_at: string;
}

export interface ActionLogEntry {
  id: number;
  action_type: string;
  target: string;
  success: boolean;
  detail: string | null;
  occurred_at: string;
}

export interface SafetySettings {
  use_recycle_bin: boolean;
  auto_reg_backup: boolean;
  dry_run_mode: boolean;
}

export interface SystemRestorePoint {
  sequence_number: number;
  description: string;
  creation_time: string;
  restore_point_type: string;
}

export interface DashboardSummary {
  metrics: SystemMetrics;
  health: HealthScoreBreakdown;
  installed_app_count: number;
  startup_item_count: number;
  running_service_count: number;
  leftover_item_count: number;
  registry_issue_count: number;
  reclaimable_bytes: number;
  action_log_count: number;
  backup_count: number;
  last_scan_at: string | null;
}
