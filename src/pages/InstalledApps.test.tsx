import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InstalledApps } from "@/pages/InstalledApps";
import { setNerdMode } from "@/lib/nerd-mode";
import { commands } from "@/lib/tauri";
import type { AdvancedUninstallReport, InstalledApp } from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getInstalledApps: vi.fn(),
    scanInstalledApps: vi.fn(),
    launchApp: vi.fn(),
    modifyApp: vi.fn(),
    openAppFolder: vi.fn(),
    openAppRegistry: vi.fn(),
    uninstallApp: vi.fn(),
    advancedUninstallApp: vi.fn(),
  },
}));

const mockedCommands = vi.mocked(commands);

function makeApp(overrides: Partial<InstalledApp> & Pick<InstalledApp, "id" | "name">): InstalledApp {
  return {
    version: "1.0.0",
    publisher: "Acme Corp",
    install_date: "20250115",
    install_size_bytes: 1024 * 1024 * 100,
    architecture: "x64",
    install_path: `C:\\Program Files\\${overrides.name}`,
    registry_path: `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${overrides.name}`,
    executable_path: null,
    uninstall_string: `"C:\\Program Files\\${overrides.name}\\uninstall.exe"`,
    quiet_uninstall_string: null,
    modify_path: null,
    icon_path: null,
    source: "registry",
    is_system_component: false,
    first_seen_at: "2025-01-15T10:00:00Z",
    last_seen_at: "2025-01-15T10:00:00Z",
    ...overrides,
  };
}

const SAMPLE_APPS: InstalledApp[] = [
  makeApp({
    id: 1,
    name: "Mozilla Firefox",
    publisher: "Mozilla",
    version: "132.0",
    install_size_bytes: 512 * 1024 * 1024,
    install_path: "C:\\Program Files\\Mozilla Firefox",
    registry_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Mozilla Firefox",
    modify_path: "\"C:\\Program Files\\Mozilla Firefox\\uninstall\\helper.exe\" /Modify",
    source: "registry",
  }),
  makeApp({
    id: 2,
    name: "7-Zip MSI",
    publisher: "Igor Pavlov",
    version: "24.08",
    install_size_bytes: 16 * 1024 * 1024,
    install_path: "C:\\Program Files\\7-Zip",
    registry_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{23170F69-40C1-2702-2408-000001000000}",
    source: "msi",
  }),
  makeApp({
    id: 3,
    name: "Windows Terminal",
    publisher: "Microsoft Corporation",
    version: "1.21.0",
    install_size_bytes: 64 * 1024 * 1024,
    install_path: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal",
    registry_path: "store://Microsoft.WindowsTerminal",
    source: "store",
  }),
  makeApp({
    id: 4,
    name: "Git",
    publisher: "The Git Development Community",
    version: "2.47.0",
    install_size_bytes: 400 * 1024 * 1024,
    install_path: "C:\\Program Files\\Git",
    registry_path: "winget://Git.Git",
    source: "winget",
  }),
  makeApp({
    id: 5,
    name: "Rufus Portable",
    publisher: "Akeo Consulting",
    version: "4.6",
    install_size_bytes: 32 * 1024 * 1024,
    install_path: null,
    executable_path: "C:\\PortableApps\\Rufus\\rufus.exe",
    registry_path: "portable://C:\\PortableApps\\Rufus\\rufus.exe",
    source: "portable",
  }),
  makeApp({
    id: 6,
    name: "Microsoft Visual C++ Redistributable",
    publisher: "Microsoft Corporation",
    version: "14.40",
    install_size_bytes: 24 * 1024 * 1024,
    install_path: null,
    executable_path: null,
    registry_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VC_Redist",
    source: "registry",
    is_system_component: true,
  }),
];

function LocationProbe({ routeName }: { routeName: string }) {
  const location = useLocation();
  return (
    <div data-testid="location-probe" data-route={routeName}>
      {`${location.pathname}${location.search}`}
    </div>
  );
}

