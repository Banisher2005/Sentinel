import { FormEvent, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  BookMarked,
  CheckCircle2,
  Crosshair,
  FolderOpen,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import { formatBytes, formatBytesOrDash } from "@/lib/utils";
import type { DeleteLeftoversReport, LeftoverItem } from "@/types/system";

type CategoryFilter = "all" | "files" | "registry" | "service" | "scheduled_task";
type SeverityFilter = "all" | LeftoverItem["severity"];

const COVERAGE_ITEMS = [
  "Files & Folders",
  "Temp Caches",
  "Broken Shortcuts",
  "Registry Keys",
  "Orphaned Services",
  "Scheduled Tasks",
] as const;

const CATEGORY_OPTIONS: readonly CategoryFilter[] = [
  "all",
  "files",
  "registry",
  "service",
  "scheduled_task",
];

const CATEGORY_LABELS: Record<string, string> = {
  all: "All Categories",
  files: "Files & Folders",
  registry: "Registry",
  service: "Service",
  scheduled_task: "Scheduled Tasks",
};

const SEVERITY_OPTIONS: readonly SeverityFilter[] = [
  "all",
  "critical",
  "warning",
  "safe",
];

const SEVERITY_LABELS: Record<SeverityFilter, string> = {
  all: "All Severities",
  critical: "Critical",
  warning: "Warning",
  safe: "Safe",
};

const SEVERITY_STYLES: Record<LeftoverItem["severity"], string> = {
  safe: "text-success border-success/40 bg-success/10",
  warning: "text-warning border-warning/40 bg-warning/10",
  critical: "text-destructive border-destructive/40 bg-destructive/10",
};

const SEVERITY_ICON = {
  safe: ShieldCheck,
  warning: TriangleAlert,
  critical: ShieldAlert,
};

/**
 * Strips trailing metadata suffixes such as ` (image: C:\...)` or ` [Value: Foo]`
 * while preserving valid parentheses inside registry key names (e.g. `(x86)`).
 */
export function stripRegistryPathMetadata(rawPath: string): string {
  return rawPath.replace(/\s+(?:\(image:|\[value:)[\s\S]*$/i, "").trim();
}

export function Leftovers() {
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

  useEffect(() => {
    if (appParam) {
      setAppName(appParam);
    }
  }, [appParam]);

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
    }) => commands.deleteLeftoverItems(ids, recycle, isDryRun),
    onSuccess: (report, variables) => {
      setDeleteReport(report);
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
    });
  };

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
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Leftovers</h1>
            {activeTargetApp && (
              <span className="rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                Target: {activeTargetApp}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground tabular-nums">
            {items.length > 0
              ? `${items.length} item(s) found · ${formatBytes(totalReclaimable)} reclaimable`
              : "No leftover scan results loaded"}
          </p>
        </div>

        <Button
          onClick={() => scanMutation.mutate()}
          disabled={isScanning || deleteMutation.isPending}
        >
          <RefreshCw
            className={`h-4 w-4 ${scanMutation.isPending ? "animate-spin" : ""}`}
          />
          {scanMutation.isPending ? "Scanning…" : "Scan All Leftovers"}
        </Button>
      </div>

      {/* Real Coverage Summary */}
      <Card className="border-border/70 bg-muted/35">
        <CardContent className="flex flex-wrap items-center gap-2 py-3 text-xs">
          <span className="font-medium text-foreground">Active Sweep Coverage:</span>
          {COVERAGE_ITEMS.map((label) => (
            <span
              key={label}
              className="rounded-md border border-border/70 bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              {label}
            </span>
          ))}
        </CardContent>
      </Card>

      {/* Targeted App Sweep Bar */}
      <Card className="glass">
        <CardContent className="p-3.5">
          <form
            onSubmit={handleTargetedSweep}
            className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
          >
            <div className="flex items-center gap-2 text-xs font-medium text-foreground sm:shrink-0">
              <Crosshair className="h-4 w-4 text-primary" />
              <span>Targeted App Sweep</span>
            </div>
            <div className="relative flex-1">
              <input
                type="text"
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                aria-label="Target app name"
                placeholder="Enter application name (e.g. Discord, Steam, Adobe)…"
                className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              disabled={!appName.trim() || isScanning || deleteMutation.isPending}
            >
              <Crosshair
                className={`h-3.5 w-3.5 ${scanAppMutation.isPending ? "animate-pulse" : ""}`}
              />
              {scanAppMutation.isPending ? "Sweeping…" : "Scan App Leftovers"}
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Category, Severity & Search Filters */}
      <div className="space-y-3">
        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by category">
            {CATEGORY_OPTIONS.map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={categoryFilter === cat}
                onClick={() => setCategoryFilter(cat)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  categoryFilter === cat
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-input bg-background/70 text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                <span>{CATEGORY_LABELS[cat]}</span>
                <span className="tabular-nums opacity-75">({categoryCounts[cat]})</span>
              </button>
            ))}
          </div>

          <div className="relative w-full lg:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search leftovers"
              placeholder="Search path, detail, or category…"
              className="w-full rounded-lg border border-input bg-background py-1.5 pl-8 pr-3 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by severity">
            {SEVERITY_OPTIONS.map((sev) => (
              <button
                key={sev}
                type="button"
                aria-pressed={severityFilter === sev}
                onClick={() => setSeverityFilter(sev)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  severityFilter === sev
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-input bg-background/70 text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                <span>{SEVERITY_LABELS[sev]}</span>
                <span className="tabular-nums opacity-75">({severityCounts[sev]})</span>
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

            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={useRecycleBin}
                onChange={(e) => setUseRecycleBin(e.target.checked)}
              />
              <span>Recycle Bin</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => {
                  setDryRun(e.target.checked);
                  if (e.target.checked) setConfirmOpen(false);
                }}
              />
              <span>Dry-Run</span>
            </label>

            <Button
              variant={dryRun ? "secondary" : "destructive"}
              size="sm"
              onClick={handleDeleteClick}
              disabled={selected.size === 0 || deleteMutation.isPending}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {deleteMutation.isPending
                  ? "Processing…"
                  : dryRun
                    ? `Delete Selected (${selected.size}) · Dry-Run`
                    : `Delete Selected (${selected.size})`}
              </span>
            </Button>
          </div>
        </div>
      </div>

      {/* Confirmation Guardrail Panel for non-dry-run deletion */}
      {confirmOpen && !dryRun && selected.size > 0 && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardContent className="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center">
            <div className="space-y-1 text-xs">
              <p className="font-semibold text-foreground">
                Confirm deletion of {selected.size} leftover item(s) ({formatBytes(selectedReclaimable)})
              </p>
              <p className="text-muted-foreground">
                {useRecycleBin
                  ? "Files and folders will be moved to the Windows Recycle Bin."
                  : "Recycle Bin is disabled — files and folders will be permanently deleted."}
                {" "}Registry and service entries are automatically backed up to{" "}
                <span className="font-mono">.reg</span> files before removal.
              </p>
              {hasRiskySelected && (
                <p className="font-medium text-warning">
                  Warning: your selection includes Warning or Critical entries. Verify paths before proceeding.
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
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
                Confirm Delete
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Error Banner */}
      {activeError && (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex items-center gap-3 py-3.5 text-sm text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{activeError}</span>
          </CardContent>
        </Card>
      )}

      {/* Deletion Report Banner */}
      {deleteReport && (
        <Card
          className={
            deleteReport.failed.length > 0
              ? "border-warning/50 bg-warning/10"
              : deleteReport.dry_run
                ? "border-primary/40 bg-primary/5"
                : "border-success/40 bg-success/10"
          }
        >
          <CardContent className="space-y-2.5 p-4 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <CheckCircle2
                  className={`h-4 w-4 shrink-0 ${
                    deleteReport.failed.length > 0
                      ? "text-warning"
                      : deleteReport.dry_run
                        ? "text-primary"
                        : "text-success"
                  }`}
                />
                <div>
                  <span className="text-sm font-semibold text-foreground">
                    {deleteReport.dry_run ? "Dry-Run Preview" : "Deletion Report"}
                  </span>
                  <span className="ml-2 rounded-full border border-border bg-background/80 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {deleteReport.dry_run ? "Dry-Run" : "Executed"}
                  </span>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss report"
                onClick={() => setDeleteReport(null)}
                className="rounded p-1 text-muted-foreground hover:bg-background/60 hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
              <span>
                <strong className="text-foreground">{deleteReport.deleted}</strong>{" "}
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
                <strong className="text-foreground">{deleteReport.backup_files.length}</strong>
              </span>
              <span>
                Failed: <strong className="text-foreground">{deleteReport.failed.length}</strong>
              </span>
            </div>

            {deleteReport.backup_files.length > 0 && (
              <div className="space-y-1 rounded-lg border border-border/60 bg-background/70 p-2.5">
                <p className="font-medium text-foreground">Backup files created:</p>
                {deleteReport.backup_files.map((file, idx) => (
                  <p key={idx} className="break-all font-mono text-[11px] text-muted-foreground">
                    {file}
                  </p>
                ))}
              </div>
            )}

            {deleteReport.failed.length > 0 && (
              <div className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5">
                <p className="font-medium text-destructive">
                  {deleteReport.failed.length} item(s) could not be deleted:
                </p>
                {deleteReport.failed.map((failure, idx) => (
                  <p key={idx} className="break-all font-mono text-[11px] text-foreground">
                    {failure}
                  </p>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {isLoading && (
        <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          Loading cached leftovers…
        </div>
      )}

      {!isLoading && items.length === 0 && !isScanning && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No leftovers cached yet. Run{" "}
            <span className="font-medium text-foreground">Scan All Leftovers</span> or enter an
            application in <span className="font-medium text-foreground">Targeted App Sweep</span>.
          </CardContent>
        </Card>
      )}

      {!isLoading && items.length > 0 && filtered.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-8 text-center text-sm text-muted-foreground">
            <p>No leftovers match the active category, severity, or search filters.</p>
            <Button variant="outline" size="sm" onClick={resetFilters}>
              Reset Filters
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {filtered.map((item) => {
          const Icon = SEVERITY_ICON[item.severity];
          const cleanRegPath = stripRegistryPathMetadata(item.path);
          return (
            <Card key={item.id} className="glass">
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.path}`}
                    className="mt-1.5"
                    checked={selected.has(item.id)}
                    onChange={() => toggle(item.id)}
                  />
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${SEVERITY_STYLES[item.severity]}`}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-secondary-foreground">
                        {CATEGORY_LABELS[item.category] ?? item.category}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${SEVERITY_STYLES[item.severity]}`}
                      >
                        {item.severity}
                      </span>
                      <span className="text-xs font-medium text-muted-foreground tabular-nums">
                        {formatBytesOrDash(item.size_bytes)}
                      </span>
                    </div>

                    <p className="mt-1.5 break-all font-mono text-xs text-foreground sm:text-sm">
                      {item.path}
                    </p>

                    {item.detail && (
                      <p className="mt-1 text-xs text-muted-foreground">{item.detail}</p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pl-3">
                  {item.category === "files" && (
                    <Button variant="outline" size="sm" asChild>
                      <Link to={`/explorer?path=${encodeURIComponent(item.path)}`}>
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>Jump to Path</span>
                      </Link>
                    </Button>
                  )}

                  {(item.category === "registry" || item.category === "service") && (
                    <Button variant="outline" size="sm" asChild>
                      <Link
                        to={`/registry?path=${encodeURIComponent(cleanRegPath)}&tab=editor`}
                      >
                        <BookMarked className="h-3.5 w-3.5" />
                        <span>Inspect in Registry</span>
                      </Link>
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
