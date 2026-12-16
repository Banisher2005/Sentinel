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
  ShieldAlert,
  ShieldCheck,
  ShieldPlus,
  SlidersHorizontal,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import type { SafetySettings } from "@/types/system";

type RestoreFeedback =
  | { kind: "success"; message: string }
  | { kind: "warning"; message: string }
  | { kind: "error"; message: string }
  | null;

interface GuardrailOption {
  key: keyof SafetySettings;
  simpleLabel: string;
  simpleDescription: string;
  nerdLabel: string;
  nerdDescription: string;
  emphasis?: "warning";
}

const GUARDRAIL_OPTIONS: GuardrailOption[] = [
  {
    key: "use_recycle_bin",
    simpleLabel: "Send deleted files to Recycle Bin",
    simpleDescription:
      "Move removed files and leftovers to the Windows Recycle Bin so you can recover them if needed.",
    nerdLabel: "Use Windows Recycle Bin by default",
    nerdDescription:
      "Send deleted files, Explorer items, and leftovers to the Windows Recycle Bin instead of permanent deletion.",
  },
  {
    key: "auto_reg_backup",
    simpleLabel: "Back up Windows settings before changes",
    simpleDescription:
      "Save a recovery copy of Windows settings automatically before Sentinel makes any changes.",
    nerdLabel: "Auto-backup registry keys (.reg) before edit/delete",
    nerdDescription:
      "Automatically export a timestamped .reg snapshot to the Backup Vault before modifying or removing keys.",
  },
  {
    key: "dry_run_mode",
    simpleLabel: "Preview changes before deleting (no real changes)",
    simpleDescription:
      "Test cleanups safely first to see what would be removed without changing or deleting anything.",
    nerdLabel: "Dry-Run simulation mode",
    nerdDescription:
      "Simulate cleanup, leftover removal, and registry fixes without writing or deleting anything on disk or registry.",
    emphasis: "warning",
  },
];

function formatActionTypeLabel(actionType: string): string {
  switch (actionType) {
    case "registry_backup":
      return "Settings backup";
    case "delete_leftover":
      return "Removed leftover";
    case "create_restore_point":
      return "Restore point";
    default:
      return actionType.replace(/_/g, " ");
  }
}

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
    <div className="frost-panel flex min-w-0 flex-col gap-3 rounded-xl border-destructive/40 bg-destructive/10 p-3.5 shadow-color-destructive sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">{title}</p>
          <p className="break-words text-xs font-normal text-muted-foreground">
            {error instanceof Error ? error.message : String(error ?? "Unknown error")}
          </p>
        </div>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={onRetry}
        className="shrink-0 self-start whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring sm:self-center"
      >
        Retry
      </Button>
    </div>
  );
}

