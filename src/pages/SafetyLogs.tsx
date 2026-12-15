import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  BookMarked,
  CheckCircle2,
  Clock,
  FileCode2,
  History,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldPlus,
  SlidersHorizontal,
  XCircle,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { commands } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import type { SafetySettings } from "@/types/system";

type RestoreFeedback =
  | { kind: "success"; message: string }
  | { kind: "warning"; message: string }
  | { kind: "error"; message: string }
  | null;

interface GuardrailOption {
  key: keyof SafetySettings;
  label: string;
  description: string;
  emphasis?: "warning";
}

const GUARDRAIL_OPTIONS: GuardrailOption[] = [
  {
    key: "use_recycle_bin",
    label: "Use Windows Recycle Bin by default",
    description:
      "Send deleted files, Explorer items, and leftovers to the Windows Recycle Bin instead of permanent deletion.",
  },
  {
    key: "auto_reg_backup",
    label: "Auto-backup registry keys (.reg) before edit/delete",
    description:
      "Automatically export a timestamped .reg snapshot to the Backup Vault before modifying or removing keys.",
  },
  {
    key: "dry_run_mode",
    label: "Dry-Run simulation mode",
    description:
      "Simulate cleanup, leftover removal, and registry fixes without writing or deleting anything on disk or registry.",
    emphasis: "warning",
  },
];

function formatTimestamp(value: string): string {
  if (!value) return "—";
  if (value.includes("T")) {
    return value.replace("T", " ").replace(/\.\d+Z?$|Z$/, "");
  }
  return value;
}

function PanelError({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">
            {error instanceof Error ? error.message : String(error ?? "Unknown error")}
          </p>
        </div>
      </div>
      <Button variant="outline" size="sm" onClick={onRetry} className="shrink-0 self-start sm:self-center">
        Retry
      </Button>
    </div>
  );
}

function GuardrailToggle({
  label,
  description,
  checked,
  disabled,
  emphasis,
  onToggle,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  emphasis?: "warning";
  onToggle: () => void;
}) {
  const activeTrack =
    emphasis === "warning" && checked
      ? "bg-warning border-warning"
      : checked
        ? "bg-primary border-primary"
        : "bg-muted border-input";

  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-background/40 p-3.5">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{label}</p>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={onToggle}
        className={cn(
          "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          activeTrack
        )}
      >
        <span
          className={cn(
            "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-sm transition-transform",
            checked ? "translate-x-6" : "translate-x-1"
          )}
        />
      </button>
    </div>
  );
}

