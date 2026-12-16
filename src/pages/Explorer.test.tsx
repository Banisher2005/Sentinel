import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Explorer } from "@/pages/Explorer";
import { commands } from "@/lib/tauri";
import type {
  CleanupCategory,
  DirectoryListing,
  ExplorerDeleteReport,
  ExplorerRoots,
  FolderSizeResult,
  FsEntry,
} from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getExplorerRoots: vi.fn(),
    listDirectory: vi.fn(),
    calculateFolderSizes: vi.fn(),
    searchDirectory: vi.fn(),
    openInNativeExplorer: vi.fn(),
    launchFile: vi.fn(),
    deleteExplorerPaths: vi.fn(),
    scanDiskCleanup: vi.fn(),
    cleanDiskTargets: vi.fn(),
  },
}));

const mockRoots: ExplorerRoots = {
  drives: [
    {
      mount_point: "C:\\",
      volume_name: "Windows",
      file_system: "NTFS",
      total_bytes: 500_000_000_000,
      available_bytes: 125_000_000_000,
      is_removable: false,
    },
    {
      mount_point: "D:\\",
      volume_name: "Projects",
      file_system: "NTFS",
      total_bytes: 1_000_000_000_000,
      available_bytes: 800_000_000_000,
      is_removable: false,
    },
  ],
  pins: [
    { label: "Downloads", path: "C:\\Users\\tanu\\Downloads", kind: "downloads" },
    { label: "Temp", path: "C:\\Users\\tanu\\AppData\\Local\\Temp", kind: "temp" },
  ],
};

const rootListing: DirectoryListing = {
  current_path: "C:\\",
  parent_path: null,
  truncated: false,
  total_size_bytes: 4_096,
  entries: [
    {
      name: "Program Files",
      path: "C:\\Program Files",
      is_dir: true,
      is_hidden: false,
      is_system: false,
      size_bytes: 0,
      size_calculated: false,
      modified_at: "2026-12-01T10:00:00Z",
      extension: null,
      item_count: 14,
    },
    {
      name: "pagefile.sys",
      path: "C:\\pagefile.sys",
      is_dir: false,
      is_hidden: true,
      is_system: true,
      size_bytes: 4_096,
      size_calculated: true,
      modified_at: "2026-12-10T08:00:00Z",
      extension: "sys",
      item_count: null,
    },
  ],
};

const downloadsListing: DirectoryListing = {
  current_path: "C:\\Users\\tanu\\Downloads",
  parent_path: "C:\\Users\\tanu",
  truncated: false,
  total_size_bytes: 150_000_000,
  entries: [
    {
      name: "Archives",
      path: "C:\\Users\\tanu\\Downloads\\Archives",
      is_dir: true,
      is_hidden: false,
      is_system: false,
      size_bytes: 0,
      size_calculated: false,
      modified_at: "2026-12-05T12:00:00Z",
      extension: null,
      item_count: 3,
    },
    {
      name: "TempLogs",
      path: "C:\\Users\\tanu\\Downloads\\TempLogs",
      is_dir: true,
      is_hidden: false,
      is_system: false,
      size_bytes: 0,
      size_calculated: false,
      modified_at: "2026-12-06T12:00:00Z",
      extension: null,
      item_count: 2,
    },
    {
      name: "installer.exe",
      path: "C:\\Users\\tanu\\Downloads\\installer.exe",
      is_dir: false,
      is_hidden: false,
      is_system: false,
      size_bytes: 100_000_000,
      size_calculated: true,
      modified_at: "2026-12-12T09:30:00Z",
      extension: "exe",
      item_count: null,
    },
    {
      name: "notes.txt",
      path: "C:\\Users\\tanu\\Downloads\\notes.txt",
      is_dir: false,
      is_hidden: false,
      is_system: false,
      size_bytes: 50_000_000,
      size_calculated: true,
      modified_at: "2026-12-11T15:00:00Z",
      extension: "txt",
      item_count: null,
    },
  ],
};

