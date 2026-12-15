import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AppWindow,
  ArrowUpDown,
  BookMarked,
  Compass,
  EyeOff,
  FolderOpen,
  HardDrive,
  Layers,
  Package,
  Play,
  RefreshCw,
  Search,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AdvancedUninstallDialog } from "@/components/AdvancedUninstallDialog";
import { commands } from "@/lib/tauri";
import { formatBytes, formatBytesOrDash } from "@/lib/utils";
import type { InstalledApp } from "@/types/system";

type SortKey = "name" | "install_size_bytes" | "publisher" | "install_date" | "source";
type CanonicalSource = "registry" | "msi" | "store" | "winget" | "portable";
type SourceFilter = "all" | CanonicalSource;

const SOURCE_FILTERS: Array<{ key: SourceFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "registry", label: "Registry" },
  { key: "msi", label: "MSI" },
  { key: "store", label: "Store" },
  { key: "winget", label: "WinGet" },
  { key: "portable", label: "Portable" },
];

const SOURCE_LABELS: Record<CanonicalSource, string> = {
  registry: "Registry",
  msi: "MSI",
  store: "Store",
  winget: "WinGet",
  portable: "Portable",
};

const SOURCE_BADGE_STYLES: Record<CanonicalSource, string> = {
  registry: "border-border bg-secondary text-secondary-foreground",
  msi: "border-primary/30 bg-primary/10 text-primary",
  store: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  winget: "border-success/30 bg-success/10 text-success",
  portable: "border-warning/40 bg-warning/15 text-amber-700 dark:text-warning",
};

function normalizeSource(source: string): string {
  return source.trim().toLowerCase();
}

function isCanonicalSource(source: string): source is CanonicalSource {
  return (
    source === "registry" ||
    source === "msi" ||
    source === "store" ||
    source === "winget" ||
    source === "portable"
  );
}

function getSourceDisplay(source: string): { label: string; className: string } {
  const normalized = normalizeSource(source);
  if (isCanonicalSource(normalized)) {
    return {
      label: SOURCE_LABELS[normalized],
      className: SOURCE_BADGE_STYLES[normalized],
    };
  }
  return {
    label: source || "Unknown",
    className: "border-border bg-secondary text-secondary-foreground",
  };
}

function getParentDir(filePath: string | null | undefined): string | null {
  const trimmed = filePath?.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!trimmed) return null;

  const lastBack = trimmed.lastIndexOf("\\");
  const lastFwd = trimmed.lastIndexOf("/");
  const sepIndex = Math.max(lastBack, lastFwd);
  if (sepIndex < 0) return null;

  if (sepIndex === 2 && /^[A-Za-z]:/.test(trimmed)) {
    return trimmed.slice(0, 3);
  }
  if (sepIndex === 0) {
    return trimmed.slice(0, 1);
  }
  return trimmed.slice(0, sepIndex);
}

function resolveTargetPath(app: InstalledApp): string | null {
  const installPath = app.install_path?.trim();
  if (installPath) return installPath;
  return getParentDir(app.executable_path);
}

function formatVersion(version: string): string {
  return version.startsWith("v") || version.startsWith("V") ? version : `v${version}`;
}

