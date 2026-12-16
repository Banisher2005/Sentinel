import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setNerdMode } from "@/lib/nerd-mode";
import { Registry } from "@/pages/Registry";
import { commands } from "@/lib/tauri";
import type {
  RegistryBackupEntry,
  RegistryBrowseResult,
  RegistryCleanReport,
  RegistryIssue,
  RegistrySearchHit,
} from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getRegistryIssues: vi.fn(),
    scanRegistryIssues: vi.fn(),
    fixRegistryIssues: vi.fn(),
    listRegistryHives: vi.fn(),
    browseRegistryKey: vi.fn(),
    searchRegistry: vi.fn(),
    setRegistryValue: vi.fn(),
    createRegistryKey: vi.fn(),
    deleteRegistryValue: vi.fn(),
    deleteRegistryKey: vi.fn(),
    exportRegistryBackup: vi.fn(),
    listRegistryBackups: vi.fn(),
    openRegeditAtPath: vi.fn(),
  },
}));

const mockedCommands = vi.mocked(commands);

const SAMPLE_ISSUES: RegistryIssue[] = [
  {
    id: 1,
    issue_type: "broken_startup",
    registry_path: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run [Value: GhostUpdater]",
    explanation: "Startup command points to missing executable C:\\Temp\\ghost.exe",
    severity: "safe",
    discovered_at: "2026-12-15 10:00:00",
  },
  {
    id: 2,
    issue_type: "broken_uninstall",
    registry_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OldApp",
    explanation: "UninstallString references missing uninstaller",
    severity: "warning",
    discovered_at: "2026-12-15 10:00:01",
  },
  {
    id: 3,
    issue_type: "dead_com",
    registry_path: "HKCR\\CLSID\\{11111111-2222-3333-4444-555555555555}",
    explanation: "InprocServer32 DLL is missing on disk",
    severity: "critical",
    discovered_at: "2026-12-15 10:00:02",
  },
];

const UNPROTECTED_BROWSE: RegistryBrowseResult = {
  path: "HKCU\\Software\\SentinelTest",
  hive: "HKCU",
  subkeys: ["Profiles", "Plugins"],
  values: [
    { name: "", value_type: "REG_SZ", data: "Sentinel Test Key", raw_size: 36 },
    { name: "AutoCheck", value_type: "REG_DWORD", data: "1", raw_size: 4 },
    {
      name: "InstallDir",
      value_type: "REG_EXPAND_SZ",
      data: "%LOCALAPPDATA%\\Sentinel",
      raw_size: 46,
    },
  ],
  is_protected: false,
};

const PROTECTED_BROWSE: RegistryBrowseResult = {
  path: "HKLM\\SYSTEM\\CurrentControlSet\\Control",
  hive: "HKLM",
  subkeys: ["Session Manager", "Lsa"],
  values: [{ name: "CurrentUser", value_type: "REG_SZ", data: "SYSTEM", raw_size: 14 }],
  is_protected: true,
};

