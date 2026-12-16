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
import { CodeMark, FadeGroup, ScrollGlassHeader } from "@/components/ui/code-mark";
import {
  AnimatedCounter,
  ScrollReveal,
  SpotlightBentoCard,
} from "@/components/ui/motion-primitives";
import { AdvancedUninstallDialog } from "@/components/AdvancedUninstallDialog";
import { NerdModeToggle } from "@/components/ui/nerd-toggle";
import { useNerdMode } from "@/lib/nerd-mode";
import { commands } from "@/lib/tauri";
import { cn, formatBytes, formatBytesOrDash } from "@/lib/utils";
import type { InstalledApp } from "@/types/system";

type SortKey = "name" | "install_size_bytes" | "publisher" | "install_date" | "source";
type CanonicalSource = "registry" | "msi" | "store" | "winget" | "portable";
type SourceFilter = "all" | CanonicalSource;

const SOURCE_KEYS: SourceFilter[] = ["all", "registry", "msi", "store", "winget", "portable"];

const SOURCE_LABELS_NERD: Record<CanonicalSource, string> = {
  registry: "Registry",
  msi: "MSI",
  store: "Store",
  winget: "WinGet",
  portable: "Portable",
};

const SOURCE_LABELS_SIMPLE: Record<CanonicalSource, string> = {
  registry: "Standard Apps",
  msi: "Installer Packages",
  store: "Microsoft Store",
  winget: "App Installer",
  portable: "Downloaded / Portable",
};

const SOURCE_BADGE_CLASS =
  "border border-primary/20 bg-primary/10 text-primary";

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

function getSourceFilterLabel(source: SourceFilter, nerdMode: boolean): string {
  if (source === "all") return "All";
  return nerdMode ? SOURCE_LABELS_NERD[source] : SOURCE_LABELS_SIMPLE[source];
}

function getSourceDisplay(source: string, nerdMode: boolean): { label: string; className: string } {
  const normalized = normalizeSource(source);
  if (isCanonicalSource(normalized)) {
    return {
      label: nerdMode ? SOURCE_LABELS_NERD[normalized] : SOURCE_LABELS_SIMPLE[normalized],
      className: SOURCE_BADGE_CLASS,
    };
  }
  return {
    label: source || "Unknown",
    className: SOURCE_BADGE_CLASS,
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
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-40",
        destructive
          ? "border-destructive/25 bg-destructive/12 text-destructive shadow-color-destructive hover:bg-destructive hover:text-destructive-foreground"
          : "border-border/50 bg-secondary/75 text-foreground hover:border-primary/35 hover:bg-primary/12 hover:text-primary"
      )}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{label}</span>
    </button>
  );
}