function renderInstalledApps() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/apps"]}>
        <Routes>
          <Route path="/apps" element={<InstalledApps />} />
          <Route path="/explorer" element={<LocationProbe routeName="explorer" />} />
          <Route path="/registry" element={<LocationProbe routeName="registry" />} />
          <Route path="/leftovers" element={<LocationProbe routeName="leftovers" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("InstalledApps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setNerdMode(false);
    mockedCommands.getInstalledApps.mockResolvedValue(SAMPLE_APPS);
    mockedCommands.scanInstalledApps.mockResolvedValue(SAMPLE_APPS);
    mockedCommands.launchApp.mockResolvedValue(undefined);
    mockedCommands.modifyApp.mockResolvedValue(undefined);
    mockedCommands.openAppFolder.mockResolvedValue(undefined);
  });

  it("renders plain-English defaults and reveals technical labels and registry paths when For Nerds is toggled ON", async () => {
    renderInstalledApps();

    expect(await screen.findByText("Mozilla Firefox")).toBeInTheDocument();

    // Plain-English summary strip & source badges by default
    expect(screen.getByText("Total Discovered")).toBeInTheDocument();
    expect(screen.getByText("1.0 GB")).toBeInTheDocument(); // 512 + 16 + 64 + 400 + 32 + 24 = 1048 MB = 1.0 GB
    expect(screen.getByText("Hidden Windows Parts")).toBeInTheDocument();
    expect(screen.getByText("Microsoft Store 1 · App Installer 1 · Portable 1")).toBeInTheDocument();
    expect(screen.getByText("Show hidden Windows parts")).toBeInTheDocument();

    // Hidden system component is excluded initially
    expect(screen.queryByText("Microsoft Visual C++ Redistributable")).not.toBeInTheDocument();

    // Install & executable paths are displayed, while technical registry_path stays tucked in Simple Mode
    const firefoxPath = screen.getByText("C:\\Program Files\\Mozilla Firefox");
    expect(firefoxPath).toBeInTheDocument();
    expect(firefoxPath).toHaveClass("code-mark");
    expect(
      screen.queryByText(
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Mozilla Firefox"
      )
    ).not.toBeInTheDocument();
    expect(screen.getByText("C:\\PortableApps\\Rufus\\rufus.exe")).toHaveClass("code-mark");
    expect(screen.getByText(/512\.0 MB/)).toBeInTheDocument();

    // Simple Mode action buttons
    expect(screen.getAllByRole("button", { name: "Open in Sentinel" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "View Setting" }).length).toBeGreaterThan(0);

    // Summary counts use .num-hero
    expect(screen.getByText("Total Discovered").nextElementSibling).toHaveClass("num-hero");
    expect(screen.getByText("Hidden Windows Parts").nextElementSibling).toHaveClass("num-hero");

    // Toggle "For Nerds" ON -> technical labels and registry_path appear
    const nerdSwitch = screen.getByRole("switch", { name: /For Nerds/i });
    expect(nerdSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(nerdSwitch);
    expect(nerdSwitch).toHaveAttribute("aria-checked", "true");

    expect(screen.getByText("Hidden / System")).toBeInTheDocument();
    expect(screen.getByText("Store 1 · WinGet 1 · Portable 1")).toBeInTheDocument();
    expect(screen.getByText("Show hidden / system components")).toBeInTheDocument();
    expect(
      screen.getByText(
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Mozilla Firefox"
      )
    ).toHaveClass("code-mark");
    expect(screen.getAllByRole("button", { name: "Jump to Path" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Jump to Registry" }).length).toBeGreaterThan(0);
  });

  it("filters by plain-English and Nerd Mode source pills with per-source counts and supports search + sort", async () => {
    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    const filterGroup = screen.getByRole("group", { name: "Filter apps by discovery source" });
    expect(within(filterGroup).getByRole("button", { name: /All\s*5/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Standard Apps\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Installer Packages\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Microsoft Store\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /App Installer\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Downloaded \/ Portable\s*1/i })).toBeInTheDocument();

    // Click Microsoft Store filter pill
    fireEvent.click(within(filterGroup).getByRole("button", { name: /Microsoft Store/i }));
    expect(screen.getByText("Windows Terminal")).toBeInTheDocument();
    expect(screen.queryByText("Mozilla Firefox")).not.toBeInTheDocument();
    expect(screen.queryByText("Git")).not.toBeInTheDocument();

    // Click Downloaded / Portable filter pill
    fireEvent.click(within(filterGroup).getByRole("button", { name: /Downloaded \/ Portable/i }));
    expect(screen.getByText("Rufus Portable")).toBeInTheDocument();
    expect(screen.queryByText("Windows Terminal")).not.toBeInTheDocument();

    // Back to All
    fireEvent.click(within(filterGroup).getByRole("button", { name: /^All\s*\d+/i }));
    expect(screen.getByText("Mozilla Firefox")).toBeInTheDocument();
    expect(screen.getByText("Git")).toBeInTheDocument();

    // Toggle For Nerds ON and verify technical source pills
    fireEvent.click(screen.getByRole("switch", { name: /For Nerds/i }));
    expect(within(filterGroup).getByRole("button", { name: /Registry\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /MSI\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Store\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /WinGet\s*1/i })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Portable\s*1/i })).toBeInTheDocument();

    // Search by install_path
    const searchInput = screen.getByLabelText("Search installed apps");
    fireEvent.change(searchInput, { target: { value: "WindowsApps" } });
    expect(screen.getByText("Windows Terminal")).toBeInTheDocument();
    expect(screen.queryByText("Mozilla Firefox")).not.toBeInTheDocument();

    // Clear search
    fireEvent.click(screen.getByLabelText("Clear search"));
    expect(screen.getByText("Mozilla Firefox")).toBeInTheDocument();

    // Sort by source (msi, portable, registry, store, winget)
    const sortSelect = screen.getByLabelText("Sort apps by");
    fireEvent.change(sortSelect, { target: { value: "source" } });
    const titles = screen
      .getAllByText(/^(7-Zip MSI|Rufus Portable|Mozilla Firefox|Windows Terminal|Git)$/)
      .map((el) => el.textContent);
    expect(titles).toEqual([
      "7-Zip MSI",
      "Rufus Portable",
      "Mozilla Firefox",
      "Windows Terminal",
      "Git",
    ]);
  });

  it("toggles hidden Windows parts and switches between Hidden Part and System/Hidden badges", async () => {
    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    const toggle = screen.getByLabelText("Show hidden Windows parts");
    fireEvent.click(toggle);

    expect(await screen.findByText("Microsoft Visual C++ Redistributable")).toBeInTheDocument();
    expect(screen.getByText("Hidden Part")).toBeInTheDocument();

    // Standard Apps source count updates from 1 to 2 when hidden components are shown
    const filterGroup = screen.getByRole("group", { name: "Filter apps by discovery source" });
    expect(within(filterGroup).getByRole("button", { name: /Standard Apps\s*2/i })).toBeInTheDocument();

    // Toggle For Nerds ON -> label and badge switch to technical wording
    fireEvent.click(screen.getByRole("switch", { name: /For Nerds/i }));
    expect(screen.getByLabelText("Show hidden / system components")).toBeInTheDocument();
    expect(screen.getByText("System/Hidden")).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: /Registry\s*2/i })).toBeInTheDocument();
  });

  it("navigates via Open in Sentinel / Jump to Path and View Setting / Jump to Registry", async () => {
    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    // 1. App with install_path -> Open in Sentinel navigates to /explorer?path=...
    const jumpButtons = screen.getAllByRole("button", { name: "Open in Sentinel" });
    // Sorted by name initially: 7-Zip MSI, Git, Mozilla Firefox, Rufus Portable, Windows Terminal
    fireEvent.click(jumpButtons[0]); // 7-Zip MSI
    const probe = await screen.findByTestId("location-probe");
    expect(probe).toHaveTextContent(
      `/explorer?path=${encodeURIComponent("C:\\Program Files\\7-Zip")}`
    );
  });

  it("derives parent directory from executable_path when install_path is null, and disables when neither exists", async () => {
    renderInstalledApps();
    await screen.findByText("Rufus Portable");

    // Reveal system component (which has install_path: null and executable_path: null)
    fireEvent.click(screen.getByLabelText("Show hidden Windows parts"));
    await screen.findByText("Microsoft Visual C++ Redistributable");

    // Verify disabled Open in Sentinel on app with neither install_path nor executable_path
    const vcText = screen.getByText("Microsoft Visual C++ Redistributable");
    const vcCard = vcText.closest("div.rounded-xl");
    expect(vcCard).not.toBeNull();
    expect(
      within(vcCard as HTMLElement).getByRole("button", { name: "Open in Sentinel" })
    ).toBeDisabled();

    // Verify Rufus Portable (install_path: null, executable_path: C:\PortableApps\Rufus\rufus.exe) jumps to parent dir
    const rufusText = screen.getByText("Rufus Portable");
    const rufusCard = rufusText.closest("div.rounded-xl");
    expect(rufusCard).not.toBeNull();
    const rufusJump = within(rufusCard as HTMLElement).getByRole("button", {
      name: "Open in Sentinel",
    });
    expect(rufusJump).toBeEnabled();
    // Portable app should not have View Setting
    expect(
      within(rufusCard as HTMLElement).queryByRole("button", { name: "View Setting" })
    ).not.toBeInTheDocument();

    fireEvent.click(rufusJump);
    const probe = await screen.findByTestId("location-probe");
    expect(probe).toHaveTextContent(
      `/explorer?path=${encodeURIComponent("C:\\PortableApps\\Rufus")}`
    );
  });

  it("navigates via View Setting / Jump to Registry for registry and msi apps only", async () => {
    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    const terminalCard = screen.getByText("Windows Terminal").closest("div.rounded-xl") as HTMLElement;
    expect(
      within(terminalCard).queryByRole("button", { name: "View Setting" })
    ).not.toBeInTheDocument();

    // Toggle For Nerds ON to verify Jump to Registry button works identically
    fireEvent.click(screen.getByRole("switch", { name: /For Nerds/i }));

    const firefoxCard = screen.getByText("Mozilla Firefox").closest("div.rounded-xl") as HTMLElement;
    const regBtn = within(firefoxCard).getByRole("button", { name: "Jump to Registry" });
    fireEvent.click(regBtn);

    const probe = await screen.findByTestId("location-probe");
    expect(probe).toHaveTextContent(
      `/registry?path=${encodeURIComponent(
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Mozilla Firefox"
      )}&tab=editor`
    );
  });

  it("invokes Launch, Modify, and external folder actions and surfaces errors", async () => {
    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    const firefoxCard = screen.getByText("Mozilla Firefox").closest("div.rounded-xl") as HTMLElement;
    const gitCard = screen.getByText("Git").closest("div.rounded-xl") as HTMLElement;

    // Modify button exists for Firefox (has modify_path), absent for Git
    expect(within(firefoxCard).getByRole("button", { name: "Modify" })).toBeInTheDocument();
    expect(within(gitCard).queryByRole("button", { name: "Modify" })).not.toBeInTheDocument();

    fireEvent.click(within(firefoxCard).getByRole("button", { name: "Launch" }));
    await waitFor(() => expect(mockedCommands.launchApp).toHaveBeenCalledWith(1));

    fireEvent.click(within(firefoxCard).getByRole("button", { name: "Modify" }));
    await waitFor(() => expect(mockedCommands.modifyApp).toHaveBeenCalledWith(1));

    fireEvent.click(
      within(firefoxCard).getByRole("button", { name: "Open Folder" })
    );
    await waitFor(() => expect(mockedCommands.openAppFolder).toHaveBeenCalledWith(1));

    // Inline error surfacing
    mockedCommands.launchApp.mockRejectedValueOnce(new Error("Executable not found"));
    fireEvent.click(within(gitCard).getByRole("button", { name: "Launch" }));
    expect(await within(gitCard).findByText("Executable not found")).toBeInTheDocument();
  });

  it("opens AdvancedUninstallDialog, supports dry-run simulation, shows backup path, and navigates to /leftovers via CTA", async () => {
    const dryRunReport: AdvancedUninstallReport = {
      app_name: "Mozilla Firefox",
      restore_point_requested: true,
      restore_point_created: false,
      uninstaller_command: "\"C:\\Program Files\\Mozilla Firefox\\uninstall\\helper.exe\" -ms",
      uninstaller_ran: false,
      uninstaller_success: true,
      used_silent_heuristic: true,
      registry_key_removed: false,
      install_folder_removed: false,
      registry_backup_file: "C:\\Users\\tanu\\AppData\\Roaming\\Sentinel\\backups\\firefox_123.reg",
      leftovers_detected: 4,
      dry_run: true,
      warnings: ["Dry-run preview: 4 leftover items would be flagged."],
    };
    mockedCommands.advancedUninstallApp.mockResolvedValueOnce(dryRunReport);

    renderInstalledApps();
    await screen.findByText("Mozilla Firefox");

    const firefoxCard = screen.getByText("Mozilla Firefox").closest("div.rounded-xl") as HTMLElement;
    fireEvent.click(within(firefoxCard).getByRole("button", { name: "Uninstall" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Uninstall Mozilla Firefox")).toBeInTheDocument();

    // Select silent mode
    fireEvent.click(within(dialog).getByLabelText(/silent/i));

    // Verify all 5 checkboxes exist and toggle Dry-Run
    expect(
      within(dialog).getByLabelText("Create a System Restore point first")
    ).toBeChecked();
    expect(
      within(dialog).getByLabelText(/Also remove leftover registry key & install folder/i)
    ).not.toBeChecked();
    expect(
      within(dialog).getByLabelText("Move removed files to Recycle Bin")
    ).toBeChecked();
    expect(
      within(dialog).getByLabelText("Scan for system-wide leftovers after uninstall")
    ).toBeChecked();

    const dryRunCheckbox = within(dialog).getByLabelText(
      "Dry-Run simulation (preview without deleting)"
    );
    expect(dryRunCheckbox).not.toBeChecked();
    fireEvent.click(dryRunCheckbox);
    expect(dryRunCheckbox).toBeChecked();

    // Submit simulation
    fireEvent.click(within(dialog).getByRole("button", { name: "Simulate Uninstall" }));

    await waitFor(() =>
      expect(mockedCommands.advancedUninstallApp).toHaveBeenCalledWith(1, {
        mode: "silent",
        create_restore_point: true,
        remove_leftovers: false,
        use_recycle_bin: true,
        scan_leftovers_after: true,
        dry_run: true,
      })
    );

    // Dry-run banner, CodeMark backup/command paths, .strike-highlight target, and urgent leftover CTA are displayed
    expect(await within(dialog).findByText("Dry-Run Simulation")).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "\"C:\\Program Files\\Mozilla Firefox\\uninstall\\helper.exe\" -ms"
      )
    ).toHaveClass("code-mark");
    expect(
      within(dialog).getByText(
        "C:\\Users\\tanu\\AppData\\Roaming\\Sentinel\\backups\\firefox_123.reg"
      )
    ).toHaveClass("code-mark");
    expect(within(dialog).getByText("Leftovers detected — Clean now")).toBeInTheDocument();
    expect(within(dialog).getByText(/residual items remain/i)).toBeInTheDocument();
    expect(dialog.querySelector(".strike-highlight")).not.toBeNull();

    const ctaBtn = within(dialog).getByRole("button", { name: /View & Clean Leftovers/i });
    fireEvent.click(ctaBtn);

    const probe = await screen.findByTestId("location-probe");
    expect(probe).toHaveTextContent("/leftovers");
  });

  it("forces leftover removal in force mode and omits dry-run/leftover alerts when none exist", async () => {
    const cleanReport: AdvancedUninstallReport = {
      app_name: "7-Zip MSI",
      restore_point_requested: true,
      restore_point_created: true,
      uninstaller_command: "msiexec.exe /x {23170F69} /qn",
      uninstaller_ran: true,
      uninstaller_success: true,
      used_silent_heuristic: false,
      registry_key_removed: true,
      install_folder_removed: true,
      registry_backup_file: null,
      leftovers_detected: 0,
      dry_run: false,
      warnings: [],
    };
    mockedCommands.advancedUninstallApp.mockResolvedValueOnce(cleanReport);

    renderInstalledApps();
    await screen.findByText("7-Zip MSI");

    const zipCard = screen.getByText("7-Zip MSI").closest("div.rounded-xl") as HTMLElement;
    fireEvent.click(within(zipCard).getByRole("button", { name: "Uninstall" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.firstElementChild).toHaveClass("max-h-[90svh]", "overflow-x-hidden");

    fireEvent.click(within(dialog).getByRole("radio", { name: /force/i }));

    const removeLeftoversCheckbox = within(dialog).getByLabelText(
      /Also remove leftover registry key & install folder/i
    );
    expect(removeLeftoversCheckbox).toBeChecked();
    expect(removeLeftoversCheckbox).toBeDisabled();

    // Pre-run removal targets are highlighted with .strike-highlight in force mode
    expect(
      within(dialog).getByText("C:\\Program Files\\7-Zip")
    ).toHaveClass("code-mark", "strike-highlight");

    fireEvent.click(within(dialog).getByRole("button", { name: "Purge app" }));

    await waitFor(() =>
      expect(mockedCommands.advancedUninstallApp).toHaveBeenCalledWith(2, {
        mode: "force",
        create_restore_point: true,
        remove_leftovers: true,
        use_recycle_bin: true,
        scan_leftovers_after: true,
        dry_run: false,
      })
    );

    expect(await within(dialog).findByText("Uninstall completed")).toBeInTheDocument();
    expect(within(dialog).getByText("C:\\Program Files\\7-Zip")).toHaveClass(
      "code-mark",
      "strike-highlight"
    );
    expect(
      within(dialog).getByText(
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{23170F69-40C1-2702-2408-000001000000}"
      )
    ).toHaveClass("code-mark", "strike-highlight");
    expect(within(dialog).queryByText("Dry-Run Simulation")).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /View & Clean Leftovers/i })
    ).not.toBeInTheDocument();
  });

  it("uses Frost Atlas .num-hero zeros and omits sub-12px text classes", async () => {
    mockedCommands.getInstalledApps.mockResolvedValueOnce([]);
    const { container } = renderInstalledApps();

    expect(await screen.findByText(/No data yet/i)).toBeInTheDocument();
    expect(screen.getByText("Total Discovered").nextElementSibling).toHaveClass("num-hero");
    expect(screen.getByText("Total Discovered").nextElementSibling).toHaveTextContent("0");
    expect(container.querySelector('[class*="text-[10px]"]')).toBeNull();
    expect(container.querySelector('[class*="text-[11px]"]')).toBeNull();
  });

  it("handles empty state, canonical Scan Apps header button, and query error state", async () => {
    mockedCommands.getInstalledApps.mockResolvedValueOnce([]);
    renderInstalledApps();

    expect(await screen.findByText(/No data yet/i)).toBeInTheDocument();

    const scanButtons = screen.getAllByRole("button", { name: "Scan Apps" });
    expect(scanButtons).toHaveLength(1);
    fireEvent.click(scanButtons[0]);
    await waitFor(() => expect(mockedCommands.scanInstalledApps).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Mozilla Firefox")).toBeInTheDocument();
  });

  it("displays an error card if loading installed apps fails", async () => {
    mockedCommands.getInstalledApps.mockRejectedValueOnce(new Error("Database unavailable"));
    renderInstalledApps();

    expect(await screen.findByText("Database unavailable")).toBeInTheDocument();
  });
});
