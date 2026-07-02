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