function AppRow({ app, nerdMode }: { app: InstalledApp; nerdMode: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showUninstallDialog, setShowUninstallDialog] = useState(false);

  const normalizedSource = normalizeSource(app.source);
  const sourceBadge = getSourceDisplay(app.source, nerdMode);
  const targetPath = resolveTargetPath(app);
  const hasRegistryEntry = normalizedSource === "registry" || normalizedSource === "msi";
  const hasModifyPath = Boolean(app.modify_path?.trim());
  const registryPath = app.registry_path?.trim();
  const showPathBlock = Boolean(app.install_path || app.executable_path || (nerdMode && registryPath));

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
      <Card className="frost-panel transition-colors hover:border-primary/30">
        <CardContent className="flex min-w-0 flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
              <AppWindow className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <p className="min-w-0 truncate text-sm font-semibold text-foreground">{app.name}</p>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium",
                    sourceBadge.className
                  )}
                >
                  {sourceBadge.label}
                </span>
                {app.is_system_component && (
                  <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-warning/15 px-2 py-0.5 text-xs font-medium text-amber-800 shadow-color-warning dark:text-warning">
                    {nerdMode ? "System/Hidden" : "Hidden Part"}
                  </span>
                )}
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-normal text-muted-foreground">
                <span className="truncate">{app.publisher ?? "Unknown publisher"}</span>
                {app.version && <span className="tabular-nums">· {formatVersion(app.version)}</span>}
                {nerdMode && app.architecture && <span>· {app.architecture}</span>}
                <span className="tabular-nums">
                  · {formatBytesOrDash(app.install_size_bytes)}
                </span>
                {app.install_date && (
                  <span className="tabular-nums">· installed {app.install_date}</span>
                )}
              </div>

              {showPathBlock && (
                <div className="flex min-w-0 flex-col gap-1 pt-0.5">
                  {app.install_path && (
                    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="shrink-0 font-medium">{nerdMode ? "Path" : "Folder"}</span>
                      <CodeMark
                        title={app.install_path}
                        className="inline-block min-w-0 max-w-full truncate"
                      >
                        {app.install_path}
                      </CodeMark>
                    </div>
                  )}
                  {app.executable_path && (
                    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="shrink-0 font-medium">{nerdMode ? "Exe" : "App file"}</span>
                      <CodeMark
                        title={app.executable_path}
                        className="inline-block min-w-0 max-w-full truncate"
                      >
                        {app.executable_path}
                      </CodeMark>
                    </div>
                  )}
                  {nerdMode && registryPath && (
                    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="shrink-0 font-medium">Reg</span>
                      <CodeMark
                        title={registryPath}
                        className="inline-block min-w-0 max-w-full truncate"
                      >
                        {registryPath}
                      </CodeMark>
                    </div>
                  )}
                </div>
              )}

              {actionError && (
                <p role="alert" className="mt-1 flex items-center gap-1 text-xs font-medium text-destructive">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" /> {actionError}
                </p>
              )}
            </div>
          </div>

          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5">
            <ActionButton
              icon={Compass}
              label={nerdMode ? "Jump to Path" : "Open in Sentinel"}
              title={
                targetPath
                  ? nerdMode
                    ? `Jump to ${targetPath} in Explorer`
                    : `Open ${targetPath} in Sentinel`
                  : nerdMode
                    ? "No install or executable path available"
                    : "No app folder available"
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
                label={nerdMode ? "Jump to Registry" : "View Setting"}
                title={
                  registryPath
                    ? nerdMode
                      ? `Inspect ${registryPath} in Registry Editor`
                      : "View Windows setting details for this app"
                    : nerdMode
                      ? "No registry path available"
                      : "No setting details available"
                }
                disabled={!registryPath}
                onClick={() => {
                  if (registryPath) {
                    navigate(
                      `/registry?path=${encodeURIComponent(registryPath)}&tab=editor`
                    );
                  }
                }}
              />
            )}

            <ActionButton
              icon={FolderOpen}
              label="Open Folder"
              title={
                targetPath
                  ? "Open folder in Windows Explorer"
                  : "No install or executable folder available"
              }
              disabled={pendingAction !== null || !targetPath}
              onClick={() => run("folder", () => commands.openAppFolder(app.id))}
            />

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
  const { nerdMode } = useNerdMode();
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
          (a.install_path ?? "").toLowerCase().includes(q) ||
          (a.executable_path ?? "").toLowerCase().includes(q) ||
          a.registry_path.toLowerCase().includes(q)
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

  const urgentSummary = useMemo(() => {
    if (scanMutation.isPending) {
      return nerdMode
        ? "Scanning Registry, MSI, Store, WinGet, and Portable targets now"
        : "Scanning installed apps, Microsoft Store, and portable programs now";
    }
    if (apps.length === 0) {
      return nerdMode
        ? "Scan required — audit installed software and leftover targets now"
        : "Scan required — find installed apps and cleanup targets now";
    }
    if (summary.systemCount > 0 && !showSystemComponents) {
      return nerdMode
        ? `${summary.systemCount} hidden system ${
            summary.systemCount === 1 ? "component" : "components"
          } isolated · ${formatBytes(summary.totalSizeBytes)} mapped`
        : `${summary.systemCount} hidden Windows ${
            summary.systemCount === 1 ? "part" : "parts"
          } hidden · ${formatBytes(summary.totalSizeBytes)} total`;
    }
    return nerdMode
      ? `${filtered.length} active targets · ${formatBytes(summary.totalSizeBytes)} mapped`
      : `${filtered.length} apps shown · ${formatBytes(summary.totalSizeBytes)} total`;
  }, [
    nerdMode,
    scanMutation.isPending,
    apps.length,
    summary.systemCount,
    summary.totalSizeBytes,
    showSystemComponents,
    filtered.length,
  ]);

  return (
    <div className="min-w-0 space-y-5">
      <ScrollGlassHeader
        title="Installed Apps"
        tag={
          apps.length > 0 ? (
            <span className="num-hero text-xs">
              {apps.length} {nerdMode ? "Indexed" : "Found"}
            </span>
          ) : (
            "Scan Required"
          )
        }
        description={
          apps.length > 0 ? (
            <span className="num-hero font-normal text-muted-foreground">
              {filtered.length} of {apps.length} {nerdMode ? "discovered programs" : "installed apps"}
            </span>
          ) : (
            "No scan has been run yet"
          )
        }
        urgentCopy={urgentSummary}
        actions={
          <>
            <NerdModeToggle />
            <Button
              size="sm"
              onClick={() => scanMutation.mutate()}
              disabled={scanMutation.isPending}
              className="shrink-0 whitespace-nowrap shadow-color-primary focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scanMutation.isPending ? "animate-spin" : ""}`} />
              {scanMutation.isPending ? "Scanning…" : "Scan Apps"}
            </Button>
          </>
        }
      />

      <FadeGroup className="space-y-5">
        {/* Discovery Summary Strip */}
        <ScrollReveal delay={0}>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SpotlightBentoCard delay={0}>
              <CardContent className="flex min-w-0 items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">Total Discovered</p>
                  <AnimatedCounter
                    value={summary.total}
                    className="num-hero mt-1 block text-2xl text-foreground"
                  />
                  <p className="num-hero text-xs font-normal text-muted-foreground">
                    {filtered.length} currently shown
                  </p>
                </div>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                  <Layers className="h-4 w-4" />
                </div>
              </CardContent>
            </SpotlightBentoCard>

            <SpotlightBentoCard delay={0.05}>
              <CardContent className="flex min-w-0 items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">Total Known Size</p>
                  <AnimatedCounter
                    value={summary.totalSizeBytes}
                    format={formatBytes}
                    className="num-hero mt-1 block text-2xl text-foreground"
                  />
                  <p className="num-hero text-xs font-normal text-muted-foreground">
                    {summary.sizedCount} of {summary.total} reporting size
                  </p>
                </div>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                  <HardDrive className="h-4 w-4" />
                </div>
              </CardContent>
            </SpotlightBentoCard>

            <SpotlightBentoCard delay={0.1}>
              <CardContent className="flex min-w-0 items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">
                    {nerdMode ? "Hidden / System" : "Hidden Windows Parts"}
                  </p>
                  <AnimatedCounter
                    value={summary.systemCount}
                    className="num-hero mt-1 block text-2xl text-foreground"
                  />
                  <p className="text-xs font-normal text-muted-foreground">
                    {showSystemComponents ? "Included in list" : "Filtered by default"}
                  </p>
                </div>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                  <EyeOff className="h-4 w-4" />
                </div>
              </CardContent>
            </SpotlightBentoCard>

            <SpotlightBentoCard delay={0.15}>
              <CardContent className="flex min-w-0 items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-muted-foreground">
                    {nerdMode ? "Store / WinGet / Portable" : "Store / App Installer / Portable"}
                  </p>
                  <AnimatedCounter
                    value={summary.storeCount + summary.wingetCount + summary.portableCount}
                    className="num-hero mt-1 block text-2xl text-foreground"
                  />
                  <p className="num-hero truncate text-xs font-normal text-muted-foreground">
                    {nerdMode
                      ? `Store ${summary.storeCount} · WinGet ${summary.wingetCount} · Portable ${summary.portableCount}`
                      : `Microsoft Store ${summary.storeCount} · App Installer ${summary.wingetCount} · Portable ${summary.portableCount}`}
                  </p>
                </div>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                  <Package className="h-4 w-4" />
                </div>
              </CardContent>
            </SpotlightBentoCard>
          </div>
        </ScrollReveal>

        {/* Source Filter Pills */}
        <ScrollReveal delay={0.05}>
          <div
            role="group"
            aria-label="Filter apps by discovery source"
            className="flex min-w-0 flex-wrap items-center gap-2"
          >
            {SOURCE_KEYS.map((key) => {
              const active = sourceFilter === key;
              const label = getSourceFilterLabel(key, nerdMode);
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSourceFilter(key)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    active
                      ? "border-primary bg-primary text-primary-foreground shadow-color-primary"
                      : "border-border/60 bg-card/60 text-foreground/85 hover:border-primary/35 hover:bg-primary/10 hover:text-foreground"
                  )}
                >
                  <span>{label}</span>
                  <span
                    className={cn(
                      "num-hero rounded-full px-1.5 py-0.5 text-xs leading-none",
                      active
                        ? "bg-primary-foreground/20 text-primary-foreground"
                        : "bg-primary/12 text-primary"
                    )}
                  >
                    {sourceCounts[key]}
                  </span>
                </button>
              );
            })}
          </div>
        </ScrollReveal>

        {/* Search, Sort & Hidden Toggle */}
        <ScrollReveal delay={0.1}>
          <div className="frost-panel flex min-w-0 flex-col gap-3 rounded-xl p-3 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                aria-label="Search installed apps"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name, publisher, or install path…"
                className="w-full min-w-0 rounded-lg border border-input/70 bg-background/70 py-2 pl-9 pr-8 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setQuery("")}
                  className="absolute right-2.5 top-1/2 shrink-0 -translate-y-1/2 whitespace-nowrap rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <ArrowUpDown className="h-4 w-4 shrink-0 text-primary" />
              <select
                aria-label="Sort apps by"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as SortKey)}
                className="rounded-lg border border-input/70 bg-background/70 px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="name">Name</option>
                <option value="install_size_bytes">Size</option>
                <option value="publisher">Publisher</option>
                <option value="install_date">Install Date</option>
                <option value="source">Source</option>
              </select>
            </div>

            <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
              <input
                type="checkbox"
                checked={showSystemComponents}
                onChange={(e) => setShowSystemComponents(e.target.checked)}
                className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <span>
                {nerdMode ? "Show hidden / system components" : "Show hidden Windows parts"}
              </span>
            </label>
          </div>
        </ScrollReveal>

        {isLoading && (
          <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
            Loading cached apps…
          </div>
        )}

        {isError && (
          <Card className="frost-panel border-destructive/40 shadow-color-destructive">
            <CardContent className="flex items-center gap-3 py-4 text-sm">
              <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
              <span className="min-w-0 break-words">
                {error instanceof Error ? error.message : "Failed to load installed apps"}
              </span>
            </CardContent>
          </Card>
        )}

        {scanMutation.isError && (
          <Card className="frost-panel border-destructive/40 shadow-color-destructive">
            <CardContent className="flex items-center gap-3 py-4 text-sm">
              <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
              <span className="min-w-0 break-words">
                {scanMutation.error instanceof Error ? scanMutation.error.message : "Scan failed"}
              </span>
            </CardContent>
          </Card>
        )}

        {!isLoading && apps.length === 0 && !scanMutation.isPending && (
          <Card className="frost-panel">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              No data yet. Click <span className="font-medium text-foreground">Scan Apps</span> in
              the header to discover{" "}
              {nerdMode
                ? "installed programs across Registry, MSI, Store, WinGet, and Portable locations."
                : "installed apps across standard installers, Microsoft Store, App Installer, and portable folders."}
            </CardContent>
          </Card>
        )}

        {!isLoading && apps.length > 0 && filtered.length === 0 && (
          <Card className="frost-panel">
            <CardContent className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
              <p>No applications match the current filters.</p>
              {hasActiveFilters && (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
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

        <ScrollReveal delay={0.12}>
          <div className="min-w-0 space-y-2.5">
            {filtered.map((app) => (
              <AppRow key={app.id} app={app} nerdMode={nerdMode} />
            ))}
          </div>
        </ScrollReveal>
      </FadeGroup>
    </div>
  );
}
