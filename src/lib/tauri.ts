import { invoke } from "@tauri-apps/api/core";
import type { DashboardSummary, SystemMetrics } from "@/types/system";

/**
 * Central place for every Tauri command invocation used by the frontend.
 * Keeping these in one typed module means the React layer never calls
 * `invoke` directly, and command names only need to be updated in one
 * place if the Rust side changes.
 */
export const commands = {
  getSystemMetrics: () => invoke<SystemMetrics>("get_system_metrics"),
  getDashboardSummary: () => invoke<DashboardSummary>("get_dashboard_summary"),
};

export class CommandError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CommandError";
  }
}
