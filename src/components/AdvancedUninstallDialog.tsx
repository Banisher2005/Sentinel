import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import type { AdvancedUninstallOptions, AdvancedUninstallReport, InstalledApp, UninstallMode } from "@/types/system";

const MODE_DESCRIPTIONS: Record<UninstallMode, string> = {
  normal: "Runs the program's own uninstaller exactly as Add/Remove Programs would — you'll see its normal dialogs.",
  silent: "Runs without dialogs when possible. Falls back to a best-effort silent flag if the vendor didn't register one — not all installers honor this.",
  force: "Silent, and removes the app's registry entry and install folder afterward even if the uninstaller reports a non-zero exit code.",
};

export function AdvancedUninstallDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<UninstallMode>("normal");
  const [createRestorePoint, setCreateRestorePoint] = useState(true);
  const [removeLeftovers, setRemoveLeftovers] = useState(false);
  const [report, setReport] = useState<AdvancedUninstallReport | null>(null);

  const mutation = useMutation({
    mutationFn: (options: AdvancedUninstallOptions) => commands.advancedUninstallApp(app.id, options),
    onSuccess: (result) => {
      setReport(result);
      queryClient.invalidateQueries({ queryKey: ["installed-apps"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const run = () => {
    mutation.mutate({
      mode,
      create_restore_point: createRestorePoint,
      remove_leftovers: removeLeftovers || mode === "force",
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="glass-strong w-full max-w-lg rounded-xl border border-border/60 shadow-xl">
        <div className="flex items-center justify-between border-b border-border/60 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold">Uninstall {app.name}</h2>
            <p className="text-xs text-muted-foreground">Choose how Sentinel should remove this program.</p>
          </div>
          <button onClick={onClose} className="rounded-md p-1 hover:bg-secondary">
            <X className="h-4 w-4" />
          </button>
        </div>

        {!report ? (
          <div className="space-y-5 px-5 py-4">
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
                    className="mt-1"
                    checked={mode === m}
                    onChange={() => setMode(m)}
                  />
                  <div>
                    <p className="font-medium capitalize">{m}</p>
                    <p className="text-xs text-muted-foreground">{MODE_DESCRIPTIONS[m]}</p>
                  </div>
                </label>
              ))}
            </div>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={createRestorePoint}
                onChange={(e) => setCreateRestorePoint(e.target.checked)}
              />
              Create a System Restore point first
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={removeLeftovers || mode === "force"}
                disabled={mode === "force"}
                onChange={(e) => setRemoveLeftovers(e.target.checked)}
              />
              Also remove this app's leftover registry key and install folder
              {mode === "force" && <span className="text-xs text-muted-foreground">(always on in Force mode)</span>}
            </label>

            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning-foreground">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This runs the vendor's uninstaller and, if selected, permanently deletes files and a registry key.
                Sentinel logs every action, but deleted files are not recoverable unless you created a restore point.
              </span>
            </div>

            {mutation.isError && (
              <p className="text-xs text-destructive">
                {mutation.error instanceof Error ? mutation.error.message : "Uninstall failed to start"}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={run} disabled={mutation.isPending}>
                {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {mutation.isPending ? "Uninstalling…" : "Uninstall"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 px-5 py-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              {report.uninstaller_success ? (
                <CheckCircle2 className="h-5 w-5 text-success" />
              ) : (
                <AlertTriangle className="h-5 w-5 text-warning" />
              )}
              {report.uninstaller_success ? "Uninstall completed" : "Uninstall finished with warnings"}
            </div>

            <ul className="space-y-1.5 text-xs text-muted-foreground">
              {report.restore_point_requested && (
                <li>
                  Restore point: {report.restore_point_created ? "created" : "not confirmed (see warnings)"}
                </li>
              )}
              {report.uninstaller_command && (
                <li className="break-all">Command run: {report.uninstaller_command}</li>
              )}
              <li>Registry key removed: {report.registry_key_removed ? "yes" : "no"}</li>
              <li>Install folder removed: {report.install_folder_removed ? "yes" : "no"}</li>
            </ul>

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
