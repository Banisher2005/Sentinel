import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, RefreshCw, ShieldAlert, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import type { LeftoverItem } from "@/types/system";

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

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

const CATEGORY_LABELS: Record<string, string> = {
  files: "Files & Folders",
  registry: "Registry",
  service: "Service",
};

const NOT_YET_SCANNED_CATEGORIES = [
  "Scheduled Tasks",
  "Firewall Rules",
  "Environment Variables",
  "Shell Extensions",
  "Context Menu",
  "File Associations",
];

export function Leftovers() {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [severityFilter, setSeverityFilter] = useState<"all" | LeftoverItem["severity"]>("all");

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leftovers"],
    queryFn: commands.getLeftovers,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanLeftovers,
    onSuccess: () => {
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["leftovers"] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (ids: number[]) => commands.deleteLeftoverItems(ids),
    onSuccess: () => {
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["leftovers"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const items = data ?? [];
  const filtered = useMemo(
    () => (severityFilter === "all" ? items : items.filter((i) => i.severity === severityFilter)),
    [items, severityFilter]
  );

  const totalReclaimable = useMemo(
    () => items.reduce((sum, i) => sum + (i.size_bytes ?? 0), 0),
    [items]
  );

  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllFiltered = () => setSelected(new Set(filtered.map((i) => i.id)));
  const clearSelection = () => setSelected(new Set());

  const deleteSelected = () => {
    if (selected.size === 0) return;
    if (
      window.confirm(
        `Permanently delete ${selected.size} leftover item(s)? Files are removed immediately; registry/service entries are deleted from the registry.`
      )
    ) {
      deleteMutation.mutate(Array.from(selected));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Leftovers</h1>
          <p className="text-sm text-muted-foreground">
            {items.length > 0
              ? `${items.length} items found · ${formatBytes(totalReclaimable)} reclaimable from files`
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
          This scan currently covers <span className="font-medium text-foreground">Files &amp; Folders</span>,{" "}
          <span className="font-medium text-foreground">orphaned Registry entries</span>, and{" "}
          <span className="font-medium text-foreground">orphaned Services</span>. Not yet implemented:{" "}
          {NOT_YET_SCANNED_CATEGORIES.join(", ")} — these are reserved in the schema and will show up here
          once built, rather than being faked now.
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        {(["all", "critical", "warning", "safe"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setSeverityFilter(s)}
            className={`rounded-full border px-3 py-1 text-xs capitalize transition-colors ${
              severityFilter === s ? "border-primary bg-primary/10 text-primary" : "border-input hover:bg-secondary"
            }`}
          >
            {s}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={selectAllFiltered} disabled={filtered.length === 0}>
            Select all shown
          </Button>
          <Button variant="outline" size="sm" onClick={clearSelection} disabled={selected.size === 0}>
            Clear
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={deleteSelected}
            disabled={selected.size === 0 || deleteMutation.isPending}
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete selected ({selected.size})
          </Button>
        </div>
      </div>

      {isLoading && (
        <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          Loading cached results…
        </div>
      )}

      {isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center gap-3 py-4 text-sm">
            <AlertCircle className="h-4 w-4 text-destructive" />
            {error instanceof Error ? error.message : "Failed to load leftovers"}
          </CardContent>
        </Card>
      )}

      {deleteMutation.data && deleteMutation.data.failed.length > 0 && (
        <Card className="border-warning/40 bg-warning/10">
          <CardContent className="space-y-1 py-3 text-xs">
            <p className="font-medium">{deleteMutation.data.failed.length} item(s) could not be deleted:</p>
            {deleteMutation.data.failed.map((f, i) => (
              <p key={i}>{f}</p>
            ))}
          </CardContent>
        </Card>
      )}

      {!isLoading && items.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No data yet. Click <span className="font-medium text-foreground">Scan</span> to sweep for leftovers.
            Scanning Installed Apps first improves accuracy (it's used to avoid flagging folders that belong to
            currently-installed programs).
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {filtered.map((item) => {
          const Icon = SEVERITY_ICON[item.severity];
          return (
            <Card key={item.id} className="glass">
              <CardContent className="flex items-start gap-3 p-4">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={selected.has(item.id)}
                  onChange={() => toggle(item.id)}
                />
                <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${SEVERITY_STYLES[item.severity]}`}>
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-secondary-foreground">
                      {CATEGORY_LABELS[item.category] ?? item.category}
                    </span>
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${SEVERITY_STYLES[item.severity]}`}>
                      {item.severity}
                    </span>
                    {item.size_bytes !== null && (
                      <span className="text-xs text-muted-foreground">{formatBytes(item.size_bytes)}</span>
                    )}
                  </div>
                  <p className="mt-1 break-all text-sm">{item.path}</p>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