function renderRegistry(initialEntry = "/registry") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/registry" element={<Registry />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Registry page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setNerdMode(false);
    mockedCommands.getRegistryIssues.mockResolvedValue([]);
    mockedCommands.scanRegistryIssues.mockResolvedValue(SAMPLE_ISSUES);
    mockedCommands.listRegistryHives.mockResolvedValue(["HKCU", "HKLM", "HKCR", "HKU", "HKCC"]);
    mockedCommands.browseRegistryKey.mockResolvedValue(UNPROTECTED_BROWSE);
    mockedCommands.searchRegistry.mockResolvedValue([]);
    mockedCommands.setRegistryValue.mockResolvedValue(null);
    mockedCommands.createRegistryKey.mockResolvedValue(undefined);
    mockedCommands.deleteRegistryValue.mockResolvedValue(null);
    mockedCommands.deleteRegistryKey.mockResolvedValue(null);
    mockedCommands.exportRegistryBackup.mockResolvedValue({
      id: 99,
      registry_path: "HKCU\\Software\\SentinelTest",
      backup_file: "C:\\ProgramData\\Sentinel\\backups\\sentinel_test.reg",
      reason: "Manual export",
      created_at: "2026-12-15 10:15:00",
    });
    mockedCommands.openRegeditAtPath.mockResolvedValue(undefined);
  });

  it("defaults to Non-Technical Simple Mode and flips immediately to technical mode when For Nerds is toggled", async () => {
    const allTypeIssues: RegistryIssue[] = [
      ...SAMPLE_ISSUES,
      {
        id: 4,
        issue_type: "invalid_shell_ext",
        registry_path: "HKCR\\*\\shellex\\ContextMenuHandlers\\OldExt",
        explanation: "Context menu handler points to missing DLL",
        severity: "safe",
        discovered_at: "2026-12-15 10:00:03",
      },
      {
        id: 5,
        issue_type: "invalid_dll",
        registry_path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\SharedDLLs",
        explanation: "Shared DLL path no longer exists",
        severity: "warning",
        discovered_at: "2026-12-15 10:00:04",
      },
      {
        id: 6,
        issue_type: "unused_key",
        registry_path: "HKCU\\Software\\OrphanedApp",
        explanation: "Empty registry key left behind",
        severity: "safe",
        discovered_at: "2026-12-15 10:00:05",
      },
    ];
    mockedCommands.getRegistryIssues.mockResolvedValue(allTypeIssues);
    mockedCommands.browseRegistryKey.mockResolvedValue({
      ...UNPROTECTED_BROWSE,
      values: [
        { name: "DisplayName", value_type: "REG_SZ", data: "Sentinel", raw_size: 16 },
        { name: "InstallDir", value_type: "REG_EXPAND_SZ", data: "%LOCALAPPDATA%\\Sentinel", raw_size: 46 },
        { name: "AutoCheck", value_type: "REG_DWORD", data: "1", raw_size: 4 },
        { name: "QuotaBytes", value_type: "REG_QWORD", data: "1024", raw_size: 8 },
        { name: "SearchPaths", value_type: "REG_MULTI_SZ", data: "C:\\A\nC:\\B", raw_size: 16 },
        { name: "RawFlag", value_type: "REG_BINARY", data: "01 00", raw_size: 2 },
      ],
    });

    renderRegistry("/registry");

    // Default Non-Technical Mode header & tabs
    expect(screen.getByRole("heading", { name: "Settings Repair" })).toBeInTheDocument();
    expect(
      screen.getByText(/Find and clean broken app shortcuts and leftover system settings safely with automatic backups/i)
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Broken Settings Cleaner/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByRole("tab", { name: /Advanced Settings Browser/i })).toBeInTheDocument();

    const nerdSwitch = screen.getByRole("switch", { name: /For Nerds/i });
    expect(nerdSwitch).toHaveAttribute("aria-checked", "false");

    // Plain-English issue types, helper text, severity badges, and visible CodeMark paths
    expect(await screen.findByText(/GhostUpdater/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Broken App Remover" })).toBeInTheDocument();
    expect(screen.getByText("This app entry no longer points to a working uninstaller.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Missing Sign-In App" })).toBeInTheDocument();
    expect(screen.getByText("Windows still tries to start a program whose file is missing.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Missing App Plugin" })).toBeInTheDocument();
    expect(screen.getByText("A background add-on links to a program file that is gone.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Broken Right-Click Menu" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Missing Shared File" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Empty App Folder" })).toBeInTheDocument();
    expect(screen.getAllByText("Safe to clean").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Check first").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Important").length).toBeGreaterThanOrEqual(2);

    // Switch to Advanced Settings Browser in Non-Technical Mode
    fireEvent.click(screen.getByRole("tab", { name: /Advanced Settings Browser/i }));
    expect(await screen.findByText("DisplayName")).toBeInTheDocument();

    // Friendly hive names & friendly value type labels
    expect(
      screen.getAllByRole("button", { name: "Your Settings (HKCU)" }).length
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "PC Settings (HKLM)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File Links (HKCR)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All Users (HKU)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Hardware (HKCC)" })).toBeInTheDocument();

    expect(screen.getByText("Text")).toBeInTheDocument();
    expect(screen.getByText("Folder Path")).toBeInTheDocument();
    expect(screen.getByText("Number (32-bit)")).toBeInTheDocument();
    expect(screen.getByText("Large Number")).toBeInTheDocument();
    expect(screen.getByText("Text List")).toBeInTheDocument();
    expect(screen.getByText("Raw Data")).toBeInTheDocument();

    // Flip "For Nerds" ON -> immediate switch to technical labels
    fireEvent.click(nerdSwitch);
    expect(nerdSwitch).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("heading", { name: "Registry" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Registry Cleaner/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Registry Explorer & Editor/i })).toBeInTheDocument();
    expect(screen.getByText("REG_SZ")).toBeInTheDocument();
    expect(screen.getByText("REG_DWORD")).toBeInTheDocument();
    expect(screen.getByText("REG_EXPAND_SZ")).toBeInTheDocument();
    expect(screen.getByText("REG_QWORD")).toBeInTheDocument();
    expect(screen.getByText("REG_MULTI_SZ")).toBeInTheDocument();
    expect(screen.getByText("REG_BINARY")).toBeInTheDocument();

    // Switch back to Registry Cleaner tab and verify technical issue labels
    fireEvent.click(screen.getByRole("tab", { name: /Registry Cleaner/i }));
    expect(screen.getByRole("button", { name: "Broken Uninstall" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Broken Startup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dead COM" })).toBeInTheDocument();
  });

  it("scans, displays summary counts, filters issues, and executes a dry-run fix with .reg backup confirmation", async () => {
    setNerdMode(true);
    const dryReport: RegistryCleanReport = {
      fixed: 1,
      failed: [],
      backup_files: ["C:\\ProgramData\\Sentinel\\backups\\dry_run_preview.reg"],
      dry_run: true,
    };
    mockedCommands.fixRegistryIssues.mockResolvedValue(dryReport);

    renderRegistry("/registry");

    expect(await screen.findByText(/No registry issues cached yet/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan Registry/i }));
    await waitFor(() => {
      expect(mockedCommands.scanRegistryIssues).toHaveBeenCalledTimes(1);
    });

    expect(await screen.findByText(/GhostUpdater/i)).toBeInTheDocument();
    expect(screen.getByText(/OldApp/i)).toBeInTheDocument();
    expect(screen.getByText(/InprocServer32 DLL is missing/i)).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "Reset Filters" })).not.toBeInTheDocument();

    // Filter by issue type pill
    fireEvent.click(screen.getByRole("button", { name: "Broken Startup" }));
    expect(screen.getByRole("button", { name: "Reset Filters" })).toBeInTheDocument();
    expect(screen.getByText(/GhostUpdater/i)).toBeInTheDocument();
    expect(screen.queryByText(/OldApp/i)).not.toBeInTheDocument();

    // Reset type filter and filter by severity + search query
    fireEvent.click(screen.getByRole("button", { name: "All Types" }));
    fireEvent.click(screen.getByRole("button", { name: "critical" }));
    expect(screen.getByText(/InprocServer32 DLL is missing/i)).toBeInTheDocument();
    expect(screen.queryByText(/GhostUpdater/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "all" }));
    fireEvent.change(screen.getByLabelText("Filter registry issues"), {
      target: { value: "OldApp" },
    });
    expect(screen.getByText(/OldApp/i)).toBeInTheDocument();
    expect(screen.queryByText(/GhostUpdater/i)).not.toBeInTheDocument();

    // Clear text filter and test Select Safe Only + Dry-Run fix
    fireEvent.click(screen.getByRole("button", { name: "Clear filter text" }));
    fireEvent.click(screen.getByRole("button", { name: "Select Safe Only" }));
    expect(screen.getByRole("button", { name: /Fix Selected \(1\)/i })).toBeEnabled();

    fireEvent.click(screen.getByLabelText(/Dry-Run/i));
    fireEvent.click(screen.getByRole("button", { name: /Fix Selected \(1\)/i }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Automatic \.reg Backups Enabled/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: /Run Dry-Run/i }));

    await waitFor(() => {
      expect(mockedCommands.fixRegistryIssues).toHaveBeenCalledWith([1], true);
    });

    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent(/Dry-Run Simulation Complete/i);
    expect(banner).toHaveTextContent(/1 fixed/i);
    expect(banner).toHaveTextContent(/dry_run_preview\.reg/i);
  });

  it("handles live fix reports with failures and backup files", async () => {
    setNerdMode(true);
    mockedCommands.getRegistryIssues.mockResolvedValue(SAMPLE_ISSUES);
    mockedCommands.fixRegistryIssues.mockResolvedValue({
      fixed: 2,
      failed: ["HKCR\\CLSID\\{11111111-2222-3333-4444-555555555555}: Access denied"],
      backup_files: ["C:\\ProgramData\\Sentinel\\backups\\fix_batch.reg"],
      dry_run: false,
    });

    renderRegistry("/registry");
    expect(await screen.findByText(/GhostUpdater/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Select All Shown" }));
    fireEvent.click(screen.getByRole("button", { name: /Fix Selected \(3\)/i }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/warning\/critical/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: /Confirm & Fix/i }));

    await waitFor(() => {
      expect(mockedCommands.fixRegistryIssues).toHaveBeenCalledWith([1, 2, 3], false);
    });

    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent(/2 fixed, 1 failed/i);
    expect(banner).toHaveTextContent(/fix_batch\.reg/i);
    expect(banner).toHaveTextContent(/Access denied/i);
  });

  it("deep-links from Inspect in Editor stripping [Value: ...] suffix", async () => {
    setNerdMode(true);
    mockedCommands.getRegistryIssues.mockResolvedValue(SAMPLE_ISSUES);

    renderRegistry("/registry");
    expect(await screen.findByText(/GhostUpdater/i)).toBeInTheDocument();

    const inspectButtons = screen.getAllByRole("button", { name: /Inspect in Editor/i });
    fireEvent.click(inspectButtons[0]);

    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith(
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"
      );
    });
    expect(screen.getByRole("tab", { name: /Registry Explorer & Editor/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
  });

  it("automatically opens the editor tab focused on ?path= when supplied in URL", async () => {
    setNerdMode(true);
    mockedCommands.browseRegistryKey.mockResolvedValue({
      ...UNPROTECTED_BROWSE,
      path: "HKLM\\SOFTWARE\\DemoApp",
      hive: "HKLM",
    });

    renderRegistry("/registry?path=HKLM%5CSOFTWARE%5CDemoApp");

    expect(screen.getByRole("tab", { name: /Registry Explorer & Editor/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith("HKLM\\SOFTWARE\\DemoApp");
    });
    expect(screen.getByLabelText("Registry path")).toHaveValue("HKLM\\SOFTWARE\\DemoApp");
  });

  it("enforces protected key guardrails when browse.is_protected is true", async () => {
    setNerdMode(true);
    mockedCommands.browseRegistryKey.mockResolvedValue(PROTECTED_BROWSE);

    renderRegistry("/registry?path=HKLM%5CSYSTEM%5CCurrentControlSet%5CControl");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Protected System Key/i);

    expect(screen.getByRole("button", { name: /Delete Key/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /New Value/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /New Subkey/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Edit CurrentUser" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete CurrentUser" })).toBeDisabled();
  });

  it("supports navigation via hives, subkeys, address bar, up parent, breadcrumbs, search, and backup/regedit actions", async () => {
    setNerdMode(true);
    const hits: RegistrySearchHit[] = [
      {
        registry_path: "HKCU\\Software\\SentinelTest\\Profiles",
        value_name: "ActiveProfile",
        value_data: "Default",
        match_kind: "value_name",
      },
    ];
    mockedCommands.searchRegistry.mockResolvedValue(hits);

    renderRegistry("/registry?path=HKCU%5CSoftware%5CSentinelTest");
    expect(await screen.findByText("AutoCheck")).toBeInTheDocument();

    // Navigate via subkey
    fireEvent.click(screen.getByRole("button", { name: "Profiles" }));
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest\\Profiles"
      );
    });

    // Navigate Up Parent
    fireEvent.click(screen.getByRole("button", { name: /Up Parent/i }));
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith("HKCU\\Software\\SentinelTest");
    });

    // Export .reg backup & Open in Regedit
    fireEvent.click(screen.getByRole("button", { name: /Export \.reg Backup/i }));
    await waitFor(() => {
      expect(mockedCommands.exportRegistryBackup).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest"
      );
    });
    expect(await screen.findByText(/sentinel_test\.reg/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Open in Regedit/i }));
    await waitFor(() => {
      expect(mockedCommands.openRegeditAtPath).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest"
      );
    });

    // Search registry & jump to hit
    fireEvent.change(screen.getByLabelText(/Search registry under current path/i), {
      target: { value: "ActiveProfile" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(await screen.findByText("HKCU\\Software\\SentinelTest\\Profiles")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /ActiveProfile/i }));
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest\\Profiles"
      );
    });

    // Navigate via address bar Go & Hive switcher
    fireEvent.change(screen.getByLabelText("Registry path"), {
      target: { value: "HKCU\\Software\\CustomKey" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith("HKCU\\Software\\CustomKey");
    });

    fireEvent.click(screen.getByRole("button", { name: "HKLM" }));
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith("HKLM");
    });
  });

  it("supports editing/creating values, creating subkeys, and deleting values/keys with .reg backup banners", async () => {
    setNerdMode(true);
    const editBackup: RegistryBackupEntry = {
      id: 101,
      registry_path: "HKCU\\Software\\SentinelTest",
      backup_file: "C:\\ProgramData\\Sentinel\\backups\\autocheck_edit.reg",
      reason: "Edit value",
      created_at: "2026-12-15 10:20:00",
    };
    const deleteValBackup: RegistryBackupEntry = {
      id: 102,
      registry_path: "HKCU\\Software\\SentinelTest",
      backup_file: "C:\\ProgramData\\Sentinel\\backups\\delete_val.reg",
      reason: "Delete value",
      created_at: "2026-12-15 10:21:00",
    };
    const deleteKeyBackup: RegistryBackupEntry = {
      id: 103,
      registry_path: "HKCU\\Software\\SentinelTest",
      backup_file: "C:\\ProgramData\\Sentinel\\backups\\delete_key.reg",
      reason: "Delete key",
      created_at: "2026-12-15 10:22:00",
    };

    mockedCommands.setRegistryValue.mockResolvedValue(editBackup);
    mockedCommands.deleteRegistryValue.mockResolvedValue(deleteValBackup);
    mockedCommands.deleteRegistryKey.mockResolvedValue(deleteKeyBackup);

    renderRegistry("/registry?path=HKCU%5CSoftware%5CSentinelTest");
    expect(await screen.findByText("AutoCheck")).toBeInTheDocument();

    // Edit REG_DWORD with invalid value then valid value
    fireEvent.click(screen.getByRole("button", { name: "Edit AutoCheck" }));
    const editDialog = await screen.findByRole("dialog");
    fireEvent.change(within(editDialog).getByLabelText("Value Data"), {
      target: { value: "not-a-number" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save Value" }));

    expect(within(editDialog).getByText(/REG_DWORD must be a decimal/i)).toBeInTheDocument();
    expect(mockedCommands.setRegistryValue).not.toHaveBeenCalled();

    fireEvent.change(within(editDialog).getByLabelText("Value Data"), {
      target: { value: "2" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save Value" }));

    await waitFor(() => {
      expect(mockedCommands.setRegistryValue).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest",
        "AutoCheck",
        "REG_DWORD",
        "2"
      );
    });
    expect(await screen.findByText(/autocheck_edit\.reg/i)).toBeInTheDocument();

    // Create new REG_MULTI_SZ value
    fireEvent.click(screen.getByRole("button", { name: /New Value/i }));
    const newValDialog = await screen.findByRole("dialog");
    fireEvent.change(within(newValDialog).getByLabelText("Value Name"), {
      target: { value: "Endpoints" },
    });
    fireEvent.change(within(newValDialog).getByLabelText("Value Type"), {
      target: { value: "REG_MULTI_SZ" },
    });
    fireEvent.change(within(newValDialog).getByLabelText("Value Data"), {
      target: { value: "alpha\nbeta" },
    });
    fireEvent.click(within(newValDialog).getByRole("button", { name: "Save Value" }));

    await waitFor(() => {
      expect(mockedCommands.setRegistryValue).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest",
        "Endpoints",
        "REG_MULTI_SZ",
        "alpha\nbeta"
      );
    });

    // Create subkey
    fireEvent.click(screen.getByRole("button", { name: /New Subkey/i }));
    const subkeyDialog = await screen.findByRole("dialog");
    fireEvent.change(within(subkeyDialog).getByLabelText("Subkey Name"), {
      target: { value: "Cache" },
    });
    fireEvent.click(within(subkeyDialog).getByRole("button", { name: "Create Subkey" }));
    await waitFor(() => {
      expect(mockedCommands.createRegistryKey).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest",
        "Cache"
      );
    });

    // Delete value with confirmation
    fireEvent.click(screen.getByRole("button", { name: "Delete InstallDir" }));
    const delValDialog = await screen.findByRole("dialog");
    fireEvent.click(within(delValDialog).getByRole("button", { name: /Confirm Delete Value/i }));
    await waitFor(() => {
      expect(mockedCommands.deleteRegistryValue).toHaveBeenCalledWith(
        "HKCU\\Software\\SentinelTest",
        "InstallDir"
      );
    });
    expect(await screen.findByText(/delete_val\.reg/i)).toBeInTheDocument();

    // Delete key with confirmation -> navigates up to parent
    fireEvent.click(screen.getByRole("button", { name: /Delete Key/i }));
    const delKeyDialog = await screen.findByRole("dialog");
    fireEvent.click(within(delKeyDialog).getByRole("button", { name: /Confirm Delete Key/i }));

    await waitFor(() => {
      expect(mockedCommands.deleteRegistryKey).toHaveBeenCalledWith("HKCU\\Software\\SentinelTest");
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledWith("HKCU\\Software");
    });
    expect(await screen.findByText(/delete_key\.reg/i)).toBeInTheDocument();
  });

  it("surfaces browseRegistryKey errors cleanly using the single toolbar Refresh and Up Parent actions", async () => {
    setNerdMode(true);
    mockedCommands.browseRegistryKey.mockRejectedValue(new Error("Access denied to key"));

    renderRegistry("/registry?path=HKLM%5CSAM");

    expect(await screen.findByText(/Access denied to key/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Go to Parent" })).not.toBeInTheDocument();

    const refreshButtons = screen.getAllByRole("button", { name: "Refresh" });
    expect(refreshButtons).toHaveLength(1);
    fireEvent.click(refreshButtons[0]);
    await waitFor(() => {
      expect(mockedCommands.browseRegistryKey).toHaveBeenCalledTimes(2);
    });
  });

  it("renders Frost Atlas design elements: num-hero KPIs, CodeMark paths, strike-highlight, SVH modals, and urgent copy", async () => {
    setNerdMode(true);
    mockedCommands.getRegistryIssues.mockResolvedValue(SAMPLE_ISSUES);
    mockedCommands.fixRegistryIssues.mockResolvedValue({
      fixed: 1,
      failed: [],
      backup_files: ["C:\\ProgramData\\Sentinel\\backups\\frost_dry.reg"],
      dry_run: true,
    });

    const { container } = renderRegistry("/registry");
    expect(await screen.findByText(/GhostUpdater/i)).toBeInTheDocument();

    // Urgent copy & num-hero KPI metrics
    expect(screen.getByText(/Fix critical keys/i)).toBeInTheDocument();
    expect(container.querySelectorAll(".num-hero").length).toBeGreaterThanOrEqual(4);
    expect(container.querySelectorAll("code.code-mark").length).toBeGreaterThanOrEqual(3);

    // Dry-run applies strike-highlight to simulated fixed issue
    fireEvent.click(screen.getByRole("button", { name: "Select Safe Only" }));
    fireEvent.click(screen.getByLabelText(/Dry-Run/i));
    fireEvent.click(screen.getByRole("button", { name: /Fix Selected \(1\)/i }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector(".max-h-\\[90svh\\]")).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Run Dry-Run/i }));

    await screen.findByRole("status");
    expect(container.querySelector(".strike-highlight")).not.toBeNull();
  });

  it("renders protected OS key urgency label and responsive value rows without horizontal table overflow", async () => {
    setNerdMode(true);
    mockedCommands.browseRegistryKey.mockResolvedValue(PROTECTED_BROWSE);

    const { container } = renderRegistry("/registry?path=HKLM%5CSYSTEM%5CCurrentControlSet%5CControl");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Protected OS key — locked/i);
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector(".overflow-x-auto")).toBeNull();
    expect(container.querySelectorAll("code.code-mark").length).toBeGreaterThanOrEqual(2);
  });
});
