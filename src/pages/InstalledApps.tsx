import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AppWindow,
  FolderOpen,
  BookMarked,
  Trash2,
  RefreshCw,
  Search,
  AlertCircle,
  ArrowUpDown,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AdvancedUninstallDialog } from "@/components/AdvancedUninstallDialog";
import { commands } from "@/lib/tauri";
import type { InstalledApp } from "@/types/system";

type SortKey = "name" | "install_size_bytes" | "publisher" | "install_date";

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

function ActionButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  destructive,
}: {
  icon: typeof AppWindow;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-1.5 rounded-md border border-input px-2.5 py-1.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        destructive
          ? "hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive"
          : "hover:bg-accent hover:text-accent-foreground"
      }`}
    >
      <Icon className="h-3.5 w-3.5" />
      <span>{label}</span>
    </button>
  );
}

function AppRow({ app }: { app: InstalledApp }) {
  const queryClient = useQueryClient();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showUninstallDialog, setShowUninstallDialog] = useState(false);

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
        <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
              <AppWindow className="h-5 w-5 text-muted-foreground" />
            </div>
            <div>
              <p className="text-sm font-medium">{app.name}</p>
              <p className="text-xs text-muted-foreground">
                {app.publisher ?? "Unknown publisher"}
                {app.version && ` · v${app.version}`}
                {app.architecture && ` · ${app.architecture}`}
              </p>
              <p className="text-xs text-muted-foreground">
                {formatBytes(app.install_size_bytes)}
                {app.install_date && ` · installed ${app.install_date}`}
              </p>
              {actionError && (
                <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
                  <AlertCircle className="h-3 w-3" /> {actionError}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ActionButton
              icon={AppWindow}
              label="Launch"
              disabled={pendingAction !== null}
              onClick={() => run("launch", () => commands.launchApp(app.id))}
            />
            <ActionButton
              icon={FolderOpen}
              label="Open Folder"
              disabled={pendingAction !== null || !app.install_path}
              onClick={() => run("folder", () => commands.openAppFolder(app.id))}
            />
            <ActionButton
              icon={BookMarked}
              label="Registry"
              disabled={pendingAction !== null}
              onClick={() => run("registry", () => commands.openAppRegistry(app.id))}
            />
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
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [showSystemComponents, setShowSystemComponents] = useState(false);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["installed-apps"],
    queryFn: commands.getInstalledApps,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanInstalledApps,
  });

  const apps = data ?? scanMutation.data ?? [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = apps.filter((a) => showSystemComponents || !a.is_system_component);
    if (q) {
      list = list.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (a.publisher ?? "").toLowerCase().includes(q)
      );
    }
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "install_size_bytes":
          return (b.install_size_bytes ?? 0) - (a.install_size_bytes ?? 0);
        case "publisher":
          return (a.publisher ?? "").localeCompare(b.publisher ?? "");
        case "install_date":
          return (b.install_date ?? "").localeCompare(a.install_date ?? "");
        default:
          return a.name.localeCompare(b.name);
      }
    });
  }, [apps, query, sortKey, showSystemComponents]);

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Installed Apps</h1>
          <p className="text-sm text-muted-foreground">
            {apps.length > 0
              ? `${filtered.length} of ${apps.length} programs`
              : "No scan has been run yet"}
          </p>
        </div>
        <Button onClick={() => scanMutation.mutate()} disabled={scanMutation.isPending}>
          <RefreshCw className={`h-4 w-4 ${scanMutation.isPending ? "animate-spin" : ""}`} />
          {scanMutation.isPending ? "Scanning…" : "Scan"}
        </Button>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name or publisher…"
            className="w-full rounded-lg border border-input bg-background py-2 pl-9 pr-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="flex items-center gap-2">
          <ArrowUpDown className="h-4 w-4 text-muted-foreground" />
          <select
            value={sortKey}
            onChange={(e) => setSortKey(e.target.value as SortKey)}
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="name">Name</option>
            <option value="install_size_bytes">Size</option>
            <option value="publisher">Publisher</option>
            <option value="install_date">Install Date</option>
          </select>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={showSystemComponents}
            onChange={(e) => setShowSystemComponents(e.target.checked)}
          />
          Show system components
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
            <AlertCircle className="h-4 w-4 text-destructive" />
            {error instanceof Error ? error.message : "Failed to load installed apps"}
          </CardContent>
        </Card>
      )}

      {scanMutation.isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center gap-3 py-4 text-sm">
            <AlertCircle className="h-4 w-4 text-destructive" />
            {scanMutation.error instanceof Error ? scanMutation.error.message : "Scan failed"}
          </CardContent>
        </Card>
      )}

      {!isLoading && apps.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No data yet. Click <span className="font-medium text-foreground">Scan</span> to read
            installed programs from the registry.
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
