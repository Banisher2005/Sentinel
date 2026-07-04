import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Power, PowerOff, RefreshCw, Rocket, Trash2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import type { StartupItem } from "@/types/system";

const LOCATION_LABELS: Record<StartupItem["location_type"], string> = {
  registry_run: "Registry (Run)",
  run_once: "Registry (RunOnce)",
  startup_folder: "Startup Folder",
  service: "Service",
};

function StartupRow({ item }: { item: StartupItem }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["startup-items"] });

  const toggle = async () => {
    setBusy(true);
    setRowError(null);
    try {
      await commands.toggleStartupItem(item.id);
      invalidate();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`Permanently remove "${item.name}" from startup?`)) return;
    setBusy(true);
    setRowError(null);
    try {
      await commands.deleteStartupItem(item.id);
      invalidate();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="glass">
      <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
              item.enabled ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"
            }`}
          >
            <Rocket className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-medium">{item.name}</p>
            <p className="text-xs text-muted-foreground">{LOCATION_LABELS[item.location_type]}</p>
            {item.command && <p className="max-w-md truncate text-xs text-muted-foreground">{item.command}</p>}
            {rowError && (
              <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
                <AlertCircle className="h-3 w-3" /> {rowError}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            title={item.enabled ? "Disable" : "Enable"}
            onClick={toggle}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-md border border-input px-2.5 py-1.5 text-xs transition-colors hover:bg-accent disabled:opacity-40"
          >
            {item.enabled ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
            {item.enabled ? "Disable" : "Enable"}
          </button>
          <button
            title="Delete"
            onClick={remove}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-md border border-input px-2.5 py-1.5 text-xs transition-colors hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </button>
        </div>
      </CardContent>
    </Card>
  );
}

export function Startup() {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["startup-items"],
    queryFn: commands.getStartupItems,
  });

  const scanMutation = useMutation({ mutationFn: commands.scanStartupItems });

  const items = data ?? scanMutation.data ?? [];
  const enabledCount = items.filter((i) => i.enabled).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Startup</h1>
          <p className="text-sm text-muted-foreground">
            {items.length > 0
              ? `${enabledCount} of ${items.length} items run at logon`
              : "No scan has been run yet"}
          </p>
        </div>
        <Button onClick={() => scanMutation.mutate()} disabled={scanMutation.isPending}>
          <RefreshCw className={`h-4 w-4 ${scanMutation.isPending ? "animate-spin" : ""}`} />
          {scanMutation.isPending ? "Scanning…" : "Scan"}
        </Button>
      </div>

      <Card className="border-muted-foreground/20 bg-muted/40">
        <CardContent className="py-3 text-xs text-muted-foreground">
          Covers Registry Run/RunOnce (HKLM &amp; HKCU, including WOW6432Node) and the per-user and all-users
          Startup folders. Scheduled-task startup triggers and startup impact timing are not implemented yet.
          Disabling a registry item moves it to a Sentinel-managed backup key rather than using Windows' own
          undocumented "StartupApproved" flag format — fully reversible, but Task Manager's own UI won't show it
          as disabled since the entry is genuinely removed from the Run key.
        </CardContent>
      </Card>

      {isLoading && (
        <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          Loading cached results…
        </div>
      )}

      {isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center gap-3 py-4 text-sm">
            <AlertCircle className="h-4 w-4 text-destructive" />
            {error instanceof Error ? error.message : "Failed to load startup items"}
          </CardContent>
        </Card>
      )}

      {!isLoading && items.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No data yet. Click <span className="font-medium text-foreground">Scan</span> to read startup entries.
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {items.map((item) => (
          <StartupRow key={item.id} item={item} />
        ))}
      </div>
    </div>
  );
}