const acmeListing: DirectoryListing = {
  current_path: "C:\\Program Files\\Acme",
  parent_path: "C:\\Program Files",
  truncated: false,
  total_size_bytes: 2_048,
  entries: [
    {
      name: "acme.exe",
      path: "C:\\Program Files\\Acme\\acme.exe",
      is_dir: false,
      is_hidden: false,
      is_system: false,
      size_bytes: 2_048,
      size_calculated: true,
      modified_at: "2026-12-02T11:00:00Z",
      extension: "exe",
      item_count: null,
    },
  ],
};

const cleanupCategoriesMock: CleanupCategory[] = [
  {
    id: "windows_temp",
    label: "Windows Temp Files",
    description: "Temporary application scratch files safe to purge.",
    total_bytes: 314_572_800,
    item_count: 2,
    safety_level: "safe",
    items: [
      {
        path: "C:\\Users\\tanu\\AppData\\Local\\Temp\\build-cache",
        name: "build-cache",
        category_id: "windows_temp",
        size_bytes: 209_715_200,
        modified_at: "2026-12-10T10:00:00Z",
        is_dir: true,
        safety_level: "safe",
      },
      {
        path: "C:\\Users\\tanu\\AppData\\Local\\Temp\\crash.dmp",
        name: "crash.dmp",
        category_id: "windows_temp",
        size_bytes: 104_857_600,
        modified_at: "2026-12-11T10:00:00Z",
        is_dir: false,
        safety_level: "safe",
      },
    ],
  },
  {
    id: "large_files",
    label: "Large Files",
    description: "Individual files larger than your selected threshold.",
    total_bytes: 524_288_000,
    item_count: 1,
    safety_level: "caution",
    items: [
      {
        path: "C:\\Users\\tanu\\Downloads\\installer.exe",
        name: "installer.exe",
        category_id: "large_files",
        size_bytes: 524_288_000,
        modified_at: "2026-12-12T09:30:00Z",
        is_dir: false,
        safety_level: "caution",
      },
    ],
  },
];

