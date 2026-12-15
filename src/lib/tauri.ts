import { invoke } from "@tauri-apps/api/core";
import type {
  ActionLogEntry,
  AdvancedUninstallOptions,
  AdvancedUninstallReport,
  CleanupCategory,
  DashboardSummary,
  DeleteLeftoversReport,
  DirectoryListing,
  ExplorerDeleteReport,
  ExplorerRoots,
  FolderSizeResult,
  FsEntry,
  InstalledApp,
  LeftoverItem,
  RegistryBackupEntry,
  RegistryBrowseResult,
  RegistryCleanReport,
  RegistryIssue,
  RegistrySearchHit,
  SafetySettings,
  StartupItem,
  SystemMetrics,
  SystemRestorePoint,
} from "@/types/system";

/**
 * Central place for every Tauri command invocation used by the frontend.
 * Keeping these in one typed module means the React layer never calls
 * `invoke` directly, and command names only need to be updated in one
 * place if the Rust side changes.
 */
export const commands = {
  // Dashboard & System Metrics
  getSystemMetrics: () => invoke<SystemMetrics>("get_system_metrics"),
  getDashboardSummary: () => invoke<DashboardSummary>("get_dashboard_summary"),

  // Installed Applications
  getInstalledApps: () => invoke<InstalledApp[]>("get_installed_apps"),
  scanInstalledApps: () => invoke<InstalledApp[]>("scan_installed_apps"),
  launchApp: (appId: number) => invoke<void>("launch_app", { appId }),
  modifyApp: (appId: number) => invoke<void>("modify_app", { appId }),
  openAppFolder: (appId: number) => invoke<void>("open_app_folder", { appId }),
  openAppRegistry: (appId: number) => invoke<void>("open_app_registry", { appId }),
  uninstallApp: (appId: number) => invoke<void>("uninstall_app", { appId }),
  advancedUninstallApp: (appId: number, options: AdvancedUninstallOptions) =>
    invoke<AdvancedUninstallReport>("advanced_uninstall_app", { appId, options }),

  // Leftovers & Caches
  getLeftovers: () => invoke<LeftoverItem[]>("get_leftovers"),
  scanLeftovers: () => invoke<LeftoverItem[]>("scan_leftovers"),
  scanLeftoversForApp: (
    appName: string,
    publisher: string | null,
    installPath: string | null
  ) =>
    invoke<LeftoverItem[]>("scan_leftovers_for_app", {
      appName,
      publisher,
      installPath,
    }),
  deleteLeftoverItems: (
    ids: number[],
    useRecycleBin?: boolean,
    dryRun?: boolean
  ) =>
    invoke<DeleteLeftoversReport>("delete_leftover_items", {
      ids,
      useRecycleBin,
      dryRun,
    }),

  // Built-in Explorer & Disk Cleanup
  getExplorerRoots: () => invoke<ExplorerRoots>("get_explorer_roots"),
  listDirectory: (
    path: string,
    showHidden: boolean,
    calculateDirSizes: boolean,
    query?: string | null
  ) =>
    invoke<DirectoryListing>("list_directory", {
      path,
      showHidden,
      calculateDirSizes,
      query: query ?? null,
    }),
  calculateFolderSizes: (paths: string[]) =>
    invoke<FolderSizeResult[]>("calculate_folder_sizes", { paths }),
  searchDirectory: (rootPath: string, query: string, maxResults?: number | null) =>
    invoke<FsEntry[]>("search_directory", {
      rootPath,
      query,
      maxResults: maxResults ?? null,
    }),
  openInNativeExplorer: (path: string) =>
    invoke<void>("open_in_native_explorer", { path }),
  launchFile: (path: string) => invoke<void>("launch_file", { path }),
  deleteExplorerPaths: (
    paths: string[],
    useRecycleBin?: boolean,
    dryRun?: boolean
  ) =>
    invoke<ExplorerDeleteReport>("delete_explorer_paths", {
      paths,
      useRecycleBin,
      dryRun,
    }),
  scanDiskCleanup: (includeDevCaches?: boolean, minLargeFileMb?: number | null) =>
    invoke<CleanupCategory[]>("scan_disk_cleanup", {
      includeDevCaches: includeDevCaches ?? false,
      minLargeFileMb: minLargeFileMb ?? null,
    }),
  cleanDiskTargets: (
    paths: string[],
    useRecycleBin?: boolean,
    dryRun?: boolean
  ) =>
    invoke<ExplorerDeleteReport>("clean_disk_targets", {
      paths,
      useRecycleBin,
      dryRun,
    }),

  // Registry Cleaner, Explorer & Editor
  scanRegistryIssues: () => invoke<RegistryIssue[]>("scan_registry_issues"),
  getRegistryIssues: () => invoke<RegistryIssue[]>("get_registry_issues"),
  fixRegistryIssues: (ids: number[], dryRun?: boolean) =>
    invoke<RegistryCleanReport>("fix_registry_issues", { ids, dryRun }),
  listRegistryHives: () => invoke<string[]>("list_registry_hives"),
  browseRegistryKey: (path: string) =>
    invoke<RegistryBrowseResult>("browse_registry_key", { path }),
  searchRegistry: (rootPath: string, query: string, maxResults?: number | null) =>
    invoke<RegistrySearchHit[]>("search_registry", {
      rootPath,
      query,
      maxResults: maxResults ?? null,
    }),
  setRegistryValue: (
    path: string,
    name: string,
    valueType: string,
    data: string
  ) =>
    invoke<RegistryBackupEntry | null>("set_registry_value", {
      path,
      name,
      valueType,
      data,
    }),
  createRegistryKey: (parentPath: string, subkeyName: string) =>
    invoke<void>("create_registry_key", { parentPath, subkeyName }),
  deleteRegistryValue: (path: string, name: string) =>
    invoke<RegistryBackupEntry | null>("delete_registry_value", { path, name }),
  deleteRegistryKey: (path: string) =>
    invoke<RegistryBackupEntry | null>("delete_registry_key_cmd", { path }),
  exportRegistryBackup: (
    path: string,
    destPath?: string | null,
    reason?: string | null
  ) =>
    invoke<RegistryBackupEntry>("export_registry_backup", {
      path,
      destPath: destPath ?? null,
      reason: reason ?? null,
    }),
  listRegistryBackups: () =>
    invoke<RegistryBackupEntry[]>("list_registry_backups"),
  openRegeditAtPath: (path: string) =>
    invoke<void>("open_regedit_at_path", { path }),

  // Startup Manager
  getStartupItems: () => invoke<StartupItem[]>("get_startup_items"),
  scanStartupItems: () => invoke<StartupItem[]>("scan_startup_items"),
  toggleStartupItem: (id: number) =>
    invoke<StartupItem>("toggle_startup_item", { id }),
  deleteStartupItem: (id: number) => invoke<void>("delete_startup_item", { id }),

  // Safety, Restore Points & Audit Logs
  createRestorePoint: (description: string) =>
    invoke<boolean>("create_restore_point_cmd", { description }),
  getRestorePoints: () => invoke<SystemRestorePoint[]>("get_restore_points"),
  getActionLogs: (limit?: number | null) =>
    invoke<ActionLogEntry[]>("get_action_logs", { limit: limit ?? null }),
  getSafetySettings: () => invoke<SafetySettings>("get_safety_settings"),
  updateSafetySettings: (settings: SafetySettings) =>
    invoke<SafetySettings>("update_safety_settings", { settings }),
};

export class CommandError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CommandError";
  }
}
