import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/pages/Dashboard";
import { commands } from "@/lib/tauri";
import type { DashboardSummary } from "@/types/system";

vi.mock("@/lib/tauri", () => ({
  commands: {
    getDashboardSummary: vi.fn(),
  },
}));

const mockGetDashboardSummary = vi.mocked(commands.getDashboardSummary);

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderDashboard() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/"]}>
        <Dashboard />
        <LocationDisplay />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function makeSummary(overrides?: Partial<DashboardSummary>): DashboardSummary {
  return {
    metrics: {
      cpu_usage_percent: 23.4,
      cpu_brand: "AMD Ryzen 7 7800X3D",
      cpu_core_count: 16,
      total_memory_bytes: 16 * 1024 ** 3,
      used_memory_bytes: 8 * 1024 ** 3,
      total_swap_bytes: 4 * 1024 ** 3,
      used_swap_bytes: 512 * 1024 ** 2,
      disks: [
        {
          mount_point: "C:\\",
          volume_name: "Windows",
          file_system: "NTFS",
          total_bytes: 500 * 1024 ** 3,
          available_bytes: 250 * 1024 ** 3,
          is_removable: false,
        },
        {
          mount_point: "D:\\",
          volume_name: "BackupUSB",
          file_system: "exFAT",
          total_bytes: 200 * 1024 ** 3,
          available_bytes: 100 * 1024 ** 3,
          is_removable: true,
        },
      ],
      os_name: "Windows",
      os_version: "11 Pro",
      kernel_version: "10.0.22631",
      host_name: "WORKSTATION-01",
      uptime_seconds: 90060,
      collected_at: "2026-03-15T10:00:00Z",
    },
    health: {
      storage_score: 82,
      memory_score: 74,
      startup_score: 91,
      privacy_score: 88,
      overall_score: 84,
    },
    installed_app_count: 64,
    startup_item_count: 9,
    running_service_count: 112,
    leftover_item_count: 14,
    registry_issue_count: 6,
    reclaimable_bytes: 2 * 1024 ** 3,
    action_log_count: 42,
    backup_count: 7,
    last_scan_at: "2026-03-15T09:45:00Z",
    ...overrides,
  };
}

