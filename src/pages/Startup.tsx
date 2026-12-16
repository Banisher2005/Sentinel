import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  BookMarked,
  FolderOpen,
  Gauge,
  Layers,
  Power,
  PowerOff,
  RefreshCw,
  Rocket,
  Search,
  Trash2,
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
import { cn } from "@/lib/utils";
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

const LOCATION_LABELS_NERD: Record<StartupItem["location_type"], string> = {
  registry_run: "Registry (Run)",
  run_once: "Registry (RunOnce)",
  startup_folder: "Startup Folder",
  scheduled_task: "Scheduled Task",
  service: "Auto-Start Service",
};

const LOCATION_LABELS_SIMPLE: Record<StartupItem["location_type"], string> = {
  registry_run: "Sign-In Settings",
  run_once: "One-Time Sign-In",
  startup_folder: "Startup Folder",
  scheduled_task: "Timed Task",
  service: "Background Service",
};

const LOCATION_FILTER_LABELS_NERD: Record<LocationFilter, string> = {
  all: "All Locations",
  registry_run: "Registry Run",
  run_once: "RunOnce",
  startup_folder: "Startup Folders",
  scheduled_task: "Scheduled Tasks",
  service: "Auto-Start Services",
};

const LOCATION_FILTER_LABELS_SIMPLE: Record<LocationFilter, string> = {
  all: "All Locations",
  registry_run: "Sign-In Settings",
  run_once: "One-Time Sign-In",
  startup_folder: "Startup Folder",
  scheduled_task: "Timed Task",
  service: "Background Service",
};

const STATUS_OPTIONS: readonly StatusFilter[] = ["all", "enabled", "disabled"];

const STATUS_LABELS: Record<StatusFilter, string> = {
  all: "All Status",
  enabled: "Enabled",
  disabled: "Disabled",
};

const COVERAGE_SOURCES_NERD = [
  "Registry Run/RunOnce",
  "Startup Folders",
  "Scheduled Tasks",
  "Auto-Start Services",
] as const;

const COVERAGE_SOURCES_SIMPLE = [
  "Sign-In Settings",
  "Startup Folder",
  "Timed Tasks",
  "Background Services",
] as const;

interface ImpactMeta {
  label: "Low" | "Medium" | "High" | "Unrated";
  simpleLabel: "Light impact" | "Medium impact" | "Heavy impact" | "Unknown impact";
  className: string;
}

