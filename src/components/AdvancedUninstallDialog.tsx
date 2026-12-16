import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FlaskConical,
  Loader2,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { CodeMark } from "@/components/ui/code-mark";
import { AnimatedCounter } from "@/components/ui/motion-primitives";
import { commands } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import type {
  AdvancedUninstallOptions,
  AdvancedUninstallReport,
  InstalledApp,
  UninstallMode,
} from "@/types/system";

const MODE_DESCRIPTIONS: Record<UninstallMode, string> = {
  normal:
    "Runs the program's own uninstaller exactly as Add/Remove Programs would — you'll see its normal dialogs.",
  silent:
    "Runs without dialogs when possible. Falls back to a best-effort silent flag if the vendor didn't register one — not all installers honor this.",
  force:
    "Silent, and removes the app's registry entry and install folder afterward even if the uninstaller reports a non-zero exit code.",
};

export function AdvancedUninstallDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [mode, setMode] = useState<UninstallMode>("normal");
  const [createRestorePoint, setCreateRestorePoint] = useState(true);
  const [removeLeftovers, setRemoveLeftovers] = useState(false);
  const [useRecycleBin, setUseRecycleBin] = useState(true);
  const [scanLeftoversAfter, setScanLeftoversAfter] = useState(true);
  const [dryRun, setDryRun] = useState(false);
  const [report, setReport] = useState<AdvancedUninstallReport | null>(null);

  const mutation = useMutation({
    mutationFn: (options: AdvancedUninstallOptions) =>
      commands.advancedUninstallApp(app.id, options),
    onSuccess: (result) => {
      setReport(result);
      if (!result.dry_run) {
        queryClient.invalidateQueries({ queryKey: ["installed-apps"] });
        queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
      }
      if (result.leftovers_detected > 0) {
        queryClient.invalidateQueries({ queryKey: ["leftovers"] });
      }
    },
  });

  const willRemoveLeftovers = removeLeftovers || mode === "force";
  const registryPath = app.registry_path?.trim();
  const installPath = app.install_path?.trim();

  const run = () => {
    mutation.mutate({
      mode,
      create_restore_point: createRestorePoint,
      remove_leftovers: willRemoveLeftovers,
      use_recycle_bin: useRecycleBin,
      scan_leftovers_after: scanLeftoversAfter,
      dry_run: dryRun,
    });
  };

  const handleViewLeftovers = () => {
    onClose();
    navigate("/leftovers");
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="advanced-uninstall-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="glass-strong max-h-[90svh] w-full max-w-lg overflow-y-auto overflow-x-hidden rounded-xl shadow-frost">
        <div className="flex min-w-0 items-start justify-between gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2
                id="advanced-uninstall-title"
                className="min-w-0 truncate text-sm font-semibold text-foreground"
              >
                Uninstall {app.name}
              </h2>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
                  dryRun || report?.dry_run
                    ? "border border-primary/25 bg-primary/12 text-primary shadow-color-primary"
                    : "border border-destructive/25 bg-destructive/15 text-destructive shadow-color-destructive"
                )}
              >
                {dryRun || report?.dry_run ? "Dry-run preview" : "Urgent purge"}
              </span>
            </div>
            <p className="text-xs font-normal text-muted-foreground">
              Choose execution mode, safety guardrails, and post-uninstall cleanup.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close uninstall dialog"
            onClick={onClose}
            className="shrink-0 whitespace-nowrap rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-primary/12 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!report ? (
          <div className="min-w-0 space-y-4 px-5 pb-5 pt-1">
            <div className="space-y-2">
              {(["normal", "silent", "force"] as UninstallMode[]).map((m) => (
                <label
                  key={m}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-xl p-3 text-sm transition-colors",
                    mode === m
                      ? "bg-primary/10 ring-1 ring-primary/40 shadow-color-primary"
                      : "frost-panel hover:border-primary/25"
                  )}
                >
                  <input
                    type="radio"
                    name="uninstall-mode"
                    aria-labelledby={`mode-title-${m}`}
                    aria-describedby={`mode-desc-${m}`}
                    className="mt-1 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    checked={mode === m}
                    onChange={() => setMode(m)}
                  />
                  <div className="min-w-0 flex-1">
                    <p id={`mode-title-${m}`} className="font-semibold capitalize text-foreground">
                      {m}
                    </p>
                    <p id={`mode-desc-${m}`} className="text-xs font-normal text-muted-foreground">
                      {MODE_DESCRIPTIONS[m]}
                    </p>
                  </div>
                </label>
              ))}
            </div>

            <div className="frost-panel space-y-2.5 rounded-xl p-3.5">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={createRestorePoint}
                  onChange={(e) => setCreateRestorePoint(e.target.checked)}
                  className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>Create a System Restore point first</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={willRemoveLeftovers}
                  disabled={mode === "force"}
                  onChange={(e) => setRemoveLeftovers(e.target.checked)}
                  className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>
                  Also remove leftover registry key &amp; install folder
                  {mode === "force" && (
                    <span className="ml-1 text-xs font-normal text-muted-foreground">
                      (always on in Force mode)
                    </span>
                  )}
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={useRecycleBin}
                  onChange={(e) => setUseRecycleBin(e.target.checked)}
                  className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>Move removed files to Recycle Bin</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={scanLeftoversAfter}
                  onChange={(e) => setScanLeftoversAfter(e.target.checked)}
                  className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>Scan for system-wide leftovers after uninstall</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                  className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>Dry-Run simulation (preview without deleting)</span>
              </label>
            </div>

            {(installPath || registryPath) && (
              <div className="frost-panel min-w-0 space-y-2 rounded-xl p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">Removal targets</span>
                  <span className="text-xs font-medium text-primary">
                    {willRemoveLeftovers
                      ? dryRun
                        ? "Marked for removal (dry-run)"
                        : "Marked for removal"
                      : dryRun
                        ? "Previewed only"
                        : "Vendor uninstaller scope"}
                  </span>
                </div>
                {installPath && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium text-muted-foreground">Install folder</span>
                    <CodeMark
                      className={cn(
                        "min-w-0 max-w-full break-all",
                        willRemoveLeftovers && "strike-highlight"
                      )}
                    >
                      {installPath}
                    </CodeMark>
                  </div>
                )}
                {registryPath && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium text-muted-foreground">Registry path</span>
                    <CodeMark
                      className={cn(
                        "min-w-0 max-w-full break-all",
                        willRemoveLeftovers && "strike-highlight"
                      )}
                    >
                      {registryPath}
                    </CodeMark>
                  </div>
                )}
              </div>
            )}

            {dryRun ? (
              <div className="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary/10 p-3 text-xs font-normal text-foreground shadow-color-primary">
                <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <span>
                  Dry-Run simulation enabled — Sentinel will preview the uninstaller command,
                  backup steps, and target cleanup paths without modifying files or the registry.
                </span>
              </div>
            ) : (
              <div className="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 p-3 text-xs font-normal text-amber-900 shadow-color-warning dark:text-warning">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  This runs the vendor&apos;s uninstaller and, if selected, removes files and a
                  registry key (backing up the key first). Enable Recycle Bin or a restore point
                  to keep changes recoverable.
                </span>
              </div>
            )}

            {mutation.isError && (
              <p role="alert" className="text-xs font-medium text-destructive">
                {mutation.error instanceof Error
                  ? mutation.error.message
                  : "Uninstall failed to start"}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                variant="outline"
                onClick={onClose}
                disabled={mutation.isPending}
                className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </Button>
              <Button
                variant={dryRun ? "default" : "destructive"}
                onClick={run}
                disabled={mutation.isPending}
                className={cn(
                  "shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring",
                  dryRun ? "shadow-color-primary" : "shadow-color-destructive"
                )}
              >
                {mutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : !dryRun ? (
                  <Trash2 className="h-4 w-4" />
                ) : null}
                {mutation.isPending
                  ? dryRun
                    ? "Simulating…"
                    : "Purging…"
                  : dryRun
                    ? "Simulate Uninstall"
                    : "Purge app"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="min-w-0 space-y-4 px-5 pb-5 pt-1">
            {report.dry_run && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary/10 p-3 text-xs text-foreground shadow-color-primary"
              >
                <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <div className="min-w-0">
                  <p className="font-semibold text-primary">Dry-Run Simulation</p>
                  <p className="font-normal text-muted-foreground">
                    Preview only — no uninstaller was executed and no files or registry keys were
                    deleted.
                  </p>
                </div>
              </div>
            )}

            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              {report.uninstaller_success ? (
                <CheckCircle2 className="h-5 w-5 shrink-0 text-primary" />
              ) : (
                <AlertTriangle className="h-5 w-5 shrink-0 text-warning" />
              )}
              <span>
                {report.dry_run
                  ? "Dry-run preview completed"
                  : report.uninstaller_success
                    ? "Uninstall completed"
                    : "Uninstall finished with warnings"}
              </span>
            </div>

            <ul className="frost-panel min-w-0 space-y-2.5 rounded-xl p-3.5 text-xs text-muted-foreground">
              <li className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span>Target app:</span>
                <span
                  className={cn(
                    "font-medium text-foreground",
                    (report.dry_run || report.uninstaller_success) && "strike-highlight"
                  )}
                >
                  {report.app_name}
                </span>
              </li>

              {report.restore_point_requested && (
                <li>
                  Restore point:{" "}
                  <span className="font-medium text-foreground">
                    {report.restore_point_created
                      ? "created"
                      : report.dry_run
                        ? "simulated (not created)"
                        : "not confirmed (see warnings)"}
                  </span>
                </li>
              )}

              {report.uninstaller_command && (
                <li className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>Command:</span>
                    {report.used_silent_heuristic && (
                      <span className="rounded-md bg-primary/12 px-2 py-0.5 text-xs font-medium text-primary shadow-color-primary">
                        silent heuristic
                      </span>
                    )}
                  </div>
                  <CodeMark className="min-w-0 max-w-full break-all">
                    {report.uninstaller_command}
                  </CodeMark>
                </li>
              )}

              <li className="flex min-w-0 flex-col gap-1">
                <div>
                  Registry key removed:{" "}
                  <span className="font-medium text-foreground">
                    {report.registry_key_removed
                      ? "yes"
                      : report.dry_run && willRemoveLeftovers
                        ? "marked for removal (dry-run)"
                        : "no"}
                  </span>
                </div>
                {registryPath && (
                  <CodeMark
                    className={cn(
                      "min-w-0 max-w-full break-all",
                      (report.registry_key_removed || (report.dry_run && willRemoveLeftovers)) &&
                        "strike-highlight"
                    )}
                  >
                    {registryPath}
                  </CodeMark>
                )}
              </li>

              <li className="flex min-w-0 flex-col gap-1">
                <div>
                  Install folder removed:{" "}
                  <span className="font-medium text-foreground">
                    {report.install_folder_removed
                      ? "yes"
                      : report.dry_run && willRemoveLeftovers
                        ? "marked for removal (dry-run)"
                        : "no"}
                  </span>
                </div>
                {installPath && (
                  <CodeMark
                    className={cn(
                      "min-w-0 max-w-full break-all",
                      (report.install_folder_removed ||
                        (report.dry_run && willRemoveLeftovers)) &&
                        "strike-highlight"
                    )}
                  >
                    {installPath}
                  </CodeMark>
                )}
              </li>

              {report.registry_backup_file && (
                <li className="flex min-w-0 flex-col gap-1">
                  <span>Registry backup:</span>
                  <CodeMark className="min-w-0 max-w-full break-all">
                    {report.registry_backup_file}
                  </CodeMark>
                </li>
              )}

              <li>
                Leftovers detected:{" "}
                <AnimatedCounter
                  value={report.leftovers_detected}
                  className="num-hero text-foreground"
                />
              </li>
            </ul>

            {report.leftovers_detected > 0 && (
              <div
                role="alert"
                className="flex min-w-0 flex-col gap-3 rounded-xl border border-warning/30 bg-warning/10 p-3.5 shadow-color-warning sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-start gap-2 text-xs">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground">
                      Leftovers detected — Clean now
                    </p>
                    <p className="font-normal text-muted-foreground">
                      <AnimatedCounter
                        value={report.leftovers_detected}
                        className="num-hero text-foreground"
                      />{" "}
                      residual {report.leftovers_detected === 1 ? "item remains" : "items remain"}{" "}
                      for {report.app_name}.
                    </p>
                  </div>
                </div>
                <Button
                  size="sm"
                  onClick={handleViewLeftovers}
                  className="shrink-0 whitespace-nowrap shadow-color-primary focus-visible:ring-2 focus-visible:ring-ring"
                >
                  View &amp; Clean Leftovers
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}

            {report.warnings.length > 0 && (
              <div className="space-y-1 rounded-xl border border-warning/25 bg-warning/10 p-3 text-xs font-normal text-foreground shadow-color-warning">
                {report.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>
            )}

            <div className="flex justify-end pt-1">
              <Button
                onClick={onClose}
                className="shrink-0 whitespace-nowrap shadow-color-primary focus-visible:ring-2 focus-visible:ring-ring"
              >
                Done
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