describe("Dashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders loading state while fetching telemetry", () => {
    mockGetDashboardSummary.mockImplementation(() => new Promise(() => {}));
    renderDashboard();

    expect(screen.getByText("Scanning system…")).toBeInTheDocument();
  });

  it("renders error state and retries when clicking Retry", async () => {
    mockGetDashboardSummary
      .mockRejectedValueOnce(new Error("RPC channel offline"))
      .mockResolvedValueOnce(makeSummary());

    renderDashboard();

    expect(await screen.findByText("Failed to load system metrics")).toBeInTheDocument();
    expect(screen.getByText("RPC channel offline")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("WORKSTATION-01")).toBeInTheDocument();
    expect(mockGetDashboardSummary).toHaveBeenCalledTimes(2);
  });

  it("renders health breakdown bars, telemetry cards, and disk breakdown", async () => {
    mockGetDashboardSummary.mockResolvedValue(makeSummary());
    const { container } = renderDashboard();

    expect(await screen.findByText("WORKSTATION-01")).toBeInTheDocument();
    expect(screen.getByText("84")).toBeInTheDocument();
    expect(screen.getByText("Optimal")).toBeInTheDocument();

    // All 4 health breakdown progress bars
    expect(screen.getByRole("progressbar", { name: "Storage" })).toHaveAttribute("aria-valuenow", "82");
    expect(screen.getByRole("progressbar", { name: "Memory" })).toHaveAttribute("aria-valuenow", "74");
    expect(screen.getByRole("progressbar", { name: "Startup Load" })).toHaveAttribute("aria-valuenow", "91");
    expect(screen.getByRole("progressbar", { name: "System Hygiene" })).toHaveAttribute("aria-valuenow", "88");

    // Live CPU / RAM / Primary Storage metrics
    expect(screen.getByText("23.4%")).toBeInTheDocument();
    expect(screen.getByText("AMD Ryzen 7 7800X3D · 16 cores")).toBeInTheDocument();
    expect(screen.getByText("8.0 GB / 16.0 GB")).toBeInTheDocument();
    expect(screen.getByText("250.0 GB / 500.0 GB on")).toBeInTheDocument();

    // Disks breakdown and CodeMark mount points
    const codeMarks = Array.from(container.querySelectorAll("code.code-mark")).map(
      (node) => node.textContent
    );
    expect(codeMarks).toContain("WORKSTATION-01");
    expect(codeMarks).toContain("C:\\");
    expect(codeMarks).toContain("D:\\");
    expect(codeMarks).toContain("NTFS");
    expect(codeMarks).toContain("exFAT");

    expect(screen.getByText("250.0 GB free")).toBeInTheDocument();
    expect(screen.getByText("100.0 GB free")).toBeInTheDocument();
    expect(screen.getByText("Removable")).toBeInTheDocument();
    expect(screen.getByText("2.0 GB reclaimable")).toBeInTheDocument();
  });

  it("applies Frost Atlas design system rules, preview visual, and unified cobalt hue", async () => {
    mockGetDashboardSummary.mockResolvedValue(
      makeSummary({
        leftover_item_count: 0,
        registry_issue_count: 0,
        backup_count: 0,
        reclaimable_bytes: 0,
      })
    );
    const { container } = renderDashboard();

    await screen.findByText("WORKSTATION-01");

    // Sentinel preview SVG visual
    const previewImg = screen.getByAltText("Sentinel Frost Atlas system preview");
    expect(previewImg).toHaveAttribute("src", "/sentinel-preview.svg");

    // Urgent actionable copy & Protect system first CTA
    expect(
      screen.getByText(/System clear — Protect system first with restore checkpoints/i)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Protect system first" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/safety");

    // ScoreRing uses unified cobalt primary hue (no gradients)
    const ringCircles = container.querySelectorAll("svg circle");
    expect(ringCircles[1]).toHaveAttribute("stroke", "hsl(var(--primary))");
    expect(container.querySelector("linearGradient, radialGradient")).toBeNull();

    // Hero zero metrics use .num-hero
    const heroZeroes = Array.from(container.querySelectorAll(".num-hero")).filter(
      (el) => el.textContent === "0"
    );
    expect(heroZeroes.length).toBeGreaterThanOrEqual(3);

    // Every button has whitespace-nowrap, shrink-0, and focus ring
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.className).toContain("whitespace-nowrap");
      expect(button.className).toContain("shrink-0");
      expect(button.className).toContain("focus-visible:ring-2");
      expect(button.className).toContain("focus-visible:ring-ring");
    }

    // No thin small text, gradients, or horizontal overflow tables
    expect(container.innerHTML).not.toMatch(/text-\[10px\]|text-\[11px\]|font-light|bg-gradient-|overflow-x-auto/);
  });

  it("navigates via quick actions, inventory cards, and disk Explorer buttons", async () => {
    mockGetDashboardSummary.mockResolvedValue(makeSummary());
    renderDashboard();

    await screen.findByText("WORKSTATION-01");

    // Urgent badges on inventory cards with findings
    expect(screen.getByText("Reclaim now")).toBeInTheDocument();
    expect(screen.getByText("Action required")).toBeInTheDocument();

    // Quick actions
    fireEvent.click(screen.getByRole("button", { name: "Scan Disk Cleanup" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/explorer?tab=cleanup");

    fireEvent.click(screen.getByRole("button", { name: "Open Explorer" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/explorer");

    fireEvent.click(screen.getByRole("button", { name: "Safety Center" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/safety");

    // Inventory cards
    fireEvent.click(screen.getByRole("button", { name: /Installed Programs/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/apps");

    fireEvent.click(screen.getByRole("button", { name: /Startup Apps/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/startup");

    fireEvent.click(screen.getByRole("button", { name: /Leftovers & Reclaimable Space/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/leftovers");

    fireEvent.click(screen.getByRole("button", { name: /Registry Issues/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/registry");

    fireEvent.click(screen.getByRole("button", { name: /Safety Backups/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/safety");

    // Disk Browse in Explorer buttons
    const browseButtons = screen.getAllByRole("button", { name: "Browse in Explorer" });
    expect(browseButtons).toHaveLength(2);

    fireEvent.click(browseButtons[0]);
    expect(screen.getByTestId("location")).toHaveTextContent("/explorer?path=C%3A%5C");

    fireEvent.click(browseButtons[1]);
    expect(screen.getByTestId("location")).toHaveTextContent("/explorer?path=D%3A%5C");
  });

  it("handles zero disks gracefully", async () => {
    const base = makeSummary();
    mockGetDashboardSummary.mockResolvedValue({
      ...base,
      metrics: {
        ...base.metrics,
        disks: [],
      },
    });

    renderDashboard();

    await waitFor(() => {
      expect(screen.getByText("N/A")).toBeInTheDocument();
    });
    expect(screen.getByText("No disks detected.")).toBeInTheDocument();
  });
});