export function getStartupImpactMeta(score: number | null): ImpactMeta {
  if (score === null || !Number.isFinite(score)) {
    return {
      label: "Unrated",
      simpleLabel: "Unknown impact",
      className: "border-border/50 bg-muted/60 text-muted-foreground",
    };
  }
  if (score <= 35) {
    return {
      label: "Low",
      simpleLabel: "Light impact",
      className: "border-success/40 bg-success/10 text-success shadow-color-success",
    };
  }
  if (score <= 70) {
    return {
      label: "Medium",
      simpleLabel: "Medium impact",
      className: "border-warning/40 bg-warning/10 text-warning shadow-color-warning",
    };
  }
  return {
    label: "High",
    simpleLabel: "Heavy impact",
    className: "border-destructive/40 bg-destructive/10 text-destructive shadow-color-destructive",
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

function StartupRow({ item, nerdMode }: { item: StartupItem; nerdMode: boolean }) {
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
    <div className="frost-panel flex flex-col gap-3 rounded-xl p-4 lg:flex-row lg:items-center lg:justify-between">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <div
          className={cn(
            "mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border",
            item.enabled
              ? "border-primary/30 bg-primary/12 text-primary"
              : "border-border/50 bg-muted/60 text-muted-foreground"
          )}
        >
          <Rocket className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <p
              className={cn(
                "min-w-0 break-words text-sm font-semibold text-foreground",
                !item.enabled && "strike-highlight"
              )}
            >
              {item.name}
            </p>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide text-foreground/85">
              {(nerdMode ? LOCATION_LABELS_NERD : LOCATION_LABELS_SIMPLE)[item.location_type]}
            </span>
            <span
              className={cn(
                "shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide num-hero",
                impact.className
              )}
            >
              {nerdMode
                ? item.impact_score !== null
                  ? `Impact ${item.impact_score}/100`
                  : impact.label
                : impact.simpleLabel}
            </span>
            <span
              className={cn(
                "shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide",
                item.enabled
                  ? "border-primary/40 bg-primary/15 text-primary shadow-color-primary"
                  : "border-border/50 bg-muted/60 text-muted-foreground"
              )}
            >
              {item.enabled ? "Enabled" : "Disabled"}
            </span>
          </div>

          {nerdMode && item.command && (
            <div className="min-w-0">
              <CodeMark className={cn(!item.enabled && "strike-highlight")}>
                {item.command}
              </CodeMark>
            </div>
          )}

          {nerdMode && (
            <div className="min-w-0">
              <CodeMark className="text-muted-foreground">{item.location_path}</CodeMark>
            </div>
          )}

          {rowError && (
            <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-all">{rowError}</span>
            </p>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {explorerPath && (
          <Button variant="outline" size="sm" asChild>
            <Link to={`/explorer?path=${encodeURIComponent(explorerPath)}`}>
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{nerdMode ? "Jump to Path" : "Open Folder"}</span>
            </Link>
          </Button>
        )}

        {isRegistryEntry && (
          <Button variant="outline" size="sm" asChild>
            <Link
              to={`/registry?path=${encodeURIComponent(item.location_path)}&tab=editor`}
            >
              <BookMarked className="h-3.5 w-3.5" />
              <span>{nerdMode ? "Jump to Registry" : "View Setting"}</span>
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
          <div className="flex shrink-0 items-center gap-1 rounded-lg border border-destructive/40 bg-destructive/10 p-1 shadow-color-destructive">
            <Button
              variant="destructive"
              size="sm"
              onClick={confirmRemove}
              disabled={busyAction !== null}
              className="h-7 px-2.5 text-xs"
            >
              {busyAction === "delete" ? "Removing…" : "Confirm"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirmDelete(false)}
              disabled={busyAction !== null}
              className="h-7 px-2.5 text-xs"
            >
              Cancel
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export function Startup() {
  const { nerdMode } = useNerdMode();
  const locationFilterLabels = nerdMode
    ? LOCATION_FILTER_LABELS_NERD
    : LOCATION_FILTER_LABELS_SIMPLE;
  const coverageSources = nerdMode ? COVERAGE_SOURCES_NERD : COVERAGE_SOURCES_SIMPLE;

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
  const highImpactCount = useMemo(
    () =>
      items.filter((i) => i.impact_score !== null && Number.isFinite(i.impact_score) && i.impact_score > 70)
        .length,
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
          LOCATION_LABELS_NERD[item.location_type]
        } ${LOCATION_LABELS_SIMPLE[item.location_type]}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, locationFilter, statusFilter, searchQuery]);

  const hasActiveFilters =
    locationFilter !== "all" || statusFilter !== "all" || searchQuery.trim() !== "";

  const resetFilters = () => {
    setLocationFilter("all");
    setStatusFilter("all");
    setSearchQuery("");
  };

  return (
    <div className="min-w-0 space-y-5">
      <ScrollGlassHeader
        title={nerdMode ? "Startup" : "Sign-In Apps"}
        tag={
          items.length > 0
            ? `${enabledCount} active`
            : nerdMode
              ? "Logon Audit"
              : "Sign-In Check"
        }
        description={
          nerdMode
            ? items.length > 0
              ? `${enabledCount} of ${items.length} items run at logon across registry, folders, tasks, and services.`
              : "Control logon programs, scheduled tasks, and auto-start services."
            : "Control which programs start automatically when you sign in to Windows."
        }
        urgentCopy={
          highImpactCount > 0
            ? nerdMode
              ? `${highImpactCount} high-impact logon item(s) — disable unused entries to speed up boot`
              : `${highImpactCount} app(s) may slow down sign-in — turn off ones you don't need`
            : nerdMode
              ? "Reversible startup control — disabled items park safely without deletion"
              : "Turning an app off here is safe and reversible — you can turn it back on anytime"
        }
        actions={
          <>
            <NerdModeToggle />
            <Button
              onClick={() => scanMutation.mutate()}
              disabled={scanMutation.isPending}
              className="shrink-0 whitespace-nowrap"
            >
              <RefreshCw
                className={cn("h-4 w-4", scanMutation.isPending && "animate-spin")}
              />
              {scanMutation.isPending ? "Scanning…" : "Scan Startup Items"}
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
                {nerdMode ? "Total Entries" : "Sign-In Apps"}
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
                {nerdMode ? "Enabled at Logon" : "Starts Automatically"}
              </p>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-primary/30 bg-primary/12 text-primary">
                <Power className="h-3.5 w-3.5" />
              </span>
            </div>
            <p className="mt-1.5 text-2xl text-foreground num-hero">
              <AnimatedCounter value={enabledCount} />
            </p>
          </SpotlightBentoCard>

          <SpotlightBentoCard delay={0.1} className="min-w-0 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "High Impact" : "Slows Sign-In"}
              </p>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                <Gauge className="h-3.5 w-3.5" />
              </span>
            </div>
            <p className="mt-1.5 text-2xl text-foreground num-hero">
              <AnimatedCounter value={highImpactCount} />
            </p>
          </SpotlightBentoCard>
        </ScrollReveal>

        {/* Coverage Banner */}
        <ScrollReveal delay={0.04}>
          <div className="frost-panel space-y-2.5 rounded-xl p-4 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                {nerdMode ? "Monitored Sources:" : "Where Sentinel Looks:"}
              </span>
              {coverageSources.map((source) => (
                <span
                  key={source}
                  className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground/85"
                >
                  {source}
                </span>
              ))}
            </div>
            {nerdMode ? (
              <p className="font-normal">
                Disabled registry entries are reversibly parked under{" "}
                <CodeMark>HKCU\SOFTWARE\Sentinel\DisabledStartupItems</CodeMark>; startup folder
                shortcuts are renamed with a <CodeMark>.sentinel_disabled</CodeMark> suffix.
              </p>
            ) : (
              <p className="font-normal">
                Turning off an app here is completely safe and reversible — you can turn it back on
                anytime without uninstalling it.
              </p>
            )}
          </div>
        </ScrollReveal>

        {/* Filters & Search */}
        <ScrollReveal delay={0.08}>
          <div className="frost-panel space-y-3 rounded-xl p-4">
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
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      locationFilter === loc
                        ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                        : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                    )}
                  >
                    <span>{locationFilterLabels[loc]}</span>
                    <span className="opacity-80 num-hero">({locationCounts[loc]})</span>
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
                    aria-label="Search startup items"
                    placeholder="Search name, command, or path…"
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
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    statusFilter === status
                      ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                      : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                  )}
                >
                  <span>{STATUS_LABELS[status]}</span>
                  <span className="opacity-80 num-hero">({statusCounts[status]})</span>
                </button>
              ))}
            </div>
          </div>
        </ScrollReveal>

        {isLoading && (
          <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
            Loading cached startup items…
          </div>
        )}

        {(isError || scanMutation.isError) && (
          <div className="frost-panel flex items-center gap-3 rounded-xl border-destructive/40 bg-destructive/10 p-3.5 text-sm text-destructive shadow-color-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="min-w-0 break-all">
              {isError
                ? error instanceof Error
                  ? error.message
                  : "Failed to load startup items"
                : scanMutation.error instanceof Error
                  ? scanMutation.error.message
                  : "Startup scan failed"}
            </span>
          </div>
        )}

        {!isLoading && items.length === 0 && !scanMutation.isPending && (
          <div className="frost-panel rounded-xl py-10 text-center text-sm text-muted-foreground">
            No data yet. Click{" "}
            <span className="font-medium text-foreground">Scan Startup Items</span>{" "}
            to enumerate logon entries across registry, folders, tasks, and services.
          </div>
        )}

        {!isLoading && items.length > 0 && filtered.length === 0 && (
          <div className="frost-panel rounded-xl py-8 text-center text-sm text-muted-foreground">
            No startup items match the active filters.
          </div>
        )}

        <div className="space-y-2.5">
          {filtered.map((item) => (
            <StartupRow key={item.id} item={item} nerdMode={nerdMode} />
          ))}
        </div>
      </FadeGroup>
    </div>
  );
}
