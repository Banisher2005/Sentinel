import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { Leftovers, stripRegistryPathMetadata } from "@/pages/Leftovers";
import { Startup, resolveStartupExplorerPath } from "@/pages/Startup";
import { commands } from "@/lib/tauri";
import type { DeleteLeftoversReport, LeftoverItem, StartupItem } from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getLeftovers: vi.fn(),
    scanLeftovers: vi.fn(),
    scanLeftoversForApp: vi.fn(),
    deleteLeftoverItems: vi.fn(),
    getStartupItems: vi.fn(),
    scanStartupItems: vi.fn(),
    toggleStartupItem: vi.fn(),
    deleteStartupItem: vi.fn(),
  },
}));

const mockedCommands = vi.mocked(commands);

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{`${loc.pathname}${loc.search}`}</div>;
}

function renderWithProviders(initialEntries: string[], ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route path="/leftovers" element={ui} />
          <Route path="/startup" element={ui} />
          <Route path="/explorer" element={<LocationProbe />} />
          <Route path="/registry" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const SAMPLE_LEFTOVERS: LeftoverItem[] = [
  {
    id: 1,
    related_app_id: null,
    category: "files",
    path: "C:\\Users\\tanu\\AppData\\Local\\OldApp",
    severity: "safe",
    size_bytes: 5_242_880,
    detail: "Orphaned cache folder from uninstalled OldApp",
    discovered_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 2,
    related_app_id: null,
    category: "registry",
    path: "HKLM\\SOFTWARE\\WOW6432Node\\OldApp (x86)\\Config [Value: InstallDir]",
    severity: "warning",
    size_bytes: null,
    detail: "Dangling registry configuration value",
    discovered_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 3,
    related_app_id: null,
    category: "service",
    path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc (image: C:\\Program Files (x86)\\OldApp\\svc.exe)",
    severity: "critical",
    size_bytes: null,
    detail: "Orphaned Windows service binary missing on disk",
    discovered_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 4,
    related_app_id: null,
    category: "scheduled_task",
    path: "\\OldApp\\UpdaterTask",
    severity: "safe",
    size_bytes: 0,
    detail: "Orphaned scheduled task targeting missing executable",
    discovered_at: "2026-12-15T10:00:00Z",
  },
];

const SAMPLE_STARTUP_ITEMS: StartupItem[] = [
  {
    id: 10,
    name: "Discord",
    command: "\"C:\\Program Files\\Discord\\Update.exe\" --processStart Discord.exe",
    location_type: "registry_run",
    location_path: "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run",
    enabled: true,
    impact_score: 82,
    last_seen_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 11,
    name: "VendorCleanupOnce",
    command: "C:\\Program Files (x86)\\Vendor\\cleanup.exe /silent",
    location_type: "run_once",
    location_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce",
    enabled: true,
    impact_score: 50,
    last_seen_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 12,
    name: "QuickNote",
    command: "C:\\Users\\tanu\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\QuickNote.lnk.sentinel_disabled",
    location_type: "startup_folder",
    location_path: "C:\\Users\\tanu\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup",
    enabled: false,
    impact_score: 20,
    last_seen_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 13,
    name: "TelemetryTask",
    command: "C:\\Tools\\My Tool\\telemetry.exe --bg",
    location_type: "scheduled_task",
    location_path: "\\Vendor\\TelemetryTask",
    enabled: true,
    impact_score: 35,
    last_seen_at: "2026-12-15T10:00:00Z",
  },
  {
    id: 14,
    name: "UpdaterService",
    command: "svchost.exe -k netsvcs",
    location_type: "service",
    location_path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\UpdaterService",
    enabled: true,
    impact_score: 70,
    last_seen_at: "2026-12-15T10:00:00Z",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Helper functions", () => {
  it("stripRegistryPathMetadata strips image and Value suffixes while keeping (x86)", () => {
    expect(
      stripRegistryPathMetadata(
        "HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc (image: C:\\Program Files (x86)\\OldApp\\svc.exe)"
      )
    ).toBe("HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc");

    expect(
      stripRegistryPathMetadata(
        "HKLM\\SOFTWARE\\WOW6432Node\\OldApp (x86)\\Config [Value: InstallDir]"
      )
    ).toBe("HKLM\\SOFTWARE\\WOW6432Node\\OldApp (x86)\\Config");
  });

  it("resolveStartupExplorerPath extracts parent directories for quoted, unquoted, and disabled paths", () => {
    expect(resolveStartupExplorerPath(SAMPLE_STARTUP_ITEMS[0])).toBe("C:\\Program Files\\Discord");
    expect(resolveStartupExplorerPath(SAMPLE_STARTUP_ITEMS[1])).toBe("C:\\Program Files (x86)\\Vendor");
    expect(resolveStartupExplorerPath(SAMPLE_STARTUP_ITEMS[2])).toBe(
      "C:\\Users\\tanu\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup"
    );
    expect(resolveStartupExplorerPath(SAMPLE_STARTUP_ITEMS[3])).toBe("C:\\Tools\\My Tool");
    expect(resolveStartupExplorerPath(SAMPLE_STARTUP_ITEMS[4])).toBeNull();
  });
});

describe("Leftovers Page", () => {
  it("renders real coverage summary, leftover cards, sizes, and detail text", async () => {
    mockedCommands.getLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);

    renderWithProviders(["/leftovers"], <Leftovers />);

    expect(await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).toBeInTheDocument();
    expect(screen.queryByText(/not yet implemented/i)).not.toBeInTheDocument();

    for (const label of [
      "Files & Folders",
      "Temp Caches",
      "Broken Shortcuts",
      "Registry Keys",
      "Orphaned Services",
      "Scheduled Tasks",
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }

    expect(screen.getByText("5.0 MB")).toBeInTheDocument();
    expect(screen.getByText("Orphaned cache folder from uninstalled OldApp")).toBeInTheDocument();
    expect(screen.getByText("Orphaned Windows service binary missing on disk")).toBeInTheDocument();
  });

  it("filters by category, severity, and search query", async () => {
    mockedCommands.getLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);

    renderWithProviders(["/leftovers"], <Leftovers />);
    await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp");

    const catGroup = screen.getByRole("group", { name: "Filter by category" });
    fireEvent.click(within(catGroup).getByRole("button", { name: /Scheduled Tasks/i }));

    expect(screen.getByText("\\OldApp\\UpdaterTask")).toBeInTheDocument();
    expect(screen.queryByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).not.toBeInTheDocument();

    fireEvent.click(within(catGroup).getByRole("button", { name: /All Categories/i }));
    const sevGroup = screen.getByRole("group", { name: "Filter by severity" });
    fireEvent.click(within(sevGroup).getByRole("button", { name: /Critical/i }));

    expect(screen.getByText(/OldSvc/)).toBeInTheDocument();
    expect(screen.queryByText("\\OldApp\\UpdaterTask")).not.toBeInTheDocument();

    fireEvent.click(within(sevGroup).getByRole("button", { name: /All Severities/i }));
    fireEvent.change(screen.getByLabelText("Search leftovers"), {
      target: { value: "InstallDir" },
    });

    expect(screen.getByText(/InstallDir/)).toBeInTheDocument();
    expect(screen.queryByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Search leftovers"), {
      target: { value: "zzzz-no-match" },
    });
    expect(screen.getByText(/No leftovers match/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset Filters" }));
    expect(screen.getByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).toBeInTheDocument();
  });

  it("supports Jump to Path and Inspect in Registry cross-navigation", async () => {
    mockedCommands.getLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);

    renderWithProviders(["/leftovers"], <Leftovers />);
    await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp");

    const jumpLink = screen.getByRole("link", { name: /Jump to Path/i });
    expect(jumpLink).toHaveAttribute(
      "href",
      `/explorer?path=${encodeURIComponent("C:\\Users\\tanu\\AppData\\Local\\OldApp")}`
    );

    const regLinks = screen.getAllByRole("link", { name: /Inspect in Registry/i });
    expect(regLinks).toHaveLength(2);
    expect(regLinks[0]).toHaveAttribute(
      "href",
      `/registry?path=${encodeURIComponent("HKLM\\SOFTWARE\\WOW6432Node\\OldApp (x86)\\Config")}&tab=editor`
    );
    expect(regLinks[1]).toHaveAttribute(
      "href",
      `/registry?path=${encodeURIComponent("HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc")}&tab=editor`
    );

    fireEvent.click(regLinks[1]);
    expect(screen.getByTestId("location-probe")).toHaveTextContent(
      `/registry?path=${encodeURIComponent("HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc")}&tab=editor`
    );
  });

  it("runs Targeted App Sweep and full Scan All Leftovers, and prefills ?app=", async () => {
    mockedCommands.getLeftovers.mockResolvedValue([]);
    const targetedResult: LeftoverItem[] = [
      {
        id: 99,
        related_app_id: null,
        category: "files",
        path: "C:\\Users\\tanu\\AppData\\Roaming\\Discord",
        severity: "safe",
        size_bytes: 1_048_576,
        detail: "Targeted app data",
        discovered_at: "2026-12-15T10:05:00Z",
      },
    ];
    mockedCommands.scanLeftoversForApp.mockResolvedValue(targetedResult);
    mockedCommands.scanLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);

    renderWithProviders(["/leftovers?app=Steam"], <Leftovers />);
    const appInput = screen.getByLabelText("Target app name") as HTMLInputElement;
    expect(appInput.value).toBe("Steam");

    fireEvent.change(appInput, { target: { value: "Discord" } });
    fireEvent.click(screen.getByRole("button", { name: /Scan App Leftovers/i }));

    await waitFor(() => {
      expect(mockedCommands.scanLeftoversForApp).toHaveBeenCalledWith("Discord", null, null);
    });
    expect(await screen.findByText("C:\\Users\\tanu\\AppData\\Roaming\\Discord")).toBeInTheDocument();
    expect(screen.getByText("Target: Discord")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan All Leftovers/i }));
    await waitFor(() => {
      expect(mockedCommands.scanLeftovers).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).toBeInTheDocument();
  });

  it("handles Select Safe, Select All Shown, Clear, Dry-Run report, and confirmed deletion flow", async () => {
    mockedCommands.getLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);

    const dryReport: DeleteLeftoversReport = {
      deleted: 2,
      failed: [],
      backup_files: [],
      moved_to_recycle_bin: true,
      dry_run: true,
    };
    const liveReport: DeleteLeftoversReport = {
      deleted: 1,
      failed: ["HKLM\\SYSTEM\\CurrentControlSet\\Services\\OldSvc: Access denied"],
      backup_files: ["C:\\Sentinel\\backups\\old_config.reg"],
      moved_to_recycle_bin: false,
      dry_run: false,
    };

    mockedCommands.deleteLeftoverItems
      .mockResolvedValueOnce(dryReport)
      .mockResolvedValueOnce(liveReport);

    renderWithProviders(["/leftovers"], <Leftovers />);
    await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp");

    fireEvent.click(screen.getByRole("button", { name: "Select All Shown" }));
    expect(screen.getByRole("button", { name: /Delete Selected \(4\)/i })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: /Delete Selected \(0\)/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Select Safe/i }));
    expect(screen.getByRole("button", { name: /Delete Selected \(2\)/i })).toBeEnabled();

    fireEvent.click(screen.getByLabelText("Dry-Run"));
    fireEvent.click(screen.getByRole("button", { name: /Delete Selected \(2\)/i }));

    await waitFor(() => {
      expect(mockedCommands.deleteLeftoverItems).toHaveBeenCalledWith([1, 4], true, true);
    });
    expect(await screen.findByText("Dry-Run Preview")).toBeInTheDocument();
    expect(screen.getByText(/item\(s\) would be deleted/i)).toBeInTheDocument();
    expect(screen.getByText("C:\\Users\\tanu\\AppData\\Local\\OldApp")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Dry-Run"));
    fireEvent.click(screen.getByLabelText("Recycle Bin"));
    fireEvent.click(screen.getByRole("button", { name: /Delete Selected \(2\)/i }));

    expect(await screen.findByText(/Confirm deletion of 2 leftover item/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Delete" }));

    await waitFor(() => {
      expect(mockedCommands.deleteLeftoverItems).toHaveBeenLastCalledWith([1, 4], false, false);
    });
    expect(await screen.findByText("Deletion Report")).toBeInTheDocument();
    expect(screen.getByText("C:\\Sentinel\\backups\\old_config.reg")).toBeInTheDocument();
    expect(screen.getByText(/Access denied/)).toBeInTheDocument();
  });

  it("displays an error card when loading leftovers fails", async () => {
    mockedCommands.getLeftovers.mockRejectedValue(new Error("SQLite read error"));

    renderWithProviders(["/leftovers"], <Leftovers />);
    expect(await screen.findByText("SQLite read error")).toBeInTheDocument();
  });

  it("renders Frost Atlas KPIs, CodeMark paths, urgent copy, SVH confirmation modal, and strike-highlight on dry-run", async () => {
    mockedCommands.getLeftovers.mockResolvedValue(SAMPLE_LEFTOVERS);
    mockedCommands.deleteLeftoverItems.mockResolvedValue({
      deleted: 2,
      failed: [],
      backup_files: [],
      moved_to_recycle_bin: true,
      dry_run: true,
    });

    const { container } = renderWithProviders(["/leftovers"], <Leftovers />);
    await screen.findByText("C:\\Users\\tanu\\AppData\\Local\\OldApp");

    expect(screen.getByText(/Purge orphans now/i)).toBeInTheDocument();
    expect(container.querySelectorAll(".num-hero").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll("code.code-mark").length).toBeGreaterThanOrEqual(4);

    // Dry-run applies strike-highlight
    fireEvent.click(screen.getByRole("button", { name: /Select Safe/i }));
    fireEvent.click(screen.getByLabelText("Dry-Run"));
    fireEvent.click(screen.getByRole("button", { name: /Delete Selected \(2\)/i }));

    await screen.findByText("Dry-Run Preview");
    expect(container.querySelectorAll(".strike-highlight").length).toBeGreaterThanOrEqual(2);

    // Confirmation modal uses 90svh cap
    fireEvent.click(screen.getByLabelText("Dry-Run"));
    fireEvent.click(screen.getByRole("button", { name: /Delete Selected \(2\)/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector(".max-h-\\[90svh\\]")).not.toBeNull();
  });
});

describe("Startup Page", () => {
  it("renders coverage summary, impact badges, location labels, and cross-navigation links", async () => {
    mockedCommands.getStartupItems.mockResolvedValue(SAMPLE_STARTUP_ITEMS);

    renderWithProviders(["/startup"], <Startup />);
    expect(await screen.findByText("Discord")).toBeInTheDocument();

    expect(screen.queryByText(/not implemented yet/i)).not.toBeInTheDocument();
    for (const source of [
      "Registry Run/RunOnce",
      "Startup Folders",
      "Scheduled Tasks",
      "Auto-Start Services",
    ]) {
      expect(screen.getAllByText(source).length).toBeGreaterThan(0);
    }

    expect(screen.getByText(/High · 82/)).toBeInTheDocument();
    expect(screen.getByText(/Medium · 50/)).toBeInTheDocument();
    expect(screen.getByText(/Low · 20/)).toBeInTheDocument();
    expect(screen.getByText(/Low · 35/)).toBeInTheDocument();
    expect(screen.getByText(/Medium · 70/)).toBeInTheDocument();

    expect(screen.getByText("Registry (Run)")).toBeInTheDocument();
    expect(screen.getByText("Registry (RunOnce)")).toBeInTheDocument();
    expect(screen.getByText("Startup Folder")).toBeInTheDocument();
    expect(screen.getByText("Scheduled Task")).toBeInTheDocument();
    expect(screen.getByText("Auto-Start Service")).toBeInTheDocument();

    const regLinks = screen.getAllByRole("link", { name: /Jump to Registry/i });
    expect(regLinks).toHaveLength(2);
    expect(regLinks[0]).toHaveAttribute(
      "href",
      `/registry?path=${encodeURIComponent("HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run")}&tab=editor`
    );

    const pathLinks = screen.getAllByRole("link", { name: /Jump to Path/i });
    expect(pathLinks).toHaveLength(4);
    expect(pathLinks[0]).toHaveAttribute(
      "href",
      `/explorer?path=${encodeURIComponent("C:\\Program Files\\Discord")}`
    );

    fireEvent.click(pathLinks[0]);
    expect(screen.getByTestId("location-probe")).toHaveTextContent(
      `/explorer?path=${encodeURIComponent("C:\\Program Files\\Discord")}`
    );
  });

  it("filters startup items by location_type, enabled status, and search query", async () => {
    mockedCommands.getStartupItems.mockResolvedValue(SAMPLE_STARTUP_ITEMS);

    renderWithProviders(["/startup"], <Startup />);
    await screen.findByText("Discord");

    const locGroup = screen.getByRole("group", { name: "Filter by location type" });
    fireEvent.click(within(locGroup).getByRole("button", { name: /Scheduled Tasks/i }));

    expect(screen.getByText("TelemetryTask")).toBeInTheDocument();
    expect(screen.queryByText("Discord")).not.toBeInTheDocument();

    fireEvent.click(within(locGroup).getByRole("button", { name: /All Locations/i }));
    const statusGroup = screen.getByRole("group", { name: "Filter by status" });
    fireEvent.click(within(statusGroup).getByRole("button", { name: /Disabled/i }));

    expect(screen.getByText("QuickNote")).toBeInTheDocument();
    expect(screen.queryByText("Discord")).not.toBeInTheDocument();

    fireEvent.click(within(statusGroup).getByRole("button", { name: /All Status/i }));
    fireEvent.change(screen.getByLabelText("Search startup items"), {
      target: { value: "svchost" },
    });

    expect(screen.getByText("UpdaterService")).toBeInTheDocument();
    expect(screen.queryByText("Discord")).not.toBeInTheDocument();
  });

  it("toggles, deletes with confirmation, handles row errors, and rescans startup items", async () => {
    mockedCommands.getStartupItems.mockResolvedValue([SAMPLE_STARTUP_ITEMS[0], SAMPLE_STARTUP_ITEMS[2]]);
    mockedCommands.toggleStartupItem
      .mockRejectedValueOnce(new Error("Elevation required"))
      .mockResolvedValueOnce({
        ...SAMPLE_STARTUP_ITEMS[0],
        enabled: false,
      });
    mockedCommands.deleteStartupItem.mockResolvedValue(undefined);
    mockedCommands.scanStartupItems.mockResolvedValue(SAMPLE_STARTUP_ITEMS);

    renderWithProviders(["/startup"], <Startup />);
    await screen.findByText("Discord");

    const disableButtons = screen.getAllByRole("button", { name: "Disable" });
    fireEvent.click(disableButtons[0]);
    expect(await screen.findByText("Elevation required")).toBeInTheDocument();

    fireEvent.click(disableButtons[0]);
    await waitFor(() => {
      expect(mockedCommands.toggleStartupItem).toHaveBeenCalledTimes(2);
    });

    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    fireEvent.click(deleteButtons[0]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(mockedCommands.deleteStartupItem).toHaveBeenCalledWith(10);
    });
    await waitFor(() => {
      expect(screen.queryByText("Discord")).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Scan Startup Items/i }));
    await waitFor(() => {
      expect(mockedCommands.scanStartupItems).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Discord")).toBeInTheDocument();
  });

  it("renders Frost Atlas KPIs, CodeMark commands/paths, and strike-highlight on disabled startup entries", async () => {
    mockedCommands.getStartupItems.mockResolvedValue(SAMPLE_STARTUP_ITEMS);

    const { container } = renderWithProviders(["/startup"], <Startup />);
    expect(await screen.findByText("QuickNote")).toBeInTheDocument();

    expect(container.querySelectorAll(".num-hero").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll("code.code-mark").length).toBeGreaterThanOrEqual(5);

    const disabledTitle = screen.getByText("QuickNote");
    expect(disabledTitle).toHaveClass("strike-highlight");

    const disabledCommand = screen.getByText(
      "C:\\Users\\tanu\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\QuickNote.lnk.sentinel_disabled"
    );
    expect(disabledCommand).toHaveClass("strike-highlight");

    const enabledTitle = screen.getByText("Discord");
    expect(enabledTitle).not.toHaveClass("strike-highlight");
  });
});