function SafetyKpiCard({
  icon: Icon,
  label,
  value,
  sub,
  badgeLabel,
  badgeTone,
  delay = 0,
}: {
  icon: LucideIcon;
  label: string;
  value: number;
  sub: string;
  badgeLabel?: string;
  badgeTone?: "success" | "warning" | "destructive";
  delay?: number;
}) {
  const badgeClass =
    badgeTone === "destructive"
      ? "bg-destructive/15 text-destructive shadow-color-destructive"
      : badgeTone === "warning"
        ? "bg-warning/15 text-warning shadow-color-warning"
        : "bg-success/15 text-success shadow-color-success";

  return (
    <SpotlightBentoCard delay={delay} className="min-w-0">
      <CardContent className="flex min-w-0 flex-col justify-between gap-2 p-4">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
            <Icon className="h-4 w-4" />
          </div>
          {badgeLabel ? (
            <span
              className={cn(
                "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium",
                badgeClass
              )}
            >
              {badgeLabel}
            </span>
          ) : null}
        </div>
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-muted-foreground">{label}</p>
          <AnimatedCounter
            value={value}
            className="num-hero mt-0.5 block text-2xl text-foreground"
          />
          <p className="mt-0.5 truncate text-xs font-normal text-muted-foreground">{sub}</p>
        </div>
      </CardContent>
    </SpotlightBentoCard>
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
  const activeTrack = checked
    ? "bg-primary border-primary shadow-color-primary"
    : "bg-muted border-input";

  return (
    <div className="frost-panel flex min-w-0 items-center justify-between gap-3 rounded-xl p-3.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-foreground">{label}</p>
          {emphasis === "warning" && checked ? (
            <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning shadow-color-warning">
              Simulation active
            </span>
          ) : null}
        </div>
        <p className="text-xs font-normal text-muted-foreground">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={onToggle}
        className={cn(
          "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50",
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
  const { nerdMode } = useNerdMode();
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

  const activeGuardrailCount = useMemo(() => {
    const settings = safetySettingsQuery.data;
    if (!settings) return 0;
    return [settings.use_recycle_bin, settings.auto_reg_backup, settings.dry_run_mode].filter(
      Boolean
    ).length;
  }, [safetySettingsQuery.data]);

  const failureCount = useMemo(
    () => logs.filter((entry) => !entry.success).length,
    [logs]
  );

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

  const urgentHeaderCopy = safetySettingsQuery.data?.dry_run_mode
    ? nerdMode
      ? "Simulation active — Protect system first with a restore point before switching to live cleanup."
      : "Preview mode is on — Create a Windows restore point before making real changes."
    : failureCount > 0
      ? nerdMode
        ? `Action required: ${failureCount} failed audit ${failureCount === 1 ? "event" : "events"} recorded — Protect system first before retrying.`
        : `Needs attention: ${failureCount} ${failureCount === 1 ? "action" : "actions"} could not complete — Create a restore point before retrying.`
      : nerdMode
        ? "Protect system first — Create a restore point and verify .reg auto-backup before system edits."
        : "Protect your PC first — Create a restore point before making major cleanups.";

  return (
    <div className="min-w-0 space-y-6">
      <ScrollGlassHeader
        title={nerdMode ? "Safety & Logs" : "Backups & Safety"}
        tag={
          safetySettingsQuery.data?.dry_run_mode
            ? nerdMode
              ? "Dry-Run Active"
              : "Preview Mode"
            : nerdMode
              ? "Guarded"
              : "Protected"
        }
        description={
          nerdMode
            ? "Windows System Restore checkpoints, safety guardrails, .reg backup vault, and full action audit trail."
            : "Keep your PC safe with restore points, automatic settings backups, and a history of recent changes."
        }
        urgentCopy={urgentHeaderCopy}
        actions={
          <>
            <NerdModeToggle />
            <Button
              variant="outline"
              size="sm"
              onClick={refreshAll}
              disabled={isAnyFetching}
              className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", isAnyFetching && "animate-spin")} />
              Refresh
            </Button>
          </>
        }
      />

      <FadeGroup className="space-y-6">
        {safetySettingsQuery.data?.dry_run_mode && (
          <div
            role="status"
            className="frost-panel flex min-w-0 items-start gap-2.5 rounded-xl border-warning/40 bg-warning/10 px-4 py-3 text-xs font-normal text-foreground shadow-color-warning"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0">
              {nerdMode ? (
                <>
                  <span className="font-semibold">Dry-Run Simulation Mode is active.</span> Destructive
                  cleanup, leftover deletion, and registry fixes will preview actions without modifying
                  files or registry keys.
                </>
              ) : (
                <>
                  <span className="font-semibold">Preview Mode is active.</span> Cleanups will only
                  show what would be removed without changing or deleting anything on your PC.
                </>
              )}
            </div>
          </div>
        )}

        <ScrollReveal delay={0}>
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SafetyKpiCard
              icon={SlidersHorizontal}
              label={nerdMode ? "Guardrails Enabled" : "Safety Rules On"}
              value={activeGuardrailCount}
              sub={nerdMode ? "Out of 3 protection rules" : "Out of 3 safety protections"}
              badgeLabel={activeGuardrailCount >= 2 ? "Protected" : "Action required"}
              badgeTone={activeGuardrailCount >= 2 ? "success" : "warning"}
              delay={0}
            />
            <SafetyKpiCard
              icon={ShieldPlus}
              label={nerdMode ? "Restore Checkpoints" : "Restore Points"}
              value={restorePoints.length}
              sub={nerdMode ? "Windows System Restore" : "Windows recovery points"}
              badgeLabel={
                restorePoints.length > 0
                  ? "Ready"
                  : nerdMode
                    ? "Protect system first"
                    : "Create one first"
              }
              badgeTone={restorePoints.length > 0 ? "success" : "warning"}
              delay={0.05}
            />
            <SafetyKpiCard
              icon={FileCode2}
              label={nerdMode ? ".reg Backup Vault" : "Saved Backups"}
              value={backups.length}
              sub={nerdMode ? "Exported registry snapshots" : "Settings copies saved"}
              delay={0.1}
            />
            <SafetyKpiCard
              icon={ShieldAlert}
              label={nerdMode ? "Audit Failures" : "Issues Found"}
              value={failureCount}
              sub={
                nerdMode
                  ? `${logs.length} total recorded events`
                  : `${logs.length} recent actions logged`
              }
              badgeLabel={failureCount > 0 ? "Action required" : "All clear"}
              badgeTone={failureCount > 0 ? "destructive" : "success"}
              delay={0.15}
            />
          </div>
        </ScrollReveal>

        <ScrollReveal delay={0.05}>
          <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-12">
            {/* Safety Guardrails */}
            <SpotlightBentoCard delay={0} className="min-w-0 xl:col-span-5">
              <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 pb-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                    <SlidersHorizontal className="h-4 w-4" />
                  </div>
                  <CardTitle className="truncate text-base font-semibold text-foreground">
                    {nerdMode ? "Safety Guardrails" : "Safety Rules"}
                  </CardTitle>
                </div>
                {updateSettingsMutation.isPending && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                    Saving…
                  </span>
                )}
              </CardHeader>
              <CardContent className="min-w-0 space-y-3">
                {safetySettingsQuery.isLoading && (
                  <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">
                    Loading safety settings…
                  </div>
                )}

                {safetySettingsQuery.isError && (
                  <PanelError
                    title={
                      nerdMode
                        ? "Failed to load safety guardrails"
                        : "Failed to load safety rules"
                    }
                    error={safetySettingsQuery.error}
                    onRetry={() => safetySettingsQuery.refetch()}
                  />
                )}

                {settingsError && (
                  <div className="frost-panel flex min-w-0 items-center gap-2 rounded-xl border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive shadow-color-destructive">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{settingsError}</span>
                  </div>
                )}

                {safetySettingsQuery.data && (
                  <div className="min-w-0 space-y-3">
                    {GUARDRAIL_OPTIONS.map((option) => (
                      <GuardrailToggle
                        key={option.key}
                        label={nerdMode ? option.nerdLabel : option.simpleLabel}
                        description={nerdMode ? option.nerdDescription : option.simpleDescription}
                        checked={safetySettingsQuery.data[option.key]}
                        disabled={updateSettingsMutation.isPending}
                        emphasis={option.emphasis}
                        onToggle={() => handleToggleSetting(option.key)}
                      />
                    ))}
                  </div>
                )}
              </CardContent>
            </SpotlightBentoCard>

            {/* System Restore Points */}
            <SpotlightBentoCard delay={0.05} className="min-w-0 xl:col-span-7">
              <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 pb-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                    <ShieldPlus className="h-4 w-4" />
                  </div>
                  <CardTitle className="truncate text-base font-semibold text-foreground">
                    {nerdMode ? "System Restore Points" : "Windows Restore Points"}
                  </CardTitle>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                  <AnimatedCounter value={restorePoints.length} className="num-hero" />{" "}
                  {restorePoints.length === 1 ? "point" : "points"}
                </span>
              </CardHeader>
              <CardContent className="min-w-0 space-y-4">
                <form
                  onSubmit={handleCreateRestore}
                  className="flex min-w-0 flex-col gap-2 sm:flex-row"
                >
                  <input
                    type="text"
                    aria-label="Restore point description"
                    value={restoreDescription}
                    onChange={(e) => setRestoreDescription(e.target.value)}
                    placeholder={
                      nerdMode
                        ? "Protect system first — describe checkpoint (e.g. Before registry cleanup)"
                        : "Describe this backup (e.g. Before cleaning old apps)"
                    }
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background/75 px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <Button
                    type="submit"
                    className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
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
                      "frost-panel flex min-w-0 items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs font-normal",
                      restoreFeedback.kind === "success" &&
                        "border-success/40 bg-success/10 text-foreground shadow-color-success",
                      restoreFeedback.kind === "warning" &&
                        "border-warning/40 bg-warning/10 text-foreground shadow-color-warning",
                      restoreFeedback.kind === "error" &&
                        "border-destructive/40 bg-destructive/10 text-destructive shadow-color-destructive"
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
                    <span className="min-w-0 break-words">{restoreFeedback.message}</span>
                  </div>
                )}

                {restorePointsQuery.isLoading && (
                  <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
                    {nerdMode ? "Querying Windows Restore Points…" : "Checking Windows Restore Points…"}
                  </div>
                )}

                {restorePointsQuery.isError && (
                  <PanelError
                    title={
                      nerdMode
                        ? "Unable to enumerate Windows Restore Points (may require Administrator privileges)"
                        : "Could not load Windows Restore Points (may require Administrator permission)"
                    }
                    error={restorePointsQuery.error}
                    onRetry={() => restorePointsQuery.refetch()}
                  />
                )}

                {!restorePointsQuery.isLoading &&
                  !restorePointsQuery.isError &&
                  restorePoints.length === 0 && (
                    <div className="frost-panel rounded-xl px-4 py-6 text-center text-xs font-normal text-muted-foreground">
                      {nerdMode
                        ? "No Windows System Restore points found. System Restore may be disabled for your system drive or require elevated Administrator privileges to query."
                        : "No Windows restore points found yet. System Restore may be turned off in Windows or require Administrator permission."}
                    </div>
                  )}

                {!restorePointsQuery.isLoading &&
                  !restorePointsQuery.isError &&
                  restorePoints.length > 0 && (
                    <div className="min-w-0 space-y-3">
                      {restorePoints.map((rp) => (
                        <div
                          key={rp.sequence_number}
                          className="frost-panel flex min-w-0 flex-col justify-between gap-2 rounded-xl p-3.5 sm:flex-row sm:items-center"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                            <span className="num-hero shrink-0 font-mono text-xs text-primary">
                              #{rp.sequence_number}
                            </span>
                            <span className="min-w-0 break-words text-sm font-medium text-foreground">
                              {rp.description}
                            </span>
                          </div>
                          <div className="flex min-w-0 flex-wrap items-center gap-2.5 sm:shrink-0">
                            {nerdMode && <CodeMark>{rp.restore_point_type}</CodeMark>}
                            <span
                              className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground tabular-nums"
                              title={rp.creation_time}
                            >
                              <Clock className="h-3 w-3 shrink-0" />
                              {formatTimestamp(rp.creation_time)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
              </CardContent>
            </SpotlightBentoCard>
          </div>
        </ScrollReveal>

        {/* .reg Backup Vault */}
        <ScrollReveal delay={0.1}>
          <SpotlightBentoCard delay={0.05} className="min-w-0">
            <CardHeader className="flex-row items-center justify-between gap-3 space-y-0 pb-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                  <FileCode2 className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <CardTitle className="text-base font-semibold text-foreground">
                    {nerdMode ? ".reg Backup Vault" : "Saved Settings Backups"}
                  </CardTitle>
                  <p className="text-xs font-normal text-muted-foreground">
                    {nerdMode
                      ? "Automatic and manual registry snapshots exported before edits or removals."
                      : "Automatic copies of Windows settings saved before any changes are made."}
                  </p>
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                <AnimatedCounter value={backups.length} className="num-hero" />{" "}
                {backups.length === 1 ? "backup" : "backups"}
              </span>
            </CardHeader>
            <CardContent className="min-w-0">
              {backupsQuery.isLoading && (
                <div className="flex h-24 items-center justify-center text-sm text-muted-foreground">
                  {nerdMode ? "Loading .reg backup vault…" : "Loading saved settings backups…"}
                </div>
              )}

              {backupsQuery.isError && (
                <PanelError
                  title={
                    nerdMode
                      ? "Failed to load registry backups"
                      : "Failed to load saved settings backups"
                  }
                  error={backupsQuery.error}
                  onRetry={() => backupsQuery.refetch()}
                />
              )}

              {!backupsQuery.isLoading && !backupsQuery.isError && backups.length === 0 && (
                <div className="frost-panel rounded-xl px-4 py-6 text-center text-xs font-normal text-muted-foreground">
                  {nerdMode
                    ? "No .reg registry backups recorded yet. Snapshots appear here when Sentinel backs up or fixes registry keys."
                    : "No saved settings backups yet. Backups appear here automatically whenever Sentinel makes changes."}
                </div>
              )}

              {!backupsQuery.isLoading && !backupsQuery.isError && backups.length > 0 && (
                <div className="min-w-0 space-y-3">
                  {backups.map((backup) => (
                    <div
                      key={backup.id}
                      className="frost-panel flex min-w-0 flex-col justify-between gap-3 rounded-xl p-3.5 lg:flex-row lg:items-center"
                    >
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground tabular-nums">
                            <Clock className="h-3 w-3 shrink-0" />
                            {formatTimestamp(backup.created_at)}
                          </span>
                          <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-primary/20 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                            {backup.reason}
                          </span>
                        </div>
                        {nerdMode && (
                          <>
                            <div className="min-w-0">
                              <CodeMark className="inline-block max-w-full font-medium text-foreground">
                                {backup.registry_path}
                              </CodeMark>
                            </div>
                            <div className="min-w-0">
                              <CodeMark className="inline-block max-w-full text-muted-foreground">
                                {backup.backup_file}
                              </CodeMark>
                            </div>
                          </>
                        )}
                      </div>

                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0 self-start whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring lg:self-center"
                        onClick={() =>
                          navigate(
                            `/registry?path=${encodeURIComponent(backup.registry_path)}&tab=editor`
                          )
                        }
                      >
                        <BookMarked className="h-3.5 w-3.5" />
                        {nerdMode ? "Inspect Key" : "View Setting"}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </SpotlightBentoCard>
        </ScrollReveal>

        {/* Audit Trail */}
        <ScrollReveal delay={0.15}>
          <SpotlightBentoCard delay={0.1} className="min-w-0">
            <CardHeader className="min-w-0 space-y-3 pb-3">
              <div className="flex min-w-0 flex-col justify-between gap-3 sm:flex-row sm:items-center">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
                    <History className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base font-semibold text-foreground">
                      {nerdMode ? "Audit Trail" : "Recent Activity"}
                    </CardTitle>
                    <p className="text-xs font-normal text-muted-foreground">
                      {nerdMode
                        ? "Chronological log of Sentinel actions, outcomes, and target paths."
                        : "Timeline of recent cleanups, backups, and system checks."}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                  Showing{" "}
                  <AnimatedCounter value={filteredLogs.length} className="num-hero text-foreground" />{" "}
                  of{" "}
                  <AnimatedCounter value={logs.length} className="num-hero text-foreground" />{" "}
                  entries
                </span>
              </div>

              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    aria-label="Search audit logs"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={
                      nerdMode
                        ? "Search target, detail, or action type…"
                        : "Search recent activity…"
                    }
                    className="h-9 w-full min-w-0 rounded-lg border border-input bg-background/75 pl-8 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>

                <select
                  aria-label="Filter by action type"
                  value={actionTypeFilter}
                  onChange={(e) => setActionTypeFilter(e.target.value)}
                  className="h-9 min-w-0 rounded-lg border border-input bg-background/75 px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56"
                >
                  <option value="all">{nerdMode ? "All action types" : "All activity"}</option>
                  {availableActionTypes.map((type) => (
                    <option key={type} value={type}>
                      {nerdMode ? type : formatActionTypeLabel(type)}
                    </option>
                  ))}
                </select>
              </div>
            </CardHeader>

            <CardContent className="min-w-0">
              {actionLogsQuery.isLoading && (
                <div className="flex h-28 items-center justify-center text-sm text-muted-foreground">
                  {nerdMode ? "Loading audit trail…" : "Loading recent activity…"}
                </div>
              )}

              {actionLogsQuery.isError && (
                <PanelError
                  title={nerdMode ? "Failed to load audit logs" : "Failed to load recent activity"}
                  error={actionLogsQuery.error}
                  onRetry={() => actionLogsQuery.refetch()}
                />
              )}

              {!actionLogsQuery.isLoading && !actionLogsQuery.isError && logs.length === 0 && (
                <div className="frost-panel rounded-xl px-4 py-8 text-center text-xs font-normal text-muted-foreground">
                  {nerdMode ? "No audit log entries recorded yet." : "No recent activity recorded yet."}
                </div>
              )}

              {!actionLogsQuery.isLoading &&
                !actionLogsQuery.isError &&
                logs.length > 0 &&
                filteredLogs.length === 0 && (
                  <div className="frost-panel flex flex-col items-center gap-2 rounded-xl px-4 py-8 text-center text-xs font-normal text-muted-foreground">
                    <span>
                      {nerdMode
                        ? "No audit log entries match the active filters."
                        : "No activity entries match the active filters."}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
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
                <div className="min-w-0 space-y-3">
                  {filteredLogs.map((entry) => (
                    <div
                      key={entry.id}
                      className="frost-panel min-w-0 space-y-2.5 rounded-xl p-3.5"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {entry.success ? (
                            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-success/15 px-2.5 py-0.5 text-xs font-medium text-success shadow-color-success">
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                              OK
                            </span>
                          ) : (
                            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-destructive/15 px-2.5 py-0.5 text-xs font-medium text-destructive shadow-color-destructive">
                              <XCircle className="h-3.5 w-3.5 shrink-0" />
                              Failed
                            </span>
                          )}
                          {nerdMode ? (
                            <CodeMark>{entry.action_type}</CodeMark>
                          ) : (
                            <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-secondary/80 px-2 py-0.5 text-xs font-medium text-foreground">
                              {formatActionTypeLabel(entry.action_type)}
                            </span>
                          )}
                        </div>
                        <span
                          className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground tabular-nums"
                          title={entry.occurred_at}
                        >
                          <Clock className="h-3 w-3 shrink-0" />
                          {formatTimestamp(entry.occurred_at)}
                        </span>
                      </div>

                      <div className="grid min-w-0 grid-cols-1 gap-2 md:grid-cols-12 md:items-start">
                        <div className="min-w-0 md:col-span-7">
                          {nerdMode ? (
                            <CodeMark className="inline-block max-w-full">{entry.target}</CodeMark>
                          ) : (
                            <span className="block truncate text-xs font-medium text-foreground">
                              {entry.target}
                            </span>
                          )}
                        </div>
                        <p className="min-w-0 break-words text-xs font-normal text-muted-foreground md:col-span-5 md:text-right">
                          {entry.detail || "—"}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </SpotlightBentoCard>
        </ScrollReveal>
      </FadeGroup>
    </div>
  );
}