export function SafetyLogs() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [restoreDescription, setRestoreDescription] = useState("");
  const [restoreFeedback, setRestoreFeedback] = useState<RestoreFeedback>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [actionTypeFilter, setActionTypeFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");

  const restorePointsQuery = useQuery({
    queryKey: ["restore-points"],
    queryFn: commands.getRestorePoints,
  });

  const safetySettingsQuery = useQuery({
    queryKey: ["safety-settings"],
    queryFn: commands.getSafetySettings,
  });

  const backupsQuery = useQuery({
    queryKey: ["registry-backups"],
    queryFn: commands.listRegistryBackups,
  });

  const actionLogsQuery = useQuery({
    queryKey: ["action-logs"],
    queryFn: () => commands.getActionLogs(200),
  });

  const createRestoreMutation = useMutation({
    mutationFn: (description: string) => commands.createRestorePoint(description),
    onSuccess: (created, description) => {
      if (created) {
        setRestoreFeedback({
          kind: "success",
          message: `System restore point "${description}" created successfully.`,
        });
        setRestoreDescription("");
      } else {
        setRestoreFeedback({
          kind: "warning",
          message:
            "Windows did not confirm restore point creation. Ensure Sentinel is elevated (Administrator), System Restore is enabled on C:, and the 24-hour creation cooldown has elapsed.",
        });
      }
      queryClient.invalidateQueries({ queryKey: ["restore-points"] });
      queryClient.invalidateQueries({ queryKey: ["action-logs"] });
    },
    onError: (err) => {
      setRestoreFeedback({
        kind: "error",
        message: err instanceof Error ? err.message : "Failed to create restore point",
      });
    },
  });

  const updateSettingsMutation = useMutation({
    mutationFn: (next: SafetySettings) => commands.updateSafetySettings(next),
    onMutate: () => {
      setSettingsError(null);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(["safety-settings"], updated);
      queryClient.invalidateQueries({ queryKey: ["action-logs"] });
    },
    onError: (err) => {
      setSettingsError(err instanceof Error ? err.message : "Failed to update safety settings");
    },
  });

  const handleCreateRestore = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = restoreDescription.trim();
    if (!trimmed || createRestoreMutation.isPending) return;
    setRestoreFeedback(null);
    createRestoreMutation.mutate(trimmed);
  };

  const handleToggleSetting = (key: keyof SafetySettings) => {
    const current = safetySettingsQuery.data;
    if (!current || updateSettingsMutation.isPending) return;
    updateSettingsMutation.mutate({
      ...current,
      [key]: !current[key],
    });
  };

  const refreshAll = () => {
    void Promise.all([
      restorePointsQuery.refetch(),
      safetySettingsQuery.refetch(),
      backupsQuery.refetch(),
      actionLogsQuery.refetch(),
    ]);
  };

  const isAnyFetching =
    restorePointsQuery.isFetching ||
    safetySettingsQuery.isFetching ||
    backupsQuery.isFetching ||
    actionLogsQuery.isFetching;

  const restorePoints = restorePointsQuery.data ?? [];
  const backups = backupsQuery.data ?? [];
  const logs = useMemo(() => actionLogsQuery.data ?? [], [actionLogsQuery.data]);

  const availableActionTypes = useMemo(() => {
    const unique = new Set(logs.map((entry) => entry.action_type));
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return logs.filter((entry) => {
      if (actionTypeFilter !== "all" && entry.action_type !== actionTypeFilter) {
        return false;
      }
      if (!needle) return true;
      return (
        entry.action_type.toLowerCase().includes(needle) ||
        entry.target.toLowerCase().includes(needle) ||
        (entry.detail?.toLowerCase().includes(needle) ?? false)
      );
    });
  }, [logs, actionTypeFilter, searchQuery]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Safety &amp; Audit Logs</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Windows System Restore checkpoints, safety guardrails, .reg backup vault, and full action audit trail.
          </p>
        </div>

        <Button variant="outline" size="sm" onClick={refreshAll} disabled={isAnyFetching}>
          <RefreshCw className={cn("h-3.5 w-3.5", isAnyFetching && "animate-spin")} />
          Refresh All
        </Button>
      </div>

      {safetySettingsQuery.data?.dry_run_mode && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-xs text-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>
            <span className="font-semibold">Dry-Run Simulation Mode is active.</span> Destructive cleanup,
            leftover deletion, and registry fixes will preview actions without modifying files or registry keys.
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Safety Guardrails */}
        <Card className="glass xl:col-span-5">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-primary" />
              <CardTitle className="text-base font-semibold text-foreground">Safety Guardrails</CardTitle>
            </div>
            {updateSettingsMutation.isPending && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Saving…
              </span>
            )}
          </CardHeader>
          <CardContent className="space-y-3">
            {safetySettingsQuery.isLoading && (
              <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">
                Loading safety settings…
              </div>
            )}

            {safetySettingsQuery.isError && (
              <PanelError
                title="Failed to load safety guardrails"
                error={safetySettingsQuery.error}
                onRetry={() => safetySettingsQuery.refetch()}
              />
            )}

            {settingsError && (
              <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{settingsError}</span>
              </div>
            )}

            {safetySettingsQuery.data && (
              <div className="space-y-2.5">
                {GUARDRAIL_OPTIONS.map((option) => (
                  <GuardrailToggle
                    key={option.key}
                    label={option.label}
                    description={option.description}
                    checked={safetySettingsQuery.data[option.key]}
                    disabled={updateSettingsMutation.isPending}
                    emphasis={option.emphasis}
                    onToggle={() => handleToggleSetting(option.key)}
                  />
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* System Restore Points */}
        <Card className="glass xl:col-span-7">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
            <div className="flex items-center gap-2">
              <ShieldPlus className="h-4 w-4 text-primary" />
              <div>
                <CardTitle className="text-base font-semibold text-foreground">
                  System Restore Points
                </CardTitle>
              </div>
            </div>
            <span className="rounded-full border border-border bg-secondary/70 px-2.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
              {restorePoints.length} {restorePoints.length === 1 ? "point" : "points"}
            </span>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleCreateRestore} className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                aria-label="Restore point description"
                value={restoreDescription}
                onChange={(e) => setRestoreDescription(e.target.value)}
                placeholder="Describe checkpoint (e.g. Before registry cleanup)"
                className="h-9 flex-1 rounded-lg border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <Button
                type="submit"
                disabled={createRestoreMutation.isPending || restoreDescription.trim().length === 0}
              >
                {createRestoreMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ShieldCheck className="h-4 w-4" />
                )}
                {createRestoreMutation.isPending ? "Creating…" : "Create Restore Point"}
              </Button>
            </form>

            {restoreFeedback && (
              <div
                role="status"
                className={cn(
                  "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs",
                  restoreFeedback.kind === "success" &&
                    "border-success/40 bg-success/10 text-foreground",
                  restoreFeedback.kind === "warning" &&
                    "border-warning/40 bg-warning/10 text-foreground",
                  restoreFeedback.kind === "error" &&
                    "border-destructive/40 bg-destructive/10 text-destructive"
                )}
              >
                {restoreFeedback.kind === "success" && (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                )}
                {restoreFeedback.kind === "warning" && (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                )}
                {restoreFeedback.kind === "error" && (
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                )}
                <span>{restoreFeedback.message}</span>
              </div>
            )}

            {restorePointsQuery.isLoading && (
              <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
                Querying Windows Restore Points…
              </div>
            )}

            {restorePointsQuery.isError && (
              <PanelError
                title="Unable to enumerate Windows Restore Points (may require Administrator privileges)"
                error={restorePointsQuery.error}
                onRetry={() => restorePointsQuery.refetch()}
              />
            )}

            {!restorePointsQuery.isLoading && !restorePointsQuery.isError && restorePoints.length === 0 && (
              <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
                No Windows System Restore points found. System Restore may be disabled for your system drive or
                require elevated Administrator privileges to query.
              </div>
            )}

            {!restorePointsQuery.isLoading && !restorePointsQuery.isError && restorePoints.length > 0 && (
              <div className="overflow-x-auto rounded-lg border border-border/60">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border/60 bg-secondary/40 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Seq #</th>
                      <th className="px-3 py-2 font-medium">Description</th>
                      <th className="px-3 py-2 font-medium">Type</th>
                      <th className="px-3 py-2 font-medium">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {restorePoints.map((rp) => (
                      <tr key={rp.sequence_number} className="hover:bg-secondary/30">
                        <td className="px-3 py-2 font-mono font-medium tabular-nums">
                          #{rp.sequence_number}
                        </td>
                        <td className="px-3 py-2 font-medium text-foreground">{rp.description}</td>
                        <td className="px-3 py-2">
                          <span className="rounded border border-border bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                            {rp.restore_point_type}
                          </span>
                        </td>
                        <td
                          className="whitespace-nowrap px-3 py-2 text-muted-foreground tabular-nums"
                          title={rp.creation_time}
                        >
                          {formatTimestamp(rp.creation_time)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* .reg Backup Vault */}
      <Card className="glass">
        <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
          <div className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-primary" />
            <div>
              <CardTitle className="text-base font-semibold text-foreground">.reg Backup Vault</CardTitle>
              <p className="text-xs text-muted-foreground">
                Automatic and manual registry snapshots exported before edits or removals.
              </p>
            </div>
          </div>
          <span className="rounded-full border border-border bg-secondary/70 px-2.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
            {backups.length} {backups.length === 1 ? "backup" : "backups"}
          </span>
        </CardHeader>
        <CardContent>
          {backupsQuery.isLoading && (
            <div className="flex h-24 items-center justify-center text-sm text-muted-foreground">
              Loading .reg backup vault…
            </div>
          )}

          {backupsQuery.isError && (
            <PanelError
              title="Failed to load registry backups"
              error={backupsQuery.error}
              onRetry={() => backupsQuery.refetch()}
            />
          )}

          {!backupsQuery.isLoading && !backupsQuery.isError && backups.length === 0 && (
            <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
              No .reg registry backups recorded yet. Snapshots appear here when Sentinel backs up or fixes registry keys.
            </div>
          )}

          {!backupsQuery.isLoading && !backupsQuery.isError && backups.length > 0 && (
            <div className="space-y-2.5">
              {backups.map((backup) => (
                <div
                  key={backup.id}
                  className="flex flex-col justify-between gap-3 rounded-lg border border-border/60 bg-background/40 p-3.5 lg:flex-row lg:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
                        <Clock className="h-3 w-3" />
                        {formatTimestamp(backup.created_at)}
                      </span>
                      <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                        {backup.reason}
                      </span>
                    </div>
                    <p className="break-all font-mono text-xs font-medium text-foreground">
                      {backup.registry_path}
                    </p>
                    <p className="break-all font-mono text-[11px] text-muted-foreground">
                      {backup.backup_file}
                    </p>
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0 self-start lg:self-center"
                    onClick={() =>
                      navigate(`/registry?path=${encodeURIComponent(backup.registry_path)}&tab=editor`)
                    }
                  >
                    <BookMarked className="h-3.5 w-3.5" />
                    Inspect Key
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Audit Trail */}
      <Card className="glass">
        <CardHeader className="space-y-3 pb-3">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-primary" />
              <div>
                <CardTitle className="text-base font-semibold text-foreground">Audit Trail</CardTitle>
                <p className="text-xs text-muted-foreground">
                  Chronological log of Sentinel actions, outcomes, and target paths.
                </p>
              </div>
            </div>
            <span className="text-xs text-muted-foreground tabular-nums">
              Showing {filteredLogs.length} of {logs.length} entries
            </span>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                aria-label="Search audit logs"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search target, detail, or action type…"
                className="h-9 w-full rounded-lg border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <select
              aria-label="Filter by action type"
              value={actionTypeFilter}
              onChange={(e) => setActionTypeFilter(e.target.value)}
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56"
            >
              <option value="all">All action types</option>
              {availableActionTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </div>
        </CardHeader>

        <CardContent>
          {actionLogsQuery.isLoading && (
            <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
              Loading audit trail…
            </div>
          )}

          {actionLogsQuery.isError && (
            <PanelError
              title="Failed to load audit logs"
              error={actionLogsQuery.error}
              onRetry={() => actionLogsQuery.refetch()}
            />
          )}

          {!actionLogsQuery.isLoading && !actionLogsQuery.isError && logs.length === 0 && (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
              No audit log entries recorded yet.
            </div>
          )}

          {!actionLogsQuery.isLoading &&
            !actionLogsQuery.isError &&
            logs.length > 0 &&
            filteredLogs.length === 0 && (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
                <span>No audit log entries match the active filters.</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setActionTypeFilter("all");
                    setSearchQuery("");
                  }}
                >
                  Clear filters
                </Button>
              </div>
            )}

          {!actionLogsQuery.isLoading && !actionLogsQuery.isError && filteredLogs.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border/60">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border/60 bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Timestamp</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Action</th>
                    <th className="px-3 py-2 font-medium">Target</th>
                    <th className="px-3 py-2 font-medium">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {filteredLogs.map((entry) => (
                    <tr key={entry.id} className="align-top hover:bg-secondary/30">
                      <td
                        className="whitespace-nowrap px-3 py-2.5 text-muted-foreground tabular-nums"
                        title={entry.occurred_at}
                      >
                        {formatTimestamp(entry.occurred_at)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        {entry.success ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success">
                            <CheckCircle2 className="h-3 w-3" />
                            OK
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
                            <XCircle className="h-3 w-3" />
                            Failed
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span className="rounded border border-border bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                          {entry.action_type}
                        </span>
                      </td>
                      <td className="max-w-xs break-all px-3 py-2.5 font-mono text-foreground">
                        {entry.target}
                      </td>
                      <td className="max-w-sm px-3 py-2.5 text-muted-foreground">
                        {entry.detail || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
