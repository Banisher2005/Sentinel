import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  BookMarked,
  FolderOpen,
  Power,
  PowerOff,
  RefreshCw,
  Rocket,
  Search,
  Trash2,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import type { StartupItem } from "@/types/system";

type LocationFilter = "all" | StartupItem["location_type"];
type StatusFilter = "all" | "enabled" | "disabled";

const LOCATION_OPTIONS: readonly LocationFilter[] = [
  "all",
  "registry_run",
  "run_once",
  "startup_folder",
  "scheduled_task",
  "service",
];

const LOCATION_LABELS: Record<StartupItem["location_type"], string> = {
  registry_run: "Registry (Run)",
  run_once: "Registry (RunOnce)",
  startup_folder: "Startup Folder",
  scheduled_task: "Scheduled Task",
  service: "Auto-Start Service",
};

const LOCATION_FILTER_LABELS: Record<LocationFilter, string> = {
  all: "All Locations",
  registry_run: "Registry Run",
  run_once: "RunOnce",
  startup_folder: "Startup Folders",
  scheduled_task: "Scheduled Tasks",
  service: "Auto-Start Services",
};

const STATUS_OPTIONS: readonly StatusFilter[] = ["all", "enabled", "disabled"];

const STATUS_LABELS: Record<StatusFilter, string> = {
  all: "All Status",
  enabled: "Enabled",
  disabled: "Disabled",
};

const COVERAGE_SOURCES = [
  "Registry Run/RunOnce",
  "Startup Folders",
  "Scheduled Tasks",
  "Auto-Start Services",
] as const;

interface ImpactMeta {
  label: "Low" | "Medium" | "High" | "Unrated";
  className: string;
}

export function getStartupImpactMeta(score: number | null): ImpactMeta {
  if (score === null || !Number.isFinite(score)) {
    return {
      label: "Unrated",
      className: "border-border bg-muted/60 text-muted-foreground",
    };
  }
  if (score <= 35) {
    return {
      label: "Low",
      className: "border-success/40 bg-success/10 text-success",
    };
  }
  if (score <= 70) {
    return {
      label: "Medium",
      className: "border-warning/40 bg-warning/10 text-warning",
    };
  }
  return {
    label: "High",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
  };
}

function isFilesystemPath(value: string): boolean {
  const trimmed = value.trim();
  return (
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    /^%[^%]+%[\\/]/.test(trimmed)
  );
}

function parentDirectory(filePath: string): string | null {
  const normalized = filePath.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  const lastSep = normalized.lastIndexOf("\\");
  if (lastSep < 0) return null;
  const dir = normalized.slice(0, lastSep);
  if (/^[A-Za-z]:$/.test(dir)) return `${dir}\\`;
  return dir || null;
}

