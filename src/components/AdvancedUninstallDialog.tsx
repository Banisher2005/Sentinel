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
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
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

  const run = () => {
    mutation.mutate({
      mode,
      create_restore_point: createRestorePoint,
      remove_leftovers: removeLeftovers || mode === "force",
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="glass-strong max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border/60 shadow-xl">
        <div className="flex items-center justify-between border-b border-border/60 px-5 py-4">
          <div className="min-w-0">
            <h2 id="advanced-uninstall-title" className="truncate text-sm font-semibold">
              Uninstall {app.name}
            </h2>
            <p className="text-xs text-muted-foreground">
              Choose execution mode, safety guardrails, and post-uninstall cleanup.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close uninstall dialog"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!report ? (
          <div className="space-y-4 px-5 py-4">
            <div className="space-y-2">
              {(["normal", "silent", "force"] as UninstallMode[]).map((m) => (
                <label
                  key={m}
                  className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors ${
                    mode === m ? "border-primary bg-primary/5" : "border-input hover:bg-secondary"
                  }`}
                >
                  <input
                    type="radio"
                    name="uninstall-mode"
                    aria-labelledby={`mode-title-${m}`}
                    aria-describedby={`mode-desc-${m}`}
                    className="mt-1"
                    checked={mode === m}
                    onChange={() => setMode(m)}
                  />
                  <div>
                    <p id={`mode-title-${m}`} className="font-medium capitalize">
                      {m}
                    </p>
                    <p id={`mode-desc-${m}`} className="text-xs text-muted-foreground">
                      {MODE_DESCRIPTIONS[m]}
                    </p>
                  </div>
                </label>
              ))}
            </div>

            <div className="space-y-2.5 rounded-lg border border-border/60 bg-background/50 p-3">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={createRestorePoint}
                  onChange={(e) => setCreateRestorePoint(e.target.checked)}
                />
                <span>Create a System Restore point first</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={removeLeftovers || mode === "force"}
                  disabled={mode === "force"}
                  onChange={(e) => setRemoveLeftovers(e.target.checked)}
                />
                <span>
                  Also remove leftover registry key &amp; install folder
                  {mode === "force" && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      (always on in Force mode)
                    </span>
                  )}
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={useRecycleBin}
                  onChange={(e) => setUseRecycleBin(e.target.checked)}
                />
                <span>Move removed files to Recycle Bin</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={scanLeftoversAfter}
                  onChange={(e) => setScanLeftoversAfter(e.target.checked)}
                />
                <span>Scan for system-wide leftovers after uninstall</span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                />
                <span>Dry-Run simulation (preview without deleting)</span>
              </label>
            </div>

            {dryRun ? (
              <div className="flex items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 p-3 text-xs text-foreground">
                <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <span>
                  Dry-Run simulation enabled — Sentinel will preview the uninstaller command,
                  backup steps, and target cleanup paths without modifying files or the registry.
                </span>
              </div>
            ) : (
              <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning-foreground dark:text-warning">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  This runs the vendor&apos;s uninstaller and, if selected, removes files and a
                  registry key (backing up the key first). Enable Recycle Bin or a restore point
                  to keep changes recoverable.
                </span>
              </div>
            )}

            {mutation.isError && (
              <p role="alert" className="text-xs text-destructive">
                {mutation.error instanceof Error
                  ? mutation.error.message
                  : "Uninstall failed to start"}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
                Cancel
              </Button>
              <Button
                variant={dryRun ? "default" : "destructive"}
                onClick={run}
                disabled={mutation.isPending}
              >
                {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {mutation.isPending
                  ? dryRun
                    ? "Simulating…"
                    : "Uninstalling…"
                  : dryRun
                    ? "Simulate Uninstall"
                    : "Uninstall"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 px-5 py-4">
            {report.dry_run && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 p-3 text-xs text-foreground"
              >
                <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <div>
                  <p className="font-medium text-primary">Dry-Run Simulation</p>
                  <p className="text-muted-foreground">
                    Preview only — no uninstaller was executed and no files or registry keys were
                    deleted.
                  </p>
                </div>
              </div>
            )}

            <div className="flex items-center gap-2 text-sm font-medium">
              {report.uninstaller_success ? (
                <CheckCircle2 className="h-5 w-5 text-success" />
              ) : (
                <AlertTriangle className="h-5 w-5 text-warning" />
              )}
              <span>
                {report.dry_run
                  ? "Dry-run preview completed"
                  : report.uninstaller_success
                    ? "Uninstall completed"
                    : "Uninstall finished with warnings"}
              </span>
            </div>

            <ul className="space-y-1.5 rounded-lg border border-border/60 bg-background/50 p-3 text-xs text-muted-foreground">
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
                <li className="break-all">
                  Command:{" "}
                  <span className="font-mono text-foreground">{report.uninstaller_command}</span>
                  {report.used_silent_heuristic && (
                    <span className="ml-1.5 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-foreground">
                      silent heuristic
                    </span>
                  )}
                </li>
              )}
              <li>
                Registry key removed:{" "}
                <span className="font-medium text-foreground">
                  {report.registry_key_removed ? "yes" : "no"}
                </span>
              </li>
              <li>
                Install folder removed:{" "}
                <span className="font-medium text-foreground">
                  {report.install_folder_removed ? "yes" : "no"}
                </span>
              </li>
              {report.registry_backup_file && (
                <li className="break-all">
                  Registry backup:{" "}
                  <span className="font-mono text-foreground">{report.registry_backup_file}</span>
                </li>
              )}
              <li>
                Leftovers detected:{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {report.leftovers_detected}
                </span>
              </li>
            </ul>

            {report.leftovers_detected > 0 && (
              <div
                role="alert"
                className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-2 text-xs">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <div>
                    <p className="font-medium text-foreground">
                      <span className="tabular-nums">{report.leftovers_detected}</span> leftover{" "}
                      {report.leftovers_detected === 1 ? "item" : "items"} detected
                    </p>
                    <p className="text-muted-foreground">
                      Residual files or registry entries remain for {report.app_name}.
                    </p>
                  </div>
                </div>
                <Button size="sm" onClick={handleViewLeftovers} className="shrink-0">
                  View &amp; Clean Leftovers
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}

            {report.warnings.length > 0 && (
              <div className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
                {report.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>
            )}

            <div className="flex justify-end pt-1">
              <Button onClick={onClose}>Done</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
