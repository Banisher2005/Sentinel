import { invoke } from "@tauri-apps/api/core";
import type {
  AdvancedUninstallOptions,
  AdvancedUninstallReport,
  DashboardSummary,
  DeleteLeftoversReport,
  InstalledApp,
  LeftoverItem,
  StartupItem,
  SystemMetrics,
} from "@/types/system";

/**
 * Central place for every Tauri command invocation used by the frontend.
 * Keeping these in one typed module means the React layer never calls
 * `invoke` directly, and command names only need to be updated in one
 * place if the Rust side changes.
 */
export const commands = {
  getSystemMetrics: () => invoke<SystemMetrics>("get_system_metrics"),
  getDashboardSummary: () => invoke<DashboardSummary>("get_dashboard_summary"),

  getInstalledApps: () => invoke<InstalledApp[]>("get_installed_apps"),
  scanInstalledApps: () => invoke<InstalledApp[]>("scan_installed_apps"),
  launchApp: (appId: number) => invoke<void>("launch_app", { appId }),
  openAppFolder: (appId: number) => invoke<void>("open_app_folder", { appId }),
  openAppRegistry: (appId: number) => invoke<void>("open_app_registry", { appId }),
  uninstallApp: (appId: number) => invoke<void>("uninstall_app", { appId }),
  advancedUninstallApp: (appId: number, options: AdvancedUninstallOptions) =>
    invoke<AdvancedUninstallReport>("advanced_uninstall_app", { appId, options }),
  createRestorePoint: (description: string) =>
    invoke<boolean>("create_restore_point_cmd", { description }),

  getLeftovers: () => invoke<LeftoverItem[]>("get_leftovers"),
  scanLeftovers: () => invoke<LeftoverItem[]>("scan_leftovers"),
  deleteLeftoverItems: (ids: number[]) =>
    invoke<DeleteLeftoversReport>("delete_leftover_items", { ids }),

  getStartupItems: () => invoke<StartupItem[]>("get_startup_items"),
  scanStartupItems: () => invoke<StartupItem[]>("scan_startup_items"),
  toggleStartupItem: (id: number) => invoke<StartupItem>("toggle_startup_item", { id }),
  deleteStartupItem: (id: number) => invoke<void>("delete_startup_item", { id }),
};

export class CommandError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CommandError";
  }
}