function extractExecutablePath(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"')) {
    const closeQuote = trimmed.indexOf('"', 1);
    if (closeQuote > 1) {
      const candidate = trimmed.slice(1, closeQuote).trim();
      return isFilesystemPath(candidate) ? candidate : null;
    }
  }

  const extMatch = trimmed.match(
    /^((?:[A-Za-z]:\\|\\\\|%[^%]+%\\)[^"]*?\.(?:exe|dll|sys|bat|cmd|vbs|ps1|msc|lnk|com)(?:\.sentinel_disabled)?)(?:\s|$)/i
  );
  if (extMatch?.[1]) {
    return extMatch[1].trim();
  }

  const firstToken = trimmed.split(/\s+/)[0];
  if (firstToken && isFilesystemPath(firstToken)) {
    return firstToken;
  }

  return null;
}

/**
 * Resolves the containing folder for a startup entry so "Jump to Path" opens
 * the executable's directory (or the startup folder itself) in Explorer.
 */
export function resolveStartupExplorerPath(item: StartupItem): string | null {
  if (item.command) {
    const exePath = extractExecutablePath(item.command);
    if (exePath) {
      const folder = parentDirectory(exePath);
      if (folder) return folder;
    }
  }
  if (isFilesystemPath(item.location_path)) {
    return item.location_path.trim();
  }
  return null;
}

function StartupRow({ item }: { item: StartupItem }) {
  const queryClient = useQueryClient();
  const [busyAction, setBusyAction] = useState<"toggle" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  const impact = getStartupImpactMeta(item.impact_score);
  const explorerPath = resolveStartupExplorerPath(item);
  const isRegistryEntry =
    item.location_type === "registry_run" || item.location_type === "run_once";

  const toggle = async () => {
    setBusyAction("toggle");
    setRowError(null);
    setConfirmDelete(false);
    try {
      const updated = await commands.toggleStartupItem(item.id);
      queryClient.setQueryData<StartupItem[]>(["startup-items"], (prev) =>
        (prev ?? []).map((existing) =>
          existing.id === updated.id ? updated : existing
        )
      );
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const confirmRemove = async () => {
    setBusyAction("delete");
    setRowError(null);
    try {
      await commands.deleteStartupItem(item.id);
      queryClient.setQueryData<StartupItem[]>(["startup-items"], (prev) =>
        (prev ?? []).filter((existing) => existing.id !== item.id)
      );
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
      setConfirmDelete(false);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Card className="glass">
      <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div
            className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
              item.enabled
                ? "bg-primary/10 text-primary"
                : "bg-secondary text-muted-foreground"
            }`}
          >
            <Rocket className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-foreground">{item.name}</p>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-secondary-foreground">
                {LOCATION_LABELS[item.location_type]}
              </span>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide tabular-nums ${impact.className}`}
              >
                {impact.label}
                {item.impact_score !== null ? ` · ${item.impact_score}` : ""}
              </span>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
                  item.enabled
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border bg-muted/60 text-muted-foreground"
                }`}
              >
                {item.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>

            {item.command && (
              <p className="break-all font-mono text-xs text-foreground/85">
                {item.command}
              </p>
            )}

            <p className="break-all font-mono text-[11px] text-muted-foreground">
              {item.location_path}
            </p>

            {rowError && (
              <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{rowError}</span>
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {explorerPath && (
            <Button variant="outline" size="sm" asChild>
              <Link to={`/explorer?path=${encodeURIComponent(explorerPath)}`}>
                <FolderOpen className="h-3.5 w-3.5" />
                <span>Jump to Path</span>
              </Link>
            </Button>
          )}

          {isRegistryEntry && (
            <Button variant="outline" size="sm" asChild>
              <Link
                to={`/registry?path=${encodeURIComponent(item.location_path)}&tab=editor`}
              >
                <BookMarked className="h-3.5 w-3.5" />
                <span>Jump to Registry</span>
              </Link>
            </Button>
          )}

          <Button
            variant="outline"
            size="sm"
            title={item.enabled ? "Disable" : "Enable"}
            onClick={toggle}
            disabled={busyAction !== null}
          >
            {item.enabled ? (
              <PowerOff className="h-3.5 w-3.5" />
            ) : (
              <Power className="h-3.5 w-3.5" />
            )}
            <span>{item.enabled ? "Disable" : "Enable"}</span>
          </Button>

          {!confirmDelete ? (
            <Button
              variant="outline"
              size="sm"
              title="Delete"
              onClick={() => setConfirmDelete(true)}
              disabled={busyAction !== null}
              className="hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete</span>
            </Button>
          ) : (
            <div className="flex items-center gap-1 rounded-md border border-destructive/40 bg-destructive/5 px-1.5 py-0.5">
              <Button
                variant="destructive"
                size="sm"
                onClick={confirmRemove}
                disabled={busyAction !== null}
                className="h-7 px-2 text-xs"
              >
                {busyAction === "delete" ? "Removing…" : "Confirm"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmDelete(false)}
                disabled={busyAction !== null}
                className="h-7 px-2 text-xs"
              >
                Cancel
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function Startup() {
  const queryClient = useQueryClient();
  const [locationFilter, setLocationFilter] = useState<LocationFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["startup-items"],
    queryFn: commands.getStartupItems,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanStartupItems,
    onSuccess: (scanned) => {
      queryClient.setQueryData(["startup-items"], scanned);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const items = useMemo(() => data ?? [], [data]);
  const enabledCount = useMemo(
    () => items.filter((i) => i.enabled).length,
    [items]
  );

  const locationCounts = useMemo(() => {
    const counts: Record<LocationFilter, number> = {
      all: items.length,
      registry_run: 0,
      run_once: 0,
      startup_folder: 0,
      scheduled_task: 0,
      service: 0,
    };
    for (const item of items) {
      counts[item.location_type] += 1;
    }
    return counts;
  }, [items]);

  const statusCounts = useMemo(
    () => ({
      all: items.length,
      enabled: enabledCount,
      disabled: items.length - enabledCount,
    }),
    [items.length, enabledCount]
  );

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (locationFilter !== "all" && item.location_type !== locationFilter) {
        return false;
      }
      if (statusFilter === "enabled" && !item.enabled) return false;
      if (statusFilter === "disabled" && item.enabled) return false;
      if (q) {
        const hay = `${item.name} ${item.command ?? ""} ${item.location_path} ${
          LOCATION_LABELS[item.location_type]
        }`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, locationFilter, statusFilter, searchQuery]);

  const resetFilters = () => {
    setLocationFilter("all");
    setStatusFilter("all");
    setSearchQuery("");
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Startup</h1>
          <p className="mt-0.5 text-sm text-muted-foreground tabular-nums">
            {items.length > 0
              ? `${enabledCount} of ${items.length} items run at logon`
              : "No startup scan loaded yet"}
          </p>
        </div>
        <Button
          onClick={() => scanMutation.mutate()}
          disabled={scanMutation.isPending}
        >
          <RefreshCw
            className={`h-4 w-4 ${scanMutation.isPending ? "animate-spin" : ""}`}
          />
          {scanMutation.isPending ? "Scanning…" : "Scan Startup Items"}
        </Button>
      </div>

      {/* Coverage Banner */}
      <Card className="border-border/70 bg-muted/35">
        <CardContent className="space-y-2 py-3 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">Monitored Sources:</span>
            {COVERAGE_SOURCES.map((source) => (
              <span
                key={source}
                className="rounded-md border border-border/70 bg-background/80 px-2 py-0.5 text-[11px] text-foreground/80"
              >
                {source}
              </span>
            ))}
          </div>
          <p>
            Disabled registry entries are reversibly parked under{" "}
            <span className="font-mono text-foreground/85">
              HKCU\SOFTWARE\Sentinel\DisabledStartupItems
            </span>
            ; startup folder shortcuts are renamed with a{" "}
            <span className="font-mono text-foreground/85">.sentinel_disabled</span>{" "}
            suffix.
          </p>
        </CardContent>
      </Card>

      {/* Filters & Search */}
      <div className="space-y-3">
        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter by location type"
          >
            {LOCATION_OPTIONS.map((loc) => (
              <button
                key={loc}
                type="button"
                aria-pressed={locationFilter === loc}
                onClick={() => setLocationFilter(loc)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  locationFilter === loc
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-input bg-background/70 text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                <span>{LOCATION_FILTER_LABELS[loc]}</span>
                <span className="tabular-nums opacity-75">
                  ({locationCounts[loc]})
                </span>
              </button>
            ))}
          </div>

          <div className="relative w-full lg:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search startup items"
              placeholder="Search name, command, or path…"
              className="w-full rounded-lg border border-input bg-background py-1.5 pl-8 pr-3 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>

        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Filter by status"
        >
          {STATUS_OPTIONS.map((status) => (
            <button
              key={status}
              type="button"
              aria-pressed={statusFilter === status}
              onClick={() => setStatusFilter(status)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                statusFilter === status
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-input bg-background/70 text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              <span>{STATUS_LABELS[status]}</span>
              <span className="tabular-nums opacity-75">
                ({statusCounts[status]})
              </span>
            </button>
          ))}
        </div>
      </div>

      {isLoading && (
        <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          Loading cached startup items…
        </div>
      )}

      {(isError || scanMutation.isError) && (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex items-center gap-3 py-3.5 text-sm text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              {isError
                ? error instanceof Error
                  ? error.message
                  : "Failed to load startup items"
                : scanMutation.error instanceof Error
                  ? scanMutation.error.message
                  : "Startup scan failed"}
            </span>
          </CardContent>
        </Card>
      )}

      {!isLoading && items.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No data yet. Click{" "}
            <span className="font-medium text-foreground">Scan Startup Items</span>{" "}
            to enumerate logon entries across registry, folders, tasks, and services.
          </CardContent>
        </Card>
      )}

      {!isLoading && items.length > 0 && filtered.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-8 text-center text-sm text-muted-foreground">
            <p>No startup items match the active filters.</p>
            <Button variant="outline" size="sm" onClick={resetFilters}>
              Reset Filters
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {filtered.map((item) => (
          <StartupRow key={item.id} item={item} />
        ))}
      </div>
    </div>
  );
}
