import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SafetyLogs } from "@/pages/SafetyLogs";
import { setNerdMode } from "@/lib/nerd-mode";
import { commands } from "@/lib/tauri";
import type {
  ActionLogEntry,
  RegistryBackupEntry,
  SafetySettings,
  SystemRestorePoint,
} from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getRestorePoints: vi.fn(),
    createRestorePoint: vi.fn(),
    getSafetySettings: vi.fn(),
    updateSafetySettings: vi.fn(),
    listRegistryBackups: vi.fn(),
    getActionLogs: vi.fn(),
  },
}));

const mockGetRestorePoints = vi.mocked(commands.getRestorePoints);
const mockCreateRestorePoint = vi.mocked(commands.createRestorePoint);
const mockGetSafetySettings = vi.mocked(commands.getSafetySettings);
const mockUpdateSafetySettings = vi.mocked(commands.updateSafetySettings);
const mockListRegistryBackups = vi.mocked(commands.listRegistryBackups);
const mockGetActionLogs = vi.mocked(commands.getActionLogs);

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderSafetyLogs() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/safety"]}>
        <SafetyLogs />
        <LocationDisplay />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const DEFAULT_SETTINGS: SafetySettings = {
  use_recycle_bin: true,
  auto_reg_backup: true,
  dry_run_mode: false,
};

const SAMPLE_RESTORE_POINTS: SystemRestorePoint[] = [
  {
    sequence_number: 142,
    description: "Before Sentinel cleanup",
    creation_time: "2026-03-15T08:15:00Z",
    restore_point_type: "MODIFY_SETTINGS",
  },
];

const SAMPLE_BACKUPS: RegistryBackupEntry[] = [
  {
    id: 1,
    registry_path: "HKCU\\Software\\OldApp",
    backup_file: "C:\\Users\\tanu\\AppData\\Roaming\\Sentinel\\backups\\oldapp_20260315.reg",
    reason: "Orphaned uninstall key",
    created_at: "2026-03-15T08:20:00Z",
  },
];

const SAMPLE_LOGS: ActionLogEntry[] = [
  {
    id: 10,
    action_type: "registry_backup",
    target: "HKCU\\Software\\OldApp",
    success: true,
    detail: "Exported .reg snapshot",
    occurred_at: "2026-03-15T08:20:00Z",
  },
  {
    id: 11,
    action_type: "delete_leftover",
    target: "C:\\ProgramData\\OldApp\\cache.bin",
    success: false,
    detail: "Access is denied",
    occurred_at: "2026-03-15T08:22:00Z",
  },
  {
    id: 12,
    action_type: "create_restore_point",
    target: "Before Sentinel cleanup",
    success: true,
    detail: "Checkpoint created",
    occurred_at: "2026-03-15T08:15:00Z",
  },
];