function renderExplorer(initialEntry = "/explorer") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/explorer" element={<Explorer />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Explorer page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(commands.getExplorerRoots).mockResolvedValue(mockRoots);
    vi.mocked(commands.listDirectory).mockImplementation(async (path: string) => {
      if (path === "C:\\") return rootListing;
      if (path === "C:\\Users\\tanu\\Downloads") return downloadsListing;
      if (path === "C:\\Program Files\\Acme") return acmeListing;
      return {
        current_path: path,
        parent_path: "C:\\",
        truncated: false,
        total_size_bytes: 0,
        entries: [],
      };
    });
    vi.mocked(commands.openInNativeExplorer).mockResolvedValue(undefined);
    vi.mocked(commands.launchFile).mockResolvedValue(undefined);
  });

  it("auto-opens the first drive when no ?path= query param is provided and shows drives & quick pins", async () => {
    renderExplorer("/explorer");

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith("C:\\", false, false, null);
    });

    expect(await screen.findByText("Windows")).toBeInTheDocument();
    expect(screen.getAllByText("C:\\").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Projects")).toBeInTheDocument();
    expect(screen.getByText("D:\\")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Downloads" })).toBeInTheDocument();
    expect(screen.getByText("Program Files")).toBeInTheDocument();
    expect(screen.getByText("Hidden")).toBeInTheDocument();
    expect(screen.getByText("System")).toBeInTheDocument();
    expect(screen.getAllByText("Protected OS path — locked").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/reclaim space now/i)).toBeInTheDocument();

    const pagefileRow = screen.getByText("pagefile.sys").closest('[data-entry-row="true"]') as HTMLElement;
    expect(within(pagefileRow).getByRole("button", { name: "Delete pagefile.sys" })).toBeDisabled();
  });

  it("navigates directly to ?path= folder on initial load (Jump to Path)", async () => {
    renderExplorer("/explorer?path=C%3A%5CProgram%20Files%5CAcme");

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Program Files\\Acme",
        false,
        false,
        null
      );
    });

    expect(await screen.findByText("acme.exe")).toBeInTheDocument();
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(breadcrumb).getByRole("button", { name: "Acme" })).toBeInTheDocument();
  });

  it("lists parent directory and highlights matching entry when ?path= points to a file", async () => {
    renderExplorer("/explorer?path=C%3A%5CUsers%5Ctanu%5CDownloads%5Cinstaller.exe");

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads",
        false,
        false,
        null
      );
    });

    const targetCell = await screen.findByText("installer.exe");
    const row = targetCell.closest('[data-entry-row="true"]');
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute("data-highlighted", "true");
    expect(row).toHaveAttribute("aria-current", "true");
    expect(within(row as HTMLElement).getByText("Target")).toBeInTheDocument();
  });

  it("filters current directory instantly and supports Deep Search click-to-jump", async () => {
    const deepResults: FsEntry[] = [
      {
        name: "acme.exe",
        path: "C:\\Program Files\\Acme\\acme.exe",
        is_dir: false,
        is_hidden: false,
        is_system: false,
        size_bytes: 2_048,
        size_calculated: true,
        modified_at: "2026-12-02T11:00:00Z",
        extension: "exe",
        item_count: null,
      },
    ];
    vi.mocked(commands.searchDirectory).mockResolvedValue(deepResults);

    renderExplorer("/explorer?path=C%3A%5CUsers%5Ctanu%5CDownloads");

    expect(await screen.findByText("installer.exe")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();

    const searchInput = screen.getByLabelText("Filter or search folder");
    fireEvent.change(searchInput, { target: { value: "notes" } });

    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByText("installer.exe")).not.toBeInTheDocument();

    // Now test Deep Search for acme
    fireEvent.change(searchInput, { target: { value: "acme" } });
    fireEvent.click(screen.getByRole("button", { name: /deep search/i }));

    await waitFor(() => {
      expect(commands.searchDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads",
        "acme",
        200
      );
    });

    const hitButton = await screen.findByRole("button", { name: /C:\\Program Files\\Acme\\acme\.exe/i });
    expect(hitButton.querySelector(".code-mark")).not.toBeNull();
    fireEvent.click(hitButton);

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Program Files\\Acme",
        false,
        false,
        null
      );
    });

    const acmeText = await screen.findByText("acme.exe");
    expect(acmeText.closest('[data-entry-row="true"]')).toHaveAttribute("data-highlighted", "true");
  });

  it("supports Back, Forward, Address bar navigation, Show hidden, and Open in Windows Explorer", async () => {
    renderExplorer("/explorer?path=C%3A%5C");

    expect(await screen.findByText("Program Files")).toBeInTheDocument();

    const addressBar = screen.getByLabelText("Address bar");
    fireEvent.change(addressBar, { target: { value: "C:\\Users\\tanu\\Downloads" } });
    fireEvent.submit(addressBar.closest("form") as HTMLFormElement);

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads",
        false,
        false,
        null
      );
    });

    expect(await screen.findByText("installer.exe")).toBeInTheDocument();

    // Back to C:\
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => {
      expect(screen.getByText("Program Files")).toBeInTheDocument();
    });

    // Forward to Downloads
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    await waitFor(() => {
      expect(screen.getByText("installer.exe")).toBeInTheDocument();
    });

    // Show hidden toggle
    fireEvent.click(screen.getByLabelText("Show hidden"));
    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads",
        true,
        false,
        null
      );
    });

    // Open in Windows Explorer
    fireEvent.click(screen.getByRole("button", { name: /open in windows explorer/i }));
    expect(commands.openInNativeExplorer).toHaveBeenCalledWith("C:\\Users\\tanu\\Downloads");
  });

  it("calculates folder sizes and updates proportional percentages in the table", async () => {
    const calculated: FolderSizeResult[] = [
      {
        path: "C:\\Users\\tanu\\Downloads\\Archives",
        size_bytes: 200_000_000,
        truncated: false,
      },
      {
        path: "C:\\Users\\tanu\\Downloads\\TempLogs",
        size_bytes: 50_000_000,
        truncated: true,
      },
    ];
    vi.mocked(commands.calculateFolderSizes).mockResolvedValue(calculated);

    renderExplorer("/explorer?path=C%3A%5CUsers%5Ctanu%5CDownloads");

    expect(await screen.findByText("Archives")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /calculate folder sizes/i }));

    await waitFor(() => {
      expect(commands.calculateFolderSizes).toHaveBeenCalledWith([
        "C:\\Users\\tanu\\Downloads\\Archives",
        "C:\\Users\\tanu\\Downloads\\TempLogs",
      ]);
    });

    // Largest item is now Archives (200 MB = 190.7 MB -> 100%)
    const archivesRow = screen.getByText("Archives").closest('[data-entry-row="true"]') as HTMLElement;
    expect(await within(archivesRow).findByText("100%")).toBeInTheDocument();
    expect(within(archivesRow).getByText("190.7 MB")).toBeInTheDocument();

    // installer.exe is 100 MB (50% of 200 MB)
    const installerRow = screen.getByText("installer.exe").closest('[data-entry-row="true"]') as HTMLElement;
    expect(within(installerRow).getByText("50%")).toBeInTheDocument();

    // TempLogs was truncated -> shows "+" indicator
    const tempLogsRow = screen.getByText("TempLogs").closest('[data-entry-row="true"]') as HTMLElement;
    expect(within(tempLogsRow).getByText("+")).toBeInTheDocument();
  });

  it("requires explicit safety confirmation before deleting selected files and reports results", async () => {
    const report: ExplorerDeleteReport = {
      deleted: 1,
      freed_bytes: 100_000_000,
      failed: [],
      moved_to_recycle_bin: false,
      dry_run: true,
    };
    vi.mocked(commands.deleteExplorerPaths).mockResolvedValue(report);

    renderExplorer("/explorer?path=C%3A%5CUsers%5Ctanu%5CDownloads");

    expect(await screen.findByText("installer.exe")).toBeInTheDocument();

    // Select installer.exe
    fireEvent.click(screen.getByLabelText("Select installer.exe"));
    expect(screen.getByText(/1 item selected/i)).toBeInTheDocument();

    // Toggle Permanent Delete & Dry-Run
    fireEvent.click(screen.getByRole("button", { name: "Permanent" }));
    fireEvent.click(screen.getByLabelText("Dry-Run"));

    // Click Clean / Delete Selected -> opens confirmation modal first
    fireEvent.click(screen.getByRole("button", { name: /clean \/ delete selected/i }));
    expect(commands.deleteExplorerPaths).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Confirm Dry-Run Simulation")).toBeInTheDocument();
    expect(within(dialog).getByText("C:\\Users\\tanu\\Downloads\\installer.exe")).toBeInTheDocument();
    expect(dialog.querySelector(".max-h-\\[90svh\\]")).not.toBeNull();

    // Cancel should abort without deleting
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(commands.deleteExplorerPaths).not.toHaveBeenCalled();

    // Re-open and confirm
    fireEvent.click(screen.getByRole("button", { name: /clean \/ delete selected/i }));
    const confirmDialog = screen.getByRole("dialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Run Dry-Run" }));

    await waitFor(() => {
      expect(commands.deleteExplorerPaths).toHaveBeenCalledWith(
        ["C:\\Users\\tanu\\Downloads\\installer.exe"],
        false,
        true
      );
    });

    const banner = await screen.findByRole("status");
    expect(within(banner).getByText(/Dry-Run Report:/i)).toBeInTheDocument();
    expect(within(banner).getByText(/1 item would be removed/i)).toBeInTheDocument();
    expect(banner.querySelector(".strike-highlight")).not.toBeNull();
    const flaggedRow = screen.getByText("installer.exe").closest('[data-entry-row="true"]') as HTMLElement;
    expect(within(flaggedRow).getByText("installer.exe")).toHaveClass("strike-highlight");
  });

  it("supports Disk Cleanup scan, Jump to Folder, and clean flow with freed_bytes & deleted report", async () => {
    vi.mocked(commands.scanDiskCleanup).mockResolvedValue(cleanupCategoriesMock);
    const cleanReport: ExplorerDeleteReport = {
      deleted: 2,
      freed_bytes: 314_572_800,
      failed: [],
      moved_to_recycle_bin: true,
      dry_run: false,
    };
    vi.mocked(commands.cleanDiskTargets).mockResolvedValue(cleanReport);

    renderExplorer("/explorer?tab=cleanup");

    // Configure Developer Caches + 250 MB threshold and scan
    fireEvent.click(screen.getByLabelText("Include Developer Caches"));
    fireEvent.change(screen.getByLabelText("Large File Threshold"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: /scan system junk & large files/i }));

    await waitFor(() => {
      expect(commands.scanDiskCleanup).toHaveBeenCalledWith(true, 250);
    });

    expect(await screen.findByText("Windows Temp Files")).toBeInTheDocument();
    expect(screen.getByText("Large Files")).toBeInTheDocument();
    expect(screen.getByText("safe")).toBeInTheDocument();
    expect(screen.getByText("caution")).toBeInTheDocument();

    // Safe items are pre-selected (2 targets)
    expect(screen.getAllByText(/2 targets selected/i).length).toBeGreaterThanOrEqual(1);

    // Free Selected Space -> confirm dialog -> cleanDiskTargets
    fireEvent.click(screen.getByRole("button", { name: /free selected space/i }));
    expect(commands.cleanDiskTargets).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));

    await waitFor(() => {
      expect(commands.cleanDiskTargets).toHaveBeenCalledWith(
        [
          "C:\\Users\\tanu\\AppData\\Local\\Temp\\build-cache",
          "C:\\Users\\tanu\\AppData\\Local\\Temp\\crash.dmp",
        ],
        true,
        false
      );
    });

    const reportBanner = await screen.findByRole("status");
    expect(within(reportBanner).getByText(/Cleanup Complete: 2 items deleted/i)).toBeInTheDocument();
    const expectedFormattedBytes = (314_572_800).toLocaleString();
    expect(within(reportBanner).getByText(/300\.0 MB/i)).toBeInTheDocument();
    expect(reportBanner.textContent).toContain(`${expectedFormattedBytes} bytes`);
    expect(reportBanner.querySelector(".strike-highlight")).not.toBeNull();

    // Remaining caution item has Jump to Folder button that navigates to browse mode at parent + highlights installer.exe
    const jumpButtons = screen.getAllByRole("button", { name: /jump to folder/i });
    expect(jumpButtons.length).toBeGreaterThan(0);
    fireEvent.click(jumpButtons[0]);

    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads",
        false,
        false,
        null
      );
    });

    const highlighted = (await screen.findByText("installer.exe")).closest('[data-entry-row="true"]');
    expect(highlighted).toHaveAttribute("data-highlighted", "true");
  });

  it("supports Launch file action, folder Open + Up navigation, and category expand/collapse", async () => {
    vi.mocked(commands.scanDiskCleanup).mockResolvedValue(cleanupCategoriesMock);

    renderExplorer("/explorer?path=C%3A%5CUsers%5Ctanu%5CDownloads");

    expect(await screen.findByText("installer.exe")).toBeInTheDocument();

    // Launch file button on installer.exe row
    const installerRow = screen.getByText("installer.exe").closest('[data-entry-row="true"]') as HTMLElement;
    fireEvent.click(within(installerRow).getByRole("button", { name: "Launch" }));
    expect(commands.launchFile).toHaveBeenCalledWith("C:\\Users\\tanu\\Downloads\\installer.exe");

    // Open folder button on Archives row -> navigates into Archives
    const archivesRow = screen.getByText("Archives").closest('[data-entry-row="true"]') as HTMLElement;
    fireEvent.click(within(archivesRow).getByRole("button", { name: "Open" }));
    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith(
        "C:\\Users\\tanu\\Downloads\\Archives",
        false,
        false,
        null
      );
    });
    expect(await screen.findByText("This folder is empty.")).toBeInTheDocument();

    // Up button navigates back to parent (C:\)
    fireEvent.click(screen.getByRole("button", { name: "Up" }));
    await waitFor(() => {
      expect(commands.listDirectory).toHaveBeenCalledWith("C:\\", false, false, null);
    });

    // Switch mode via top Mode Switch tab to Disk Cleanup
    fireEvent.click(screen.getByRole("tab", { name: /disk cleanup/i }));
    fireEvent.click(screen.getByRole("button", { name: /scan system junk & large files/i }));

    expect(await screen.findByText("build-cache")).toBeInTheDocument();

    // Collapse Windows Temp Files category
    fireEvent.click(screen.getByRole("button", { name: "Collapse Windows Temp Files" }));
    expect(screen.queryByText("build-cache")).not.toBeInTheDocument();

    // Expand Windows Temp Files category again
    fireEvent.click(screen.getByRole("button", { name: "Expand Windows Temp Files" }));
    expect(screen.getByText("build-cache")).toBeInTheDocument();
  });

  it("displays an actionable error state when directory listing or cleanup scan fails", async () => {
    vi.mocked(commands.listDirectory).mockRejectedValue(new Error("Access is denied"));
    vi.mocked(commands.scanDiskCleanup).mockRejectedValue(new Error("Disk scan permission error"));

    renderExplorer("/explorer?path=C%3A%5CSystem%20Volume%20Information");

    expect(await screen.findByText("Unable to open path")).toBeInTheDocument();
    expect(screen.getByText("Access is denied")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Refresh" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("tab", { name: /disk cleanup/i }));
    fireEvent.click(screen.getByRole("button", { name: /scan system junk & large files/i }));
    expect(await screen.findByText("Disk scan permission error")).toBeInTheDocument();
  });

  it("highlights cleanup items with .strike-highlight in Dry-Run preview and renders Frost Atlas metrics", async () => {
    vi.mocked(commands.scanDiskCleanup).mockResolvedValue(cleanupCategoriesMock);
    const dryReport: ExplorerDeleteReport = {
      deleted: 2,
      freed_bytes: 314_572_800,
      failed: [],
      moved_to_recycle_bin: true,
      dry_run: true,
    };
    vi.mocked(commands.cleanDiskTargets).mockResolvedValue(dryReport);

    const { container } = renderExplorer("/explorer?tab=cleanup");

    fireEvent.click(screen.getByRole("button", { name: /scan system junk & large files/i }));
    expect(await screen.findByText("build-cache")).toBeInTheDocument();

    expect(container.querySelectorAll(".num-hero").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".code-mark").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText("Dry-Run"));
    fireEvent.click(screen.getByRole("button", { name: /free selected space/i }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Run Dry-Run" }));

    await waitFor(() => {
      expect(commands.cleanDiskTargets).toHaveBeenCalledWith(
        [
          "C:\\Users\\tanu\\AppData\\Local\\Temp\\build-cache",
          "C:\\Users\\tanu\\AppData\\Local\\Temp\\crash.dmp",
        ],
        true,
        true
      );
    });

    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.getByText("build-cache")).toHaveClass("strike-highlight");
    expect(screen.getByText("crash.dmp")).toHaveClass("strike-highlight");
  });
});
