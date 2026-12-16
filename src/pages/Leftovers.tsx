import { FormEvent, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  BookMarked,
  CheckCircle2,
  Crosshair,
  FolderOpen,
  HardDrive,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { CodeMark, FadeGroup, ScrollGlassHeader } from "@/components/ui/code-mark";
import {
  AnimatedCounter,
  ScrollReveal,
  SpotlightBentoCard,
} from "@/components/ui/motion-primitives";
import { NerdModeToggle } from "@/components/ui/nerd-toggle";
import { useNerdMode } from "@/lib/nerd-mode";
import { commands } from "@/lib/tauri";
import { cn, formatBytes, formatBytesOrDash } from "@/lib/utils";
import type { DeleteLeftoversReport, LeftoverItem } from "@/types/system";

type CategoryFilter = "all" | "files" | "registry" | "service" | "scheduled_task";
type SeverityFilter = "all" | LeftoverItem["severity"];

const COVERAGE_ITEMS_NERD = [
  "Files & Folders",
  "Temp Caches",
  "Broken Shortcuts",
  "Registry Keys",
  "Orphaned Services",
  "Scheduled Tasks",
] as const;

const COVERAGE_ITEMS_SIMPLE = [
  "Unused App Folders",
  "Temp Caches",
  "Broken Shortcuts",
  "Old Settings Entries",
  "Missing Background Programs",
  "Broken Scheduled Tasks",
] as const;

const CATEGORY_OPTIONS: readonly CategoryFilter[] = [
  "all",
  "files",
  "registry",
  "service",
  "scheduled_task",
];

const CATEGORY_LABELS_NERD: Record<string, string> = {
  all: "All Categories",
  files: "Files & Folders",
  registry: "Registry",
  service: "Service",
  scheduled_task: "Scheduled Task",
};

const CATEGORY_LABELS_SIMPLE: Record<string, string> = {
  all: "All Categories",
  files: "Unused Files & Folders",
  registry: "Old Settings",
  service: "Missing Background App",
  scheduled_task: "Broken Timed Task",
};

const SEVERITY_OPTIONS: readonly SeverityFilter[] = [
  "all",
  "critical",
  "warning",
  "safe",
];

const SEVERITY_LABELS_NERD: Record<SeverityFilter, string> = {
  all: "All Severities",
  critical: "Critical",
  warning: "Warning",
  safe: "Safe",
};

const SEVERITY_LABELS_SIMPLE: Record<SeverityFilter, string> = {
  all: "All Severities",
  critical: "Important",
  warning: "Check first",
  safe: "Safe to remove",
};

const SEVERITY_STYLES: Record<LeftoverItem["severity"], string> = {
  safe: "text-success border-success/40 bg-success/10 shadow-color-success",
  warning: "text-warning border-warning/40 bg-warning/10 shadow-color-warning",
  critical: "text-destructive border-destructive/40 bg-destructive/10 shadow-color-destructive",
};

const SEVERITY_ICON = {
  safe: ShieldCheck,
  warning: TriangleAlert,
  critical: ShieldAlert,
};

interface DeleteTargetSummary {
  id: number;
  path: string;
}

/**
 * Strips trailing metadata suffixes such as ` (image: C:\...)` or ` [Value: Foo]`
 * while preserving valid parentheses inside registry key names (e.g. `(x86)`).
 */
export function stripRegistryPathMetadata(rawPath: string): string {
  return rawPath.replace(/\s+(?:\(image:|\[value:)[\s\S]*$/i, "").trim();
}

function isRegistryLikePath(rawPath: string): boolean {
  return /^(?:HKLM|HKCU|HKCR|HKU|HKCC|HKEY_)/i.test(rawPath.trim());
}

function formatSimpleLeftoverLabel(item: LeftoverItem): string {
  if (!isRegistryLikePath(item.path)) {
    return item.path;
  }
  const clean = stripRegistryPathMetadata(item.path);
  const parts = clean.split("\\").filter(Boolean);
  if (parts.length >= 2 && item.category === "registry") {
    return `${parts[parts.length - 2]} › ${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] ?? clean;
}

export function Leftovers() {
  const { nerdMode } = useNerdMode();
  const coverageItems = nerdMode ? COVERAGE_ITEMS_NERD : COVERAGE_ITEMS_SIMPLE;
  const categoryLabels = nerdMode ? CATEGORY_LABELS_NERD : CATEGORY_LABELS_SIMPLE;
  const severityLabels = nerdMode ? SEVERITY_LABELS_NERD : SEVERITY_LABELS_SIMPLE;

  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const appParam = searchParams.get("app") ?? "";

  const [appName, setAppName] = useState(appParam);
  const [activeTargetApp, setActiveTargetApp] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [useRecycleBin, setUseRecycleBin] = useState(true);
  const [dryRun, setDryRun] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteReport, setDeleteReport] = useState<DeleteLeftoversReport | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<DeleteTargetSummary[]>([]);

  useEffect(() => {
    if (appParam) {
      setAppName(appParam);
    }
  }, [appParam]);

  useEffect(() => {
    if (!confirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirmOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmOpen]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leftovers"],
    queryFn: commands.getLeftovers,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanLeftovers,
    onSuccess: (result) => {
      setSelected(new Set());
      setConfirmOpen(false);
      setDeleteReport(null);
      setDeleteTargets([]);
      setActiveTargetApp(null);
      queryClient.setQueryData(["leftovers"], result);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const scanAppMutation = useMutation({
    mutationFn: (targetName: string) =>
      commands.scanLeftoversForApp(targetName, null, null),
    onSuccess: (result, targetName) => {
      setSelected(new Set());
      setConfirmOpen(false);
      setDeleteReport(null);
      setDeleteTargets([]);
      setActiveTargetApp(targetName);
      queryClient.setQueryData(["leftovers"], result);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: ({
      ids,
      recycle,
      isDryRun,
    }: {
      ids: number[];
      recycle: boolean;
      isDryRun: boolean;
      targets: DeleteTargetSummary[];
    }) => commands.deleteLeftoverItems(ids, recycle, isDryRun),
    onSuccess: (report, variables) => {
      setDeleteReport(report);
      setDeleteTargets(variables.targets);
      setConfirmOpen(false);
      if (!report.dry_run) {
        setSelected(new Set());
        if (report.failed.length === 0 && report.deleted > 0) {
          const deletedIds = new Set(variables.ids);
          queryClient.setQueryData<LeftoverItem[]>(["leftovers"], (prev) =>
            (prev ?? []).filter((item) => !deletedIds.has(item.id))
          );
        } else if (report.deleted > 0) {
          queryClient.invalidateQueries({ queryKey: ["leftovers"] });
        }
        queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
      }
    },
  });

  const items = useMemo(() => data ?? [], [data]);
  const isScanning = scanMutation.isPending || scanAppMutation.isPending;

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = {
      all: items.length,
      files: 0,
      registry: 0,
      service: 0,
      scheduled_task: 0,
    };
    for (const item of items) {
      if (
        item.category === "files" ||
        item.category === "registry" ||
        item.category === "service" ||
        item.category === "scheduled_task"
      ) {
        counts[item.category] += 1;
      }
    }
    return counts;
  }, [items]);

  const severityCounts = useMemo(() => {
    const counts: Record<SeverityFilter, number> = {
      all: items.length,
      critical: 0,
      warning: 0,
      safe: 0,
    };
    for (const item of items) {
      counts[item.severity] += 1;
    }
    return counts;
  }, [items]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }
      if (severityFilter !== "all" && item.severity !== severityFilter) {
        return false;
      }
      if (q) {
        const hay = `${item.path} ${item.detail ?? ""} ${item.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, categoryFilter, severityFilter, searchQuery]);

  const totalReclaimable = useMemo(
    () => items.reduce((sum, i) => sum + (i.size_bytes ?? 0), 0),
    [items]
  );

  const selectedItems = useMemo(
    () => items.filter((i) => selected.has(i.id)),
    [items, selected]
  );

  const selectedReclaimable = useMemo(
    () => selectedItems.reduce((sum, i) => sum + (i.size_bytes ?? 0), 0),
    [selectedItems]
  );

  const safeShownIds = useMemo(
    () => filtered.filter((i) => i.severity === "safe").map((i) => i.id),
    [filtered]
  );

  const deletedTargetIds = useMemo(() => {
    if (!deleteReport) return new Set<number>();
    const failedText = deleteReport.failed.join("\n").toLowerCase();
    const ids = new Set<number>();
    for (const target of deleteTargets) {
      const cleanPath = stripRegistryPathMetadata(target.path).toLowerCase();
      if (!failedText.includes(cleanPath)) {
        ids.add(target.id);
      }
    }
    return ids;
  }, [deleteReport, deleteTargets]);

  const deletedTargetsForReport = useMemo(
    () => deleteTargets.filter((target) => deletedTargetIds.has(target.id)),
    [deleteTargets, deletedTargetIds]
  );

  const toggle = (id: number) => {
    setConfirmOpen(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectSafe = () => {
    setConfirmOpen(false);
    setSelected(new Set(safeShownIds));
  };

  const selectAllFiltered = () => {
    setConfirmOpen(false);
    setSelected(new Set(filtered.map((i) => i.id)));
  };

  const clearSelection = () => {
    setConfirmOpen(false);
    setSelected(new Set());
  };

  const handleTargetedSweep = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = appName.trim();
    if (!trimmed || isScanning || deleteMutation.isPending) return;
    scanAppMutation.mutate(trimmed);
  };

  const handleDeleteClick = () => {
    if (selected.size === 0 || deleteMutation.isPending) return;
    if (dryRun) {
      deleteMutation.mutate({
        ids: Array.from(selected),
        recycle: useRecycleBin,
        isDryRun: true,
        targets: selectedItems.map((item) => ({ id: item.id, path: item.path })),
      });
      return;
    }
    setConfirmOpen(true);
  };

  const executeConfirmedDelete = () => {
    if (selected.size === 0 || deleteMutation.isPending) return;
    deleteMutation.mutate({
      ids: Array.from(selected),
      recycle: useRecycleBin,
      isDryRun: false,
      targets: selectedItems.map((item) => ({ id: item.id, path: item.path })),
    });
  };

  const hasActiveFilters =
    categoryFilter !== "all" || severityFilter !== "all" || searchQuery.trim() !== "";

  const resetFilters = () => {
    setCategoryFilter("all");
    setSeverityFilter("all");
    setSearchQuery("");
  };

  const hasRiskySelected = selectedItems.some(
    (item) => item.severity === "critical" || item.severity === "warning"
  );

  const activeError =
    (isError && (error instanceof Error ? error.message : "Failed to load leftovers")) ||
    (scanMutation.isError &&
      (scanMutation.error instanceof Error
        ? scanMutation.error.message
        : "Full leftover scan failed")) ||
    (scanAppMutation.isError &&
      (scanAppMutation.error instanceof Error
        ? scanAppMutation.error.message
        : "Targeted app sweep failed")) ||
    (deleteMutation.isError &&
      (deleteMutation.error instanceof Error
        ? deleteMutation.error.message
        : "Leftover deletion failed")) ||
    null;

  return (
    <div className="min-w-0 space-y-5">
      <ScrollGlassHeader
        title="Leftovers"
        tag={activeTargetApp ? `Target: ${activeTargetApp}` : undefined}
        description={
          nerdMode
            ? "Detect orphaned files, dangling registry keys, dead services, and stale scheduled tasks."
            : "Clean up unused files, old settings, and broken shortcuts left behind by removed apps."
        }
        urgentCopy={
          items.length > 0
            ? nerdMode
              ? `Purge orphans now — ${items.length} orphaned item(s) · ${formatBytes(totalReclaimable)} reclaimable`
              : `Ready to clean — ${items.length} leftover item(s) · ${formatBytes(totalReclaimable)} can be freed`
            : nerdMode
              ? "Purge orphans now — run a full sweep or target an uninstalled app"
              : "Run a scan or enter an app name below to check for leftover clutter"
        }
        actions={
          <>
            <NerdModeToggle />
            <Button
              onClick={() => scanMutation.mutate()}
              disabled={isScanning || deleteMutation.isPending}
              className="shrink-0 whitespace-nowrap"
            >
              <RefreshCw
                className={cn("h-4 w-4", scanMutation.isPending && "animate-spin")}
              />
              {scanMutation.isPending ? "Scanning…" : "Scan All Leftovers"}
            </Button>
          </>
        }
      />

      <FadeGroup className="space-y-5">
        {/* KPI Summary Strip */}
        <ScrollReveal delay={0} className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-3">
          <SpotlightBentoCard delay={0} className="min-w-0 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "Orphaned Items" : "Leftover Items"}
              </p>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                <Layers className="h-3.5 w-3.5" />
              </span>
            </div>
            <p className="mt-1.5 text-2xl text-foreground num-hero">
              <AnimatedCounter value={items.length} />
            </p>
          </SpotlightBentoCard>

          <SpotlightBentoCard delay={0.05} className="min-w-0 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "Reclaimable Space" : "Space You Can Free"}
              </p>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-primary/30 bg-primary/12 text-primary">
                <HardDrive className="h-3.5 w-3.5" />
              </span>
            </div>
            <p className="mt-1.5 text-2xl text-foreground num-hero">
              <AnimatedCounter
                value={totalReclaimable}
                format={(v) => `${formatBytes(v)} total`}
              />
            </p>
          </SpotlightBentoCard>

          <SpotlightBentoCard delay={0.1} className="min-w-0 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "Safe to Purge" : "Safe to Remove"}
              </p>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5" />
              </span>
            </div>
            <p className="mt-1.5 text-2xl text-foreground num-hero">
              <AnimatedCounter value={severityCounts.safe} />
            </p>
          </SpotlightBentoCard>
        </ScrollReveal>

        {/* Active Sweep Coverage */}
        <ScrollReveal delay={0.04}>
          <div className="frost-panel space-y-2 rounded-xl px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                {nerdMode ? "Active Sweep Coverage:" : "What Sentinel Checks:"}
              </span>
              {coverageItems.map((label) => (
                <span
                  key={label}
                  className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground/85"
                >
                  {label}
                </span>
              ))}
            </div>
            {!nerdMode && (
              <p className="text-muted-foreground">
                Your active and downloaded apps are protected automatically — only unused leftovers from removed programs are shown.
              </p>
            )}
          </div>
        </ScrollReveal>

        {/* Targeted App Sweep Bar */}
        <ScrollReveal delay={0.08}>
          <div className="frost-panel rounded-xl p-4">
            <form
              onSubmit={handleTargetedSweep}
              className="flex min-w-0 flex-col gap-2.5 sm:flex-row sm:items-center"
            >
              <div className="flex shrink-0 items-center gap-2 text-xs font-medium text-foreground">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                  <Crosshair className="h-3.5 w-3.5" />
                </span>
                <span>Targeted App Sweep</span>
              </div>
              <div className="relative min-w-0 flex-1">
                <input
                  type="text"
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  aria-label="Target app name"
                  placeholder="Enter application name (e.g. Discord, Steam, Adobe)…"
                  className="w-full rounded-lg border border-input bg-background/80 px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <Button
                type="submit"
                variant="secondary"
                disabled={!appName.trim() || isScanning || deleteMutation.isPending}
                className="shrink-0 whitespace-nowrap"
              >
                <Crosshair
                  className={cn("h-3.5 w-3.5", scanAppMutation.isPending && "animate-pulse")}
                />
                {scanAppMutation.isPending ? "Sweeping…" : "Scan App Leftovers"}
              </Button>
            </form>
          </div>
        </ScrollReveal>

        {/* Category, Severity & Search Filters */}
        <ScrollReveal delay={0.12}>
          <div className="frost-panel space-y-3 rounded-xl p-4">
            <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label="Filter by category"
              >
                {CATEGORY_OPTIONS.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    aria-pressed={categoryFilter === cat}
                    onClick={() => setCategoryFilter(cat)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      categoryFilter === cat
                        ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                        : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                    )}
                  >
                    <span>{categoryLabels[cat]}</span>
                    <span className="opacity-80 num-hero">({categoryCounts[cat]})</span>
                  </button>
                ))}
              </div>

              <div className="flex w-full min-w-0 items-center gap-2 lg:w-auto">
                <div className="relative min-w-0 flex-1 lg:w-64">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Search leftovers"
                    placeholder={nerdMode ? "Search path, detail, or category…" : "Search name or description…"}
                    className="w-full rounded-lg border border-input bg-background/80 py-1.5 pl-8 pr-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                {hasActiveFilters && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetFilters}
                    className="shrink-0 whitespace-nowrap"
                  >
                    Reset Filters
                  </Button>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label="Filter by severity"
              >
                {SEVERITY_OPTIONS.map((sev) => (
                  <button
                    key={sev}
                    type="button"
                    aria-pressed={severityFilter === sev}
                    onClick={() => setSeverityFilter(sev)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      severityFilter === sev
                        ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                        : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                    )}
                  >
                    <span>{severityLabels[sev]}</span>
                    <span className="opacity-80 num-hero">({severityCounts[sev]})</span>
                  </button>
                ))}
              </div>

              {/* Selection & Deletion Action Bar */}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={selectSafe}
                  disabled={safeShownIds.length === 0}
                >
                  Select Safe ({safeShownIds.length})
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={selectAllFiltered}
                  disabled={filtered.length === 0}
                >
                  Select All Shown
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={clearSelection}
                  disabled={selected.size === 0}
                >
                  Clear
                </Button>

                <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-border/40 bg-background/60 px-2.5 py-1.5 text-xs font-medium text-foreground">
                  <input
                    type="checkbox"
                    checked={useRecycleBin}
                    onChange={(e) => setUseRecycleBin(e.target.checked)}
                    className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <span>{nerdMode ? "Recycle Bin" : "Move to Recycle Bin"}</span>
                </label>

                <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-border/40 bg-background/60 px-2.5 py-1.5 text-xs font-medium text-foreground">
                  <input
                    type="checkbox"
                    checked={dryRun}
                    onChange={(e) => {
                      setDryRun(e.target.checked);
                      if (e.target.checked) setConfirmOpen(false);
                    }}
                    className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <span>{nerdMode ? "Dry-Run" : "Preview First"}</span>
                </label>

                <Button
                  variant={dryRun ? "secondary" : "destructive"}
                  size="sm"
                  onClick={handleDeleteClick}
                  disabled={selected.size === 0 || deleteMutation.isPending}
                  className={cn(
                    "shrink-0 whitespace-nowrap",
                    !dryRun && selected.size > 0 && "shadow-color-destructive"
                  )}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span className="num-hero">
                    {deleteMutation.isPending
                      ? "Processing…"
                      : dryRun
                        ? `Clean Selected (${selected.size}) · ${nerdMode ? "Dry-Run" : "Preview First"}`
                        : `Clean Selected (${selected.size})`}
                  </span>
                </Button>
              </div>
            </div>
          </div>
        </ScrollReveal>

        {/* Confirmation Modal for non-dry-run deletion */}
        {confirmOpen && !dryRun && selected.size > 0 && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
            role="dialog"
            aria-modal="true"
            aria-labelledby="leftovers-confirm-title"
          >
            <div className="glass-strong max-h-[90svh] w-full max-w-lg space-y-4 overflow-y-auto overflow-x-hidden rounded-xl p-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-0.5 text-xs font-semibold text-destructive shadow-color-destructive">
                    {nerdMode ? "Purge orphans now" : "Confirm cleanup"}
                  </span>
                  <h2 id="leftovers-confirm-title" className="text-sm font-semibold text-foreground">
                    Confirm deletion of {selected.size} leftover item(s) ({formatBytes(selectedReclaimable)})
                  </h2>
                </div>
                <button
                  type="button"
                  aria-label="Close confirmation dialog"
                  onClick={() => !deleteMutation.isPending && setConfirmOpen(false)}
                  className="shrink-0 whitespace-nowrap rounded-md p-1.5 text-muted-foreground hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="space-y-2 text-xs">
                <p className="font-normal text-muted-foreground">
                  {useRecycleBin
                    ? "Files and folders will be moved to the Windows Recycle Bin."
                    : "Recycle Bin is disabled — files and folders will be permanently deleted."}{" "}
                  {nerdMode ? (
                    <>
                      Registry and service entries are automatically backed up to{" "}
                      <CodeMark>.reg</CodeMark> files before removal.
                    </>
                  ) : (
                    "Old app settings are automatically backed up before removal."
                  )}
                </p>
                {hasRiskySelected && (
                  <p className="rounded-lg border border-warning/40 bg-warning/10 p-2.5 font-medium text-warning shadow-color-warning">
                    {nerdMode
                      ? "Warning: your selection includes Warning or Critical entries. Verify paths before proceeding."
                      : "Heads up: your selection includes items marked Check first or Important. Double-check before removing."}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirmOpen(false)}
                  disabled={deleteMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={executeConfirmedDelete}
                  disabled={deleteMutation.isPending}
                >
                  {deleteMutation.isPending ? "Purging…" : "Confirm Delete"}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Error Banner */}
        {activeError && (
          <div className="frost-panel flex items-center gap-3 rounded-xl border-destructive/40 bg-destructive/10 p-3.5 text-sm text-destructive shadow-color-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="min-w-0 break-all">{activeError}</span>
          </div>
        )}

        {/* Deletion Report Banner */}
        {deleteReport && (
          <div
            className={cn(
              "frost-panel space-y-2.5 rounded-xl border p-4 text-xs",
              deleteReport.failed.length > 0
                ? "border-warning/40 bg-warning/10 shadow-color-warning"
                : deleteReport.dry_run
                  ? "border-primary/40 bg-primary/10 shadow-color-primary"
                  : "border-success/40 bg-success/10 shadow-color-success"
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <CheckCircle2
                  className={cn(
                    "h-4 w-4 shrink-0",
                    deleteReport.failed.length > 0
                      ? "text-warning"
                      : deleteReport.dry_run
                        ? "text-primary"
                        : "text-success"
                  )}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {deleteReport.dry_run
                      ? nerdMode
                        ? "Dry-Run Preview"
                        : "Preview First Report"
                      : "Deletion Report"}
                  </span>
                  <span className="shrink-0 whitespace-nowrap rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide text-primary shadow-color-primary">
                    {deleteReport.dry_run ? (nerdMode ? "Dry-Run" : "Preview") : "Executed"}
                  </span>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss report"
                onClick={() => {
                  setDeleteReport(null);
                  setDeleteTargets([]);
                }}
                className="shrink-0 whitespace-nowrap rounded p-1 text-muted-foreground hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
              <span>
                <strong
                  className={cn(
                    "text-foreground num-hero",
                    (deleteReport.dry_run || deleteReport.failed.length > 0) &&
                      deleteReport.deleted > 0 &&
                      "strike-highlight"
                  )}
                >
                  {deleteReport.deleted}
                </strong>{" "}
                {deleteReport.dry_run ? "item(s) would be deleted" : "item(s) deleted"}
              </span>
              <span>
                Recycle Bin:{" "}
                <strong className="text-foreground">
                  {deleteReport.moved_to_recycle_bin ? "Yes" : "No (Permanent)"}
                </strong>
              </span>
              <span>
                Registry Backups:{" "}
                <strong className="text-foreground num-hero">
                  {deleteReport.backup_files.length}
                </strong>
              </span>
              <span>
                Failed:{" "}
                <strong className="text-foreground num-hero">
                  {deleteReport.failed.length}
                </strong>
              </span>
            </div>

            {!deleteReport.dry_run &&
              deleteReport.failed.length === 0 &&
              deletedTargetsForReport.length > 0 && (
                <div className="space-y-1 rounded-lg border border-border/30 bg-background/60 p-2.5">
                  <p className="font-medium text-foreground">Purged targets:</p>
                  <div className="space-y-1">
                    {deletedTargetsForReport.map((target) => (
                      <div key={target.id} className="min-w-0">
                        <CodeMark className="strike-highlight">{target.path}</CodeMark>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            {deleteReport.backup_files.length > 0 && (
              <div className="space-y-1 rounded-lg border border-border/30 bg-background/60 p-2.5">
                <p className="font-medium text-foreground">Backup files created:</p>
                {deleteReport.backup_files.map((file, idx) => (
                  <div key={idx} className="min-w-0">
                    <CodeMark>{file}</CodeMark>
                  </div>
                ))}
              </div>
            )}

            {deleteReport.failed.length > 0 && (
              <div className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 shadow-color-destructive">
                <p className="font-medium text-destructive">
                  {deleteReport.failed.length} item(s) could not be deleted:
                </p>
                {deleteReport.failed.map((failure, idx) => (
                  <div key={idx} className="min-w-0">
                    <CodeMark>{failure}</CodeMark>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {isLoading && (
          <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
            Loading cached leftovers…
          </div>
        )}

        {!isLoading && items.length === 0 && !isScanning && (
          <div className="frost-panel rounded-xl py-10 text-center text-sm text-muted-foreground">
            No leftovers cached yet. Run{" "}
            <span className="font-medium text-foreground">Scan All Leftovers</span> or enter an
            application in <span className="font-medium text-foreground">Targeted App Sweep</span>.
          </div>
        )}

        {!isLoading && items.length > 0 && filtered.length === 0 && (
          <div className="frost-panel rounded-xl py-8 text-center text-sm text-muted-foreground">
            No leftovers match the active category, severity, or search filters.
          </div>
        )}

        <div className="space-y-2.5">
          {filtered.map((item) => {
            const Icon = SEVERITY_ICON[item.severity];
            const cleanRegPath = stripRegistryPathMetadata(item.path);
            const isDeletedInReport = deletedTargetIds.has(item.id);
            return (
              <div
                key={item.id}
                className="frost-panel flex flex-col gap-3 rounded-xl p-4 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.path}`}
                    className="mt-1.5 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    checked={selected.has(item.id)}
                    onChange={() => toggle(item.id)}
                  />
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide text-foreground/85">
                        {categoryLabels[item.category] ?? item.category}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide",
                          SEVERITY_STYLES[item.severity]
                        )}
                      >
                        {severityLabels[item.severity]}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground num-hero">
                        {formatBytesOrDash(item.size_bytes)}
                      </span>
                    </div>

                    <div className="min-w-0">
                      {nerdMode || !isRegistryLikePath(item.path) ? (
                        <CodeMark className={cn(isDeletedInReport && "strike-highlight")}>
                          {item.path}
                        </CodeMark>
                      ) : (
                        <span
                          className={cn(
                            "text-sm font-medium text-foreground",
                            isDeletedInReport && "strike-highlight"
                          )}
                        >
                          {formatSimpleLeftoverLabel(item)}
                        </span>
                      )}
                    </div>

                    {item.detail && (
                      <p className="text-xs font-normal text-muted-foreground">{item.detail}</p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pl-3">
                  {item.category === "files" && (
                    <Button variant="outline" size="sm" asChild>
                      <Link to={`/explorer?path=${encodeURIComponent(item.path)}`}>
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>{nerdMode ? "Jump to Path" : "Open Folder"}</span>
                      </Link>
                    </Button>
                  )}

                  {(item.category === "registry" || item.category === "service") && (
                    <Button variant="outline" size="sm" asChild>
                      <Link
                        to={`/registry?path=${encodeURIComponent(cleanRegPath)}&tab=editor`}
                      >
                        <BookMarked className="h-3.5 w-3.5" />
                        <span>{nerdMode ? "Inspect in Registry" : "View Setting"}</span>
                      </Link>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </FadeGroup>
    </div>
  );
}