describe("SafetyLogs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setNerdMode(false);
    mockGetSafetySettings.mockResolvedValue(DEFAULT_SETTINGS);
    mockGetRestorePoints.mockResolvedValue(SAMPLE_RESTORE_POINTS);
    mockListRegistryBackups.mockResolvedValue(SAMPLE_BACKUPS);
    mockGetActionLogs.mockResolvedValue(SAMPLE_LOGS);
  });

  it("renders plain-English defaults and reveals technical labels and paths when For Nerds is toggled ON", async () => {
    const { container } = renderSafetyLogs();

    // Plain-English header and section titles by default
    expect(await screen.findByText("Backups & Safety")).toBeInTheDocument();
    expect(screen.getByText("Safety Rules")).toBeInTheDocument();
    expect(screen.getByText("Windows Restore Points")).toBeInTheDocument();
    expect(screen.getByText("Saved Settings Backups")).toBeInTheDocument();
    expect(screen.getByText("Recent Activity")).toBeInTheDocument();

    // Plain-English guardrail switches
    const recycleSwitch = await screen.findByRole("switch", {
      name: "Send deleted files to Recycle Bin",
    });
    const backupSwitch = screen.getByRole("switch", {
      name: "Back up Windows settings before changes",
    });
    const previewSwitch = screen.getByRole("switch", {
      name: "Preview changes before deleting (no real changes)",
    });

    expect(recycleSwitch).toHaveAttribute("aria-checked", "true");
    expect(backupSwitch).toHaveAttribute("aria-checked", "true");
    expect(previewSwitch).toHaveAttribute("aria-checked", "false");

    // Restore point list & backup reason & activity details shown in Simple Mode
    expect(await screen.findByText("#142")).toBeInTheDocument();
    expect(screen.queryByText("MODIFY_SETTINGS")).not.toBeInTheDocument();
    expect(await screen.findByText("Orphaned uninstall key")).toBeInTheDocument();
    expect(
      screen.queryByText("C:\\Users\\tanu\\AppData\\Roaming\\Sentinel\\backups\\oldapp_20260315.reg")
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View Setting" })).toBeInTheDocument();
    expect(await screen.findByText("Exported .reg snapshot")).toBeInTheDocument();
    expect(screen.getByText("Access is denied")).toBeInTheDocument();
    expect(screen.getAllByText("OK")).toHaveLength(2);
    expect(screen.getByText("Failed")).toBeInTheDocument();

    // Toggle "For Nerds" ON -> technical header, sections, switches, and CodeMark paths appear
    const nerdSwitch = screen.getByRole("switch", { name: /For Nerds/i });
    expect(nerdSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(nerdSwitch);
    expect(nerdSwitch).toHaveAttribute("aria-checked", "true");

    expect(screen.getByText("Safety & Logs")).toBeInTheDocument();
    expect(screen.getByText("Safety Guardrails")).toBeInTheDocument();
    expect(screen.getByText("System Restore Points")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: ".reg Backup Vault" })).toBeInTheDocument();
    expect(screen.getByText("Audit Trail")).toBeInTheDocument();

    expect(
      screen.getByRole("switch", { name: "Use Windows Recycle Bin by default" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Auto-backup registry keys (.reg) before edit/delete" })
    ).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Dry-Run simulation mode" })).toBeInTheDocument();

    expect(screen.getByText("MODIFY_SETTINGS")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inspect Key" })).toBeInTheDocument();

    // CodeMark elements for registry keys, backup paths, and audit targets
    const codeMarks = Array.from(container.querySelectorAll("code.code-mark")).map(
      (node) => node.textContent
    );
    expect(codeMarks).toContain("HKCU\\Software\\OldApp");
    expect(codeMarks).toContain(
      "C:\\Users\\tanu\\AppData\\Roaming\\Sentinel\\backups\\oldapp_20260315.reg"
    );
    expect(codeMarks).toContain("C:\\ProgramData\\OldApp\\cache.bin");
  });

  it("enforces Obsidian + Restrained Amber responsive layout, single-button discipline, hero zero KPIs, and single-line controls in both modes", async () => {
    mockGetRestorePoints.mockResolvedValue([]);
    mockListRegistryBackups.mockResolvedValue([]);
    mockGetActionLogs.mockResolvedValue([]);

    const { container } = renderSafetyLogs();

    await screen.findByText("Backups & Safety");

    // Strictly ONE Refresh button in header and ONE Create Restore Point button
    expect(screen.getAllByRole("button", { name: "Refresh" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Create Restore Point" })).toHaveLength(1);

    // ScrollGlassHeader urgent copy & tag pill (Simple Mode)
    expect(screen.getByText("Protected")).toBeInTheDocument();
    expect(
      screen.getByText(/Protect your PC first — Create a restore point/i)
    ).toBeInTheDocument();

    // Toggle For Nerds ON and verify technical header copy & tag
    fireEvent.click(screen.getByRole("switch", { name: /For Nerds/i }));
    expect(screen.getByText("Safety & Logs")).toBeInTheDocument();
    expect(screen.getByText("Guarded")).toBeInTheDocument();
    expect(
      screen.getByText(/Protect system first — Create a restore point/i)
    ).toBeInTheDocument();

    // Hero zeroes use .num-hero
    const heroZeroes = Array.from(container.querySelectorAll(".num-hero")).filter(
      (el) => el.textContent === "0"
    );
    expect(heroZeroes.length).toBeGreaterThanOrEqual(3);

    // Every button/switch has whitespace-nowrap, shrink-0, and focus ring
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.className).toContain("whitespace-nowrap");
      expect(button.className).toContain("shrink-0");
      expect(button.className).toContain("focus-visible:ring-2");
      expect(button.className).toContain("focus-visible:ring-ring");
    }

    // No tables, no overflow-x-auto, no thin/small text, no divide-y, no gradients
    expect(container.querySelector("table")).toBeNull();
    expect(container.innerHTML).not.toMatch(
      /overflow-x-auto|text-\[10px\]|text-\[11px\]|font-light|divide-y|bg-gradient-/
    );
  });

  it("toggles safety guardrails via updateSafetySettings and surfaces preview/dry-run banner", async () => {
    mockUpdateSafetySettings.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      dry_run_mode: true,
    });

    renderSafetyLogs();

    const previewSwitch = await screen.findByRole("switch", {
      name: "Preview changes before deleting (no real changes)",
    });
    fireEvent.click(previewSwitch);

    await waitFor(() => {
      expect(mockUpdateSafetySettings).toHaveBeenCalledWith({
        use_recycle_bin: true,
        auto_reg_backup: true,
        dry_run_mode: true,
      });
    });

    expect(await screen.findByText(/Preview Mode is active/i)).toBeInTheDocument();
    expect(previewSwitch).toHaveAttribute("aria-checked", "true");

    // Toggle For Nerds ON -> banner and switch show Dry-Run wording
    fireEvent.click(screen.getByRole("switch", { name: /For Nerds/i }));
    expect(screen.getByText(/Dry-Run Simulation Mode is active/i)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Dry-Run simulation mode" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("creates a restore point and handles non-confirmed (false) creation gracefully", async () => {
    mockCreateRestorePoint.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    renderSafetyLogs();

    const input = await screen.findByLabelText("Restore point description");
    const createBtn = screen.getByRole("button", { name: "Create Restore Point" });
    expect(createBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: "Pre-cleanup snapshot" } });
    expect(createBtn).toBeEnabled();
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(mockCreateRestorePoint).toHaveBeenCalledWith("Pre-cleanup snapshot");
    });
    expect(
      await screen.findByText('System restore point "Pre-cleanup snapshot" created successfully.')
    ).toBeInTheDocument();

    // Second attempt returns false (e.g. non-admin or 24h throttle)
    fireEvent.change(input, { target: { value: "Second snapshot" } });
    fireEvent.click(createBtn);

    expect(
      await screen.findByText(/Windows did not confirm restore point creation/i)
    ).toBeInTheDocument();
  });

  it("handles empty and non-admin restore point responses cleanly", async () => {
    mockGetRestorePoints
      .mockRejectedValueOnce(new Error("Access denied: requires elevation"))
      .mockResolvedValueOnce([]);

    renderSafetyLogs();

    expect(
      await screen.findByText(/Could not load Windows Restore Points/i)
    ).toBeInTheDocument();
    expect(screen.getByText("Access denied: requires elevation")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByText(/No Windows restore points found yet/i)
    ).toBeInTheDocument();
  });

  it("navigates to Registry Editor when clicking View Setting in Saved Settings Backups", async () => {
    renderSafetyLogs();

    const viewBtn = await screen.findByRole("button", { name: "View Setting" });
    fireEvent.click(viewBtn);

    expect(screen.getByTestId("location")).toHaveTextContent(
      "/registry?path=HKCU%5CSoftware%5COldApp&tab=editor"
    );
  });

  it("filters audit trail by action type and search query", async () => {
    renderSafetyLogs();

    await screen.findByText("Exported .reg snapshot");

    const actionSelect = screen.getByLabelText("Filter by action type");
    fireEvent.change(actionSelect, { target: { value: "delete_leftover" } });

    expect(screen.getByText("Access is denied")).toBeInTheDocument();
    expect(screen.queryByText("Exported .reg snapshot")).not.toBeInTheDocument();

    // Reset action filter and search by text
    fireEvent.change(actionSelect, { target: { value: "all" } });
    const searchInput = screen.getByLabelText("Search audit logs");
    fireEvent.change(searchInput, { target: { value: "Checkpoint" } });

    expect(screen.getByText("Checkpoint created")).toBeInTheDocument();
    expect(screen.queryByText("Access is denied")).not.toBeInTheDocument();

    // Empty search results + Clear filters
    fireEvent.change(searchInput, { target: { value: "nonexistent-target-xyz" } });
    expect(screen.getByText("No activity entries match the active filters.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Exported .reg snapshot")).toBeInTheDocument();
    expect(screen.getByText("Access is denied")).toBeInTheDocument();
  });
});