function ActionButton({
  icon: Icon,
  label,
  title,
  onClick,
  disabled,
  destructive,
}: {
  icon: typeof AppWindow;
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      title={title ?? label}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-1.5 rounded-md border border-input px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        destructive
          ? "hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive"
          : "hover:bg-accent hover:text-accent-foreground"
      }`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{label}</span>
    </button>
  );
}

function AppRow({ app }: { app: InstalledApp }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showUninstallDialog, setShowUninstallDialog] = useState(false);

  const normalizedSource = normalizeSource(app.source);
  const sourceBadge = getSourceDisplay(app.source);
  const targetPath = resolveTargetPath(app);
  const hasRegistryEntry = normalizedSource === "registry" || normalizedSource === "msi";
  const hasModifyPath = Boolean(app.modify_path?.trim());

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["installed-apps"] });

  async function run(action: string, fn: () => Promise<void>) {
    setPendingAction(action);
    setActionError(null);
    try {
      await fn();
      invalidate();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <>
      <Card className="glass">
        <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
              <AppWindow className="h-5 w-5 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <p className="truncate text-sm font-semibold">{app.name}</p>
                <span
                  className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${sourceBadge.className}`}
                >
                  {sourceBadge.label}
                </span>
                {app.is_system_component && (
                  <span className="inline-flex items-center rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-warning">
                    System/Hidden
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                <span>{app.publisher ?? "Unknown publisher"}</span>
                {app.version && <span>· {formatVersion(app.version)}</span>}
                {app.architecture && <span>· {app.architecture}</span>}
                <span className="tabular-nums">
                  · {formatBytesOrDash(app.install_size_bytes)}
                </span>
                {app.install_date && (
                  <span className="tabular-nums">· installed {app.install_date}</span>
                )}
              </div>

              {app.install_path ? (
                <p
                  title={app.install_path}
                  className="truncate font-mono text-[11px] text-muted-foreground"
                >
                  {app.install_path}
                </p>
              ) : app.executable_path ? (
                <p
                  title={app.executable_path}
                  className="truncate font-mono text-[11px] text-muted-foreground"
                >
                  {app.executable_path}
                </p>
              ) : null}

              {actionError && (
                <p role="alert" className="mt-1 flex items-center gap-1 text-xs text-destructive">
                  <AlertCircle className="h-3 w-3 shrink-0" /> {actionError}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <ActionButton
              icon={Compass}
              label="Jump to Path"
              title={
                targetPath
                  ? `Jump to ${targetPath} in Explorer`
                  : "No install or executable path available"
              }
              disabled={!targetPath}
              onClick={() => {
                if (targetPath) {
                  navigate(`/explorer?path=${encodeURIComponent(targetPath)}`);
                }
              }}
            />

            {hasRegistryEntry && (
              <ActionButton
                icon={BookMarked}
                label="Jump to Registry"
                title={
                  app.registry_path
                    ? `Inspect ${app.registry_path} in Registry Editor`
                    : "No registry path available"
                }
                disabled={!app.registry_path.trim()}
                onClick={() => {
                  if (app.registry_path.trim()) {
                    navigate(
                      `/registry?path=${encodeURIComponent(app.registry_path)}&tab=editor`
                    );
                  }
                }}
              />
            )}

            <ActionButton
              icon={Play}
              label="Launch"
              disabled={pendingAction !== null}
              onClick={() => run("launch", () => commands.launchApp(app.id))}
            />

            {hasModifyPath && (
              <ActionButton
                icon={Wrench}
                label="Modify"
                disabled={pendingAction !== null}
                onClick={() => run("modify", () => commands.modifyApp(app.id))}
              />
            )}

            <button
              type="button"
              aria-label="Open folder in Windows Explorer"
              title={
                targetPath
                  ? "Open folder in Windows Explorer"
                  : "No install or executable folder available"
              }
              disabled={pendingAction !== null || !targetPath}
              onClick={() => run("folder", () => commands.openAppFolder(app.id))}
              className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-md border border-input text-xs transition-colors hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </button>

            <ActionButton
              icon={Trash2}
              label="Uninstall"
              destructive
              disabled={pendingAction !== null}
              onClick={() => setShowUninstallDialog(true)}
            />
          </div>
        </CardContent>
      </Card>

      {showUninstallDialog && (
        <AdvancedUninstallDialog app={app} onClose={() => setShowUninstallDialog(false)} />
      )}
    </>
  );
}

export function InstalledApps() {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [showSystemComponents, setShowSystemComponents] = useState(false);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["installed-apps"],
    queryFn: commands.getInstalledApps,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanInstalledApps,
    onSuccess: (scanned) => {
      queryClient.setQueryData(["installed-apps"], scanned);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const apps = useMemo(() => data ?? scanMutation.data ?? [], [data, scanMutation.data]);

  const summary = useMemo(() => {
    let totalSizeBytes = 0;
    let sizedCount = 0;
    let systemCount = 0;
    let storeCount = 0;
    let wingetCount = 0;
    let portableCount = 0;

    for (const app of apps) {
      if (app.install_size_bytes !== null && app.install_size_bytes > 0) {
        totalSizeBytes += app.install_size_bytes;
        sizedCount += 1;
      }
      if (app.is_system_component) {
        systemCount += 1;
      }
      const src = normalizeSource(app.source);
      if (src === "store") storeCount += 1;
      else if (src === "winget") wingetCount += 1;
      else if (src === "portable") portableCount += 1;
    }

    return {
      total: apps.length,
      totalSizeBytes,
      sizedCount,
      systemCount,
      storeCount,
      wingetCount,
      portableCount,
    };
  }, [apps]);

  const systemFiltered = useMemo(
    () => apps.filter((a) => showSystemComponents || !a.is_system_component),
    [apps, showSystemComponents]
  );

  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilter, number> = {
      all: systemFiltered.length,
      registry: 0,
      msi: 0,
      store: 0,
      winget: 0,
      portable: 0,
    };
    for (const app of systemFiltered) {
      const src = normalizeSource(app.source);
      if (isCanonicalSource(src)) {
        counts[src] += 1;
      }
    }
    return counts;
  }, [systemFiltered]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = systemFiltered;

    if (sourceFilter !== "all") {
      list = list.filter((a) => normalizeSource(a.source) === sourceFilter);
    }

    if (q) {
      list = list.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (a.publisher ?? "").toLowerCase().includes(q) ||
          (a.install_path ?? "").toLowerCase().includes(q)
      );
    }

    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "install_size_bytes": {
          const diff = (b.install_size_bytes ?? -1) - (a.install_size_bytes ?? -1);
          return diff !== 0 ? diff : a.name.localeCompare(b.name);
        }
        case "publisher": {
          const cmp = (a.publisher ?? "\uffff").localeCompare(b.publisher ?? "\uffff");
          return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
        }
        case "install_date": {
          const cmp = (b.install_date ?? "").localeCompare(a.install_date ?? "");
          return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
        }
        case "source": {
          const cmp = normalizeSource(a.source).localeCompare(normalizeSource(b.source));
          return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
        }
        default:
          return a.name.localeCompare(b.name);
      }
    });
  }, [systemFiltered, sourceFilter, query, sortKey]);

  const hasActiveFilters =
    sourceFilter !== "all" || query.trim().length > 0 || showSystemComponents;

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Installed Apps</h1>
          <p className="text-sm text-muted-foreground">
            {apps.length > 0 ? (
              <span className="tabular-nums">
                {filtered.length} of {apps.length} discovered programs
              </span>
            ) : (
              "No scan has been run yet"
            )}
          </p>
        </div>
        <Button onClick={() => scanMutation.mutate()} disabled={scanMutation.isPending}>
          <RefreshCw className={`h-4 w-4 ${scanMutation.isPending ? "animate-spin" : ""}`} />
          {scanMutation.isPending ? "Scanning…" : "Scan"}
        </Button>
      </div>

      {/* Discovery Summary Strip */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="glass">
          <CardContent className="flex items-center justify-between p-4">
            <div>
              <p className="text-xs font-medium text-muted-foreground">Total Discovered</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{summary.total}</p>
              <p className="text-[11px] tabular-nums text-muted-foreground">
                {filtered.length} currently shown
              </p>
            </div>
            <Layers className="h-4 w-4 text-muted-foreground" />
          </CardContent>
        </Card>

        <Card className="glass">
          <CardContent className="flex items-center justify-between p-4">
            <div>
              <p className="text-xs font-medium text-muted-foreground">Total Known Size</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {formatBytes(summary.totalSizeBytes)}
              </p>
              <p className="text-[11px] tabular-nums text-muted-foreground">
                {summary.sizedCount} of {summary.total} reporting size
              </p>
            </div>
            <HardDrive className="h-4 w-4 text-muted-foreground" />
          </CardContent>
        </Card>

        <Card className="glass">
          <CardContent className="flex items-center justify-between p-4">
            <div>
              <p className="text-xs font-medium text-muted-foreground">Hidden / System</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{summary.systemCount}</p>
              <p className="text-[11px] text-muted-foreground">
                {showSystemComponents ? "Included in list" : "Filtered by default"}
              </p>
            </div>
            <EyeOff className="h-4 w-4 text-muted-foreground" />
          </CardContent>
        </Card>

        <Card className="glass">
          <CardContent className="flex items-center justify-between p-4">
            <div className="min-w-0">
              <p className="text-xs font-medium text-muted-foreground">
                Store / WinGet / Portable
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {summary.storeCount + summary.wingetCount + summary.portableCount}
              </p>
              <p className="truncate text-[11px] tabular-nums text-muted-foreground">
                Store {summary.storeCount} · WinGet {summary.wingetCount} · Portable{" "}
                {summary.portableCount}
              </p>
            </div>
            <Package className="h-4 w-4 shrink-0 text-muted-foreground" />
          </CardContent>
        </Card>
      </div>

      {/* Source Filter Pills */}
      <div
        role="group"
        aria-label="Filter apps by discovery source"
        className="flex flex-wrap items-center gap-1.5"
      >
        {SOURCE_FILTERS.map(({ key, label }) => {
          const active = sourceFilter === key;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => setSourceFilter(key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground shadow-sm"
                  : "border-input bg-background text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              <span>{label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums leading-none ${
                  active
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-secondary text-secondary-foreground"
                }`}
              >
                {sourceCounts[key]}
              </span>
            </button>
          );
        })}
      </div>

      {/* Search, Sort & Hidden Toggle */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            aria-label="Search installed apps"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, publisher, or install path…"
            className="w-full rounded-lg border border-input bg-background py-2 pl-9 pr-8 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <ArrowUpDown className="h-4 w-4 shrink-0 text-muted-foreground" />
          <select
            aria-label="Sort apps by"
            value={sortKey}
            onChange={(e) => setSortKey(e.target.value as SortKey)}
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="name">Name</option>
            <option value="install_size_bytes">Size</option>
            <option value="publisher">Publisher</option>
            <option value="install_date">Install Date</option>
            <option value="source">Source</option>
          </select>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={showSystemComponents}
            onChange={(e) => setShowSystemComponents(e.target.checked)}
          />
          <span>Show hidden / system components</span>
        </label>
      </div>

      {isLoading && (
        <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          Loading cached apps…
        </div>
      )}

      {isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center gap-3 py-4 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
            {error instanceof Error ? error.message : "Failed to load installed apps"}
          </CardContent>
        </Card>
      )}

      {scanMutation.isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center gap-3 py-4 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
            {scanMutation.error instanceof Error ? scanMutation.error.message : "Scan failed"}
          </CardContent>
        </Card>
      )}

      {!isLoading && apps.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No data yet. Click <span className="font-medium text-foreground">Scan</span> to discover
            installed programs across Registry, MSI, Store, WinGet, and Portable locations.
          </CardContent>
        </Card>
      )}

      {!isLoading && apps.length > 0 && filtered.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
            <p>No applications match the current filters.</p>
            {hasActiveFilters && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setSourceFilter("all");
                  setShowSystemComponents(false);
                }}
              >
                Reset filters
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {filtered.map((app) => (
          <AppRow key={app.id} app={app} />
        ))}
      </div>
    </div>
  );
}
