import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  ArrowUp,
  BookMarked,
  CheckCircle2,
  ChevronRight,
  Database,
  Download,
  ExternalLink,
  Folder,
  FolderPlus,
  KeyRound,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { commands } from "@/lib/tauri";
import { cn, formatBytes } from "@/lib/utils";
import type {
  RegistryBackupEntry,
  RegistryCleanReport,
  RegistryIssue,
  RegistrySearchHit,
  RegistryValueEntry,
} from "@/types/system";

type RegistryTab = "issues" | "editor";
type IssueTypeFilter =
  | "all"
  | "broken_uninstall"
  | "broken_startup"
  | "dead_com"
  | "invalid_shell_ext"
  | "invalid_dll"
  | "unused_key";
type SeverityFilter = "all" | RegistryIssue["severity"];

const DEFAULT_HIVES = ["HKCU", "HKLM", "HKCR", "HKU", "HKCC"] as const;

const HIVE_ALIASES: Record<string, string> = {
  HKEY_CURRENT_USER: "HKCU",
  HKEY_LOCAL_MACHINE: "HKLM",
  HKEY_CLASSES_ROOT: "HKCR",
  HKEY_USERS: "HKU",
  HKEY_CURRENT_CONFIG: "HKCC",
};

const ISSUE_TYPE_FILTERS: readonly IssueTypeFilter[] = [
  "all",
  "broken_uninstall",
  "broken_startup",
  "dead_com",
  "invalid_shell_ext",
  "invalid_dll",
  "unused_key",
];

const ISSUE_TYPE_LABELS: Record<string, string> = {
  all: "All Types",
  broken_uninstall: "Broken Uninstall",
  broken_startup: "Broken Startup",
  dead_com: "Dead COM",
  invalid_shell_ext: "Invalid Shell Ext",
  invalid_dll: "Invalid DLL",
  unused_key: "Unused Key",
};

const SEVERITY_FILTERS: readonly SeverityFilter[] = ["all", "critical", "warning", "safe"];

const SEVERITY_STYLES: Record<RegistryIssue["severity"], string> = {
  safe: "text-success border-success/40 bg-success/10",
  warning: "text-warning border-warning/40 bg-warning/10",
  critical: "text-destructive border-destructive/40 bg-destructive/10",
};

const SEVERITY_ICON = {
  safe: ShieldCheck,
  warning: TriangleAlert,
  critical: ShieldAlert,
};

const EDITABLE_VALUE_TYPES = [
  "REG_SZ",
  "REG_EXPAND_SZ",
  "REG_DWORD",
  "REG_QWORD",
  "REG_MULTI_SZ",
] as const;

const VALUE_TYPE_BADGE_STYLES: Record<string, string> = {
  REG_SZ: "border-primary/30 bg-primary/10 text-primary",
  REG_EXPAND_SZ: "border-primary/30 bg-primary/10 text-primary",
  REG_MULTI_SZ: "border-primary/30 bg-primary/10 text-primary",
  REG_DWORD: "border-warning/40 bg-warning/10 text-warning",
  REG_QWORD: "border-warning/40 bg-warning/10 text-warning",
  REG_BINARY: "border-border bg-secondary text-secondary-foreground",
};

interface EditorBanner {
  tone: "success" | "error" | "info";
  title: string;
  detail?: string;
  backupFile?: string | null;
}

type DeleteTarget =
  | { kind: "key"; path: string }
  | { kind: "value"; path: string; name: string };

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim().length > 0) return err;
  return "Operation failed";
}

function stripValueSuffix(raw: string): string {
  return raw.replace(/\s*\[Value:\s*[^\]]*\]\s*$/i, "").trim();
}

function normalizeRegistryPath(raw: string): string {
  const cleaned = stripValueSuffix(raw).replace(/\\+$/, "");
  if (!cleaned) return "HKCU";
  const backslashIdx = cleaned.indexOf("\\");
  const root = backslashIdx === -1 ? cleaned : cleaned.slice(0, backslashIdx);
  const rest = backslashIdx === -1 ? "" : cleaned.slice(backslashIdx);
  const upperRoot = root.toUpperCase();
  const canonical =
    HIVE_ALIASES[upperRoot] ??
    (DEFAULT_HIVES.includes(upperRoot as (typeof DEFAULT_HIVES)[number]) ? upperRoot : root);
  return `${canonical}${rest}`;
}

function getParentRegistryPath(path: string): string | null {
  const normalized = normalizeRegistryPath(path);
  const lastIdx = normalized.lastIndexOf("\\");
  if (lastIdx <= 0) return null;
  return normalized.slice(0, lastIdx);
}

function getBreadcrumbSegments(path: string): Array<{ label: string; path: string }> {
  const normalized = normalizeRegistryPath(path);
  const parts = normalized.split("\\").filter(Boolean);
  return parts.map((part, idx) => ({
    label: part,
    path: parts.slice(0, idx + 1).join("\\"),
  }));
}

function getHiveFromPath(path: string): string {
  const normalized = normalizeRegistryPath(path);
  const idx = normalized.indexOf("\\");
  return idx === -1 ? normalized : normalized.slice(0, idx);
}

function initialEditableData(entry: RegistryValueEntry | null): string {
  if (!entry) return "";
  if (entry.value_type === "REG_DWORD" || entry.value_type === "REG_QWORD") {
    const parenMatch = entry.data.match(/^0x[0-9a-fA-F]+\s*\((\d+)\)$/);
    if (parenMatch) return parenMatch[1];
  }
  return entry.data;
}

function validateRegistryValueData(valueType: string, data: string): string | null {
  const trimmed = data.trim();
  if (valueType === "REG_DWORD") {
    if (!/^(?:\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) {
      return "REG_DWORD must be a decimal (0–4294967295) or hex (0x...) integer.";
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed < BigInt(0) || parsed > BigInt("0xffffffff")) {
        return "REG_DWORD must be between 0 and 4294967295 (0xFFFFFFFF).";
      }
    } catch {
      return "Invalid REG_DWORD integer value.";
    }
  } else if (valueType === "REG_QWORD") {
    if (!/^(?:\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) {
      return "REG_QWORD must be a decimal or hex (0x...) 64-bit unsigned integer.";
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed < BigInt(0) || parsed > BigInt("0xffffffffffffffff")) {
        return "REG_QWORD must be between 0 and 18446744073709551615.";
      }
    } catch {
      return "Invalid REG_QWORD integer value.";
    }
  }
  return null;
}

function ModalFrame({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="registry-modal-title"
    >
      <div className="glass-strong w-full max-w-lg rounded-xl border border-border/60 shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-border/60 px-5 py-4">
          <div className="min-w-0">
            <h2 id="registry-modal-title" className="text-sm font-semibold">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 break-all font-mono text-xs text-muted-foreground">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

function RegistryCleanerTab({
  onInspectInEditor,
}: {
  onInspectInEditor: (registryPath: string) => void;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [typeFilter, setTypeFilter] = useState<IssueTypeFilter>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [query, setQuery] = useState("");
  const [dryRun, setDryRun] = useState(false);
  const [confirmFixOpen, setConfirmFixOpen] = useState(false);
  const [fixReport, setFixReport] = useState<RegistryCleanReport | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["registry-issues"],
    queryFn: commands.getRegistryIssues,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanRegistryIssues,
    onSuccess: (scanned) => {
      setSelected(new Set());
      setFixReport(null);
      queryClient.setQueryData(["registry-issues"], scanned);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const fixMutation = useMutation({
    mutationFn: ({ ids, isDryRun }: { ids: number[]; isDryRun: boolean }) =>
      commands.fixRegistryIssues(ids, isDryRun),
    onSuccess: (report) => {
      setFixReport(report);
      setConfirmFixOpen(false);
      if (!report.dry_run) {
        setSelected(new Set());
        queryClient.invalidateQueries({ queryKey: ["registry-issues"] });
        queryClient.invalidateQueries({ queryKey: ["registry-backups"] });
        queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
      }
    },
  });

  const issues = useMemo(() => data ?? [], [data]);

  const counts = useMemo(() => {
    let critical = 0;
    let warning = 0;
    let safe = 0;
    for (const issue of issues) {
      if (issue.severity === "critical") critical += 1;
      else if (issue.severity === "warning") warning += 1;
      else safe += 1;
    }
    return { total: issues.length, critical, warning, safe };
  }, [issues]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return issues.filter((issue) => {
      if (typeFilter !== "all" && issue.issue_type !== typeFilter) return false;
      if (severityFilter !== "all" && issue.severity !== severityFilter) return false;
      if (q) {
        const hay = `${issue.registry_path} ${issue.explanation} ${issue.issue_type}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [issues, typeFilter, severityFilter, query]);

  const selectedIssues = useMemo(
    () => issues.filter((issue) => selected.has(issue.id)),
    [issues, selected]
  );

  const selectedRiskCount = useMemo(
    () => selectedIssues.filter((i) => i.severity !== "safe").length,
    [selectedIssues]
  );

  const safeInFiltered = useMemo(
    () => filtered.filter((issue) => issue.severity === "safe"),
    [filtered]
  );

  const toggleSelection = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectSafeOnly = () => {
    setSelected(new Set(safeInFiltered.map((issue) => issue.id)));
  };

  const selectAllShown = () => {
    setSelected(new Set(filtered.map((issue) => issue.id)));
  };

  const clearSelection = () => {
    setSelected(new Set());
  };

  const runConfirmedFix = () => {
    if (selected.size === 0) return;
    fixMutation.mutate({ ids: Array.from(selected), isDryRun: dryRun });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="grid flex-1 grid-cols-2 gap-2.5 sm:grid-cols-4">
          <Card className="glass">
            <CardContent className="px-4 py-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Total Issues
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums">{counts.total}</p>
            </CardContent>
          </Card>
          <Card className="glass">
            <CardContent className="px-4 py-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-destructive">
                Critical
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-destructive">
                {counts.critical}
              </p>
            </CardContent>
          </Card>
          <Card className="glass">
            <CardContent className="px-4 py-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-warning">
                Warning
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-warning">
                {counts.warning}
              </p>
            </CardContent>
          </Card>
          <Card className="glass">
            <CardContent className="px-4 py-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-success">
                Safe to Fix
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-success">{counts.safe}</p>
            </CardContent>
          </Card>
        </div>

        <Button
          onClick={() => scanMutation.mutate()}
          disabled={scanMutation.isPending}
          className="shrink-0 self-start sm:self-center"
        >
          <RefreshCw className={cn("h-4 w-4", scanMutation.isPending && "animate-spin")} />
          {scanMutation.isPending ? "Scanning Registry…" : "Scan Registry"}
        </Button>
      </div>

      <Card className="glass">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              Type:
            </span>
            {ISSUE_TYPE_FILTERS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTypeFilter(t)}
                aria-pressed={typeFilter === t}
                className={cn(
                  "rounded-full border px-2.5 py-1 text-xs transition-colors",
                  typeFilter === t
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : "border-input text-muted-foreground hover:bg-secondary hover:text-foreground"
                )}
              >
                {ISSUE_TYPE_LABELS[t] ?? t}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Severity:
              </span>
              {SEVERITY_FILTERS.map((sev) => (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setSeverityFilter(sev)}
                  aria-pressed={severityFilter === sev}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs capitalize transition-colors",
                    severityFilter === sev
                      ? "border-primary bg-primary/10 font-medium text-primary"
                      : "border-input text-muted-foreground hover:bg-secondary hover:text-foreground"
                  )}
                >
                  {sev}
                </button>
              ))}
            </div>

            <div className="relative w-full lg:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter path or explanation…"
                aria-label="Filter registry issues"
                className="w-full rounded-lg border border-input bg-background py-1.5 pl-8 pr-7 text-xs outline-none focus:ring-2 focus:ring-ring"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear filter text"
                  onClick={() => setQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={selectSafeOnly}
              disabled={safeInFiltered.length === 0}
            >
              Select Safe Only
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={selectAllShown}
              disabled={filtered.length === 0}
            >
              Select All Shown
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={clearSelection}
              disabled={selected.size === 0}
            >
              Clear
            </Button>

            <div className="ml-auto flex flex-wrap items-center gap-3">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                />
                <span>Dry-Run</span>
              </label>

              <Button
                type="button"
                variant={dryRun ? "secondary" : "destructive"}
                size="sm"
                onClick={() => {
                  fixMutation.reset();
                  setConfirmFixOpen(true);
                }}
                disabled={selected.size === 0 || fixMutation.isPending}
              >
                <Wrench className="h-3.5 w-3.5" />
                Fix Selected ({selected.size})
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {fixReport && (
        <Card
          className={cn(
            "border",
            fixReport.failed.length > 0
              ? "border-warning/50 bg-warning/10"
              : "border-success/40 bg-success/10"
          )}
          role="status"
        >
          <CardContent className="space-y-2 p-4 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2
                  className={cn(
                    "h-4 w-4 shrink-0",
                    fixReport.failed.length > 0 ? "text-warning" : "text-success"
                  )}
                />
                <span>
                  {fixReport.dry_run ? "Dry-Run Simulation Complete:" : "Registry Cleanup Complete:"}{" "}
                  <span className="tabular-nums font-semibold">{fixReport.fixed}</span> fixed,{" "}
                  <span className="tabular-nums font-semibold">{fixReport.failed.length}</span> failed
                </span>
              </div>
              <button
                type="button"
                aria-label="Dismiss clean report"
                onClick={() => setFixReport(null)}
                className="rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {fixReport.backup_files.length > 0 && (
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  Generated .reg backup files ({fixReport.backup_files.length}):
                </p>
                <ul className="space-y-0.5">
                  {fixReport.backup_files.map((file, idx) => (
                    <li key={`${file}-${idx}`} className="break-all font-mono text-[11px]">
                      {file}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {fixReport.failed.length > 0 && (
              <div className="space-y-1">
                <p className="font-medium text-destructive">Failed items:</p>
                <ul className="space-y-0.5">
                  {fixReport.failed.map((msg, idx) => (
                    <li key={`${msg}-${idx}`} className="break-all font-mono text-[11px]">
                      {msg}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {(scanMutation.isError || fixMutation.isError) && (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex items-center gap-2.5 py-3 text-xs text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              {scanMutation.isError
                ? getErrorMessage(scanMutation.error)
                : getErrorMessage(fixMutation.error)}
            </span>
          </CardContent>
        </Card>
      )}

      {isLoading && (
        <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">
          Loading cached registry issues…
        </div>
      )}

      {isError && (
        <Card className="border-destructive/40">
          <CardContent className="flex items-center justify-between gap-3 py-4 text-sm">
            <div className="flex items-center gap-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
              <span>{getErrorMessage(error)}</span>
            </div>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {!isLoading && !isError && issues.length === 0 && !scanMutation.isPending && (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No registry issues cached yet. Click{" "}
            <span className="font-medium text-foreground">Scan Registry</span> to audit broken
            uninstallers, startup entries, COM registrations, shell extensions, and orphaned keys.
          </CardContent>
        </Card>
      )}

      {!isLoading && issues.length > 0 && filtered.length === 0 && (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            No registry issues match the active filters.
          </CardContent>
        </Card>
      )}

      <div className="space-y-2">
        {filtered.map((issue) => {
          const Icon = SEVERITY_ICON[issue.severity];
          const isChecked = selected.has(issue.id);
          return (
            <Card key={issue.id} className="glass">
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1.5"
                    checked={isChecked}
                    onChange={() => toggleSelection(issue.id)}
                    aria-label={`Select issue ${issue.registry_path}`}
                  />
                  <div
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border",
                      SEVERITY_STYLES[issue.severity]
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-secondary-foreground">
                        {ISSUE_TYPE_LABELS[issue.issue_type] ?? issue.issue_type}
                      </span>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide",
                          SEVERITY_STYLES[issue.severity]
                        )}
                      >
                        {issue.severity}
                      </span>
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {issue.discovered_at}
                      </span>
                    </div>
                    <p className="break-all font-mono text-xs font-medium text-foreground">
                      {issue.registry_path}
                    </p>
                    <p className="text-xs text-muted-foreground">{issue.explanation}</p>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 self-end sm:self-center"
                  onClick={() => onInspectInEditor(stripValueSuffix(issue.registry_path))}
                >
                  <BookMarked className="h-3.5 w-3.5" />
                  Inspect in Editor
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {confirmFixOpen && (
        <ModalFrame
          title={dryRun ? "Confirm Dry-Run Registry Check" : "Confirm Registry Cleanup"}
          subtitle={`${selected.size} issue(s) selected`}
          onClose={() => {
            if (!fixMutation.isPending) {
              fixMutation.reset();
              setConfirmFixOpen(false);
            }
          }}
        >
          <div className="space-y-4">
            <div className="rounded-lg border border-primary/30 bg-primary/10 p-3 text-xs">
              <p className="font-medium text-foreground">Automatic .reg Backups Enabled</p>
              <p className="mt-1 text-muted-foreground">
                {dryRun
                  ? "Dry-Run mode is enabled: Sentinel will simulate the cleanup without modifying the registry. Live fixes automatically export .reg backups before applying changes."
                  : "Sentinel automatically creates .reg backup files for every affected key before modifying or removing broken registry entries."}
              </p>
            </div>

            {selectedRiskCount > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <span>
                  Your selection includes{" "}
                  <strong className="tabular-nums">{selectedRiskCount}</strong> warning/critical
                  item(s). Review `.reg` backups in the Safety Center if needed.
                </span>
              </div>
            )}

            {fixMutation.isError && (
              <p className="flex items-center gap-1.5 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{getErrorMessage(fixMutation.error)}</span>
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  fixMutation.reset();
                  setConfirmFixOpen(false);
                }}
                disabled={fixMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant={dryRun ? "default" : "destructive"}
                onClick={runConfirmedFix}
                disabled={fixMutation.isPending}
              >
                {fixMutation.isPending
                  ? "Processing…"
                  : dryRun
                    ? "Run Dry-Run"
                    : "Confirm & Fix"}
              </Button>
            </div>
          </div>
        </ModalFrame>
      )}
    </div>
  );
}

function ValueEditorModal({
  keyPath,
  initialValue,
  onClose,
  onSaved,
}: {
  keyPath: string;
  initialValue: RegistryValueEntry | null;
  onClose: () => void;
  onSaved: (backup: RegistryBackupEntry | null, name: string) => void;
}) {
  const isEditing = initialValue !== null;
  const [name, setName] = useState(initialValue ? initialValue.name : "");
  const [valueType, setValueType] = useState(
    initialValue ? initialValue.value_type : "REG_SZ"
  );
  const [data, setData] = useState(() => initialEditableData(initialValue));
  const [validationError, setValidationError] = useState<string | null>(null);

  const typeOptions = useMemo(() => {
    const base: string[] = [...EDITABLE_VALUE_TYPES];
    if (initialValue && !base.includes(initialValue.value_type)) {
      base.push(initialValue.value_type);
    }
    return base;
  }, [initialValue]);

  const mutation = useMutation({
    mutationFn: () => commands.setRegistryValue(keyPath, name.trim(), valueType, data),
    onSuccess: (backup) => {
      onSaved(backup, name.trim());
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = validateRegistryValueData(valueType, data);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    mutation.mutate();
  };

  return (
    <ModalFrame
      title={isEditing ? "Edit Registry Value" : "New Registry Value"}
      subtitle={keyPath}
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1">
          <label htmlFor="reg-val-name" className="text-xs font-medium">
            Value Name
          </label>
          <input
            id="reg-val-name"
            type="text"
            value={name}
            disabled={isEditing}
            onChange={(e) => setName(e.target.value)}
            placeholder="Leave empty for (Default)"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </div>

        <div className="space-y-1">
          <label htmlFor="reg-val-type" className="text-xs font-medium">
            Value Type
          </label>
          <select
            id="reg-val-type"
            value={valueType}
            onChange={(e) => {
              setValueType(e.target.value);
              setValidationError(null);
            }}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
          >
            {typeOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="reg-val-data" className="text-xs font-medium">
            Value Data
          </label>
          {valueType === "REG_MULTI_SZ" ? (
            <textarea
              id="reg-val-data"
              rows={4}
              value={data}
              onChange={(e) => setData(e.target.value)}
              placeholder="One string entry per line"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          ) : (
            <input
              id="reg-val-data"
              type="text"
              value={data}
              onChange={(e) => {
                setData(e.target.value);
                setValidationError(null);
              }}
              placeholder={
                valueType === "REG_DWORD" || valueType === "REG_QWORD"
                  ? "e.g. 1 or 0x00000001"
                  : "Enter value data"
              }
              className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          )}
          {valueType === "REG_MULTI_SZ" && (
            <p className="text-[11px] text-muted-foreground">
              Enter one string per line for REG_MULTI_SZ.
            </p>
          )}
        </div>

        {(validationError || mutation.isError) && (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{validationError ?? getErrorMessage(mutation.error)}</span>
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={mutation.isPending}>
            {mutation.isPending ? "Saving…" : "Save Value"}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}

function CreateSubkeyModal({
  parentPath,
  onClose,
  onCreated,
}: {
  parentPath: string;
  onClose: () => void;
  onCreated: (subkeyName: string) => void;
}) {
  const [subkeyName, setSubkeyName] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () => commands.createRegistryKey(parentPath, subkeyName.trim()),
    onSuccess: () => {
      onCreated(subkeyName.trim());
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = subkeyName.trim();
    if (!trimmed) {
      setValidationError("Subkey name cannot be empty.");
      return;
    }
    if (trimmed.includes("\\")) {
      setValidationError("Subkey name cannot contain backslashes (\\).");
      return;
    }
    setValidationError(null);
    mutation.mutate();
  };

  return (
    <ModalFrame
      title="New Subkey"
      subtitle={parentPath}
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1">
          <label htmlFor="reg-subkey-name" className="text-xs font-medium">
            Subkey Name
          </label>
          <input
            id="reg-subkey-name"
            type="text"
            value={subkeyName}
            onChange={(e) => {
              setSubkeyName(e.target.value);
              setValidationError(null);
            }}
            placeholder="e.g. SentinelSettings"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        {(validationError || mutation.isError) && (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{validationError ?? getErrorMessage(mutation.error)}</span>
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={mutation.isPending}>
            {mutation.isPending ? "Creating…" : "Create Subkey"}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}

function ConfirmDeleteModal({
  target,
  isPending,
  error,
  onClose,
  onConfirm,
}: {
  target: DeleteTarget;
  isPending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const isKey = target.kind === "key";
  const displayTarget = isKey ? target.path : target.name || "(Default)";

  return (
    <ModalFrame
      title={isKey ? "Confirm Delete Registry Key" : "Confirm Delete Registry Value"}
      subtitle={target.path}
      onClose={() => {
        if (!isPending) onClose();
      }}
    >
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">
          {isKey
            ? "Are you sure you want to permanently delete this registry key and all of its subkeys/values?"
            : "Are you sure you want to permanently delete this registry value?"}
        </p>

        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 font-mono text-xs text-foreground break-all">
          {displayTarget}
        </div>

        <p className="text-xs text-muted-foreground">
          Sentinel automatically exports a <span className="font-mono">.reg</span> backup prior to
          deletion so you can restore it if needed.
        </p>

        {error && (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" onClick={onConfirm} disabled={isPending}>
            {isPending ? "Deleting…" : isKey ? "Confirm Delete Key" : "Confirm Delete Value"}
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
}

function RegistryExplorerTab({
  currentPath,
  onNavigate,
}: {
  currentPath: string;
  onNavigate: (path: string) => void;
}) {
  const queryClient = useQueryClient();
  const [addressInput, setAddressInput] = useState(currentPath);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<RegistrySearchHit[] | null>(null);
  const [banner, setBanner] = useState<EditorBanner | null>(null);
  const [editingValue, setEditingValue] = useState<RegistryValueEntry | null>(null);
  const [creatingValue, setCreatingValue] = useState(false);
  const [creatingSubkey, setCreatingSubkey] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setAddressInput(currentPath);
  }, [currentPath]);

  const { data: hivesData } = useQuery({
    queryKey: ["registry-hives"],
    queryFn: async () => {
      try {
        const res = await commands.listRegistryHives();
        return Array.isArray(res) && res.length > 0 ? res : [...DEFAULT_HIVES];
      } catch {
        return [...DEFAULT_HIVES];
      }
    },
  });

  const hives = hivesData && hivesData.length > 0 ? hivesData : [...DEFAULT_HIVES];

  const {
    data: browse,
    isLoading,
    isFetching,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ["registry-browse", currentPath],
    queryFn: () => commands.browseRegistryKey(currentPath),
  });

  const searchMutation = useMutation({
    mutationFn: (q: string) => commands.searchRegistry(currentPath, q, 100),
    onSuccess: (hits) => {
      setSearchResults(hits);
    },
    onError: (err) => {
      setBanner({
        tone: "error",
        title: "Registry search failed",
        detail: getErrorMessage(err),
      });
    },
  });

  const exportBackupMutation = useMutation({
    mutationFn: () => commands.exportRegistryBackup(currentPath),
    onSuccess: (entry) => {
      queryClient.invalidateQueries({ queryKey: ["registry-backups"] });
      setBanner({
        tone: "success",
        title: "Exported .reg backup",
        detail: entry.registry_path,
        backupFile: entry.backup_file,
      });
    },
    onError: (err) => {
      setBanner({
        tone: "error",
        title: "Failed to export .reg backup",
        detail: getErrorMessage(err),
      });
    },
  });

  const openRegeditMutation = useMutation({
    mutationFn: () => commands.openRegeditAtPath(currentPath),
    onSuccess: () => {
      setBanner({
        tone: "info",
        title: "Launched Windows Registry Editor",
        detail: currentPath,
      });
    },
    onError: (err) => {
      setBanner({
        tone: "error",
        title: "Failed to open Regedit",
        detail: getErrorMessage(err),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (target: DeleteTarget) => {
      if (target.kind === "key") {
        return commands.deleteRegistryKey(target.path);
      }
      return commands.deleteRegistryValue(target.path, target.name);
    },
    onSuccess: (backup, target) => {
      setDeleteTarget(null);
      setDeleteError(null);
      queryClient.invalidateQueries({ queryKey: ["registry-backups"] });

      if (target.kind === "key") {
        const parent = getParentRegistryPath(target.path) ?? "HKCU";
        onNavigate(parent);
        queryClient.invalidateQueries({ queryKey: ["registry-browse", parent] });
      } else {
        queryClient.invalidateQueries({ queryKey: ["registry-browse", currentPath] });
      }

      setBanner({
        tone: "success",
        title:
          target.kind === "key"
            ? "Registry key deleted"
            : `Registry value "${target.name || "(Default)"}" deleted`,
        detail: target.path,
        backupFile: backup?.backup_file ?? null,
      });
    },
    onError: (err) => {
      setDeleteError(getErrorMessage(err));
    },
  });

  const parentPath = getParentRegistryPath(currentPath);
  const breadcrumbs = useMemo(() => getBreadcrumbSegments(currentPath), [currentPath]);
  const activeHive = browse?.hive || getHiveFromPath(currentPath);
  const isProtected = browse?.is_protected ?? false;

  const handleAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = addressInput.trim();
    if (!trimmed) return;
    onNavigate(normalizeRegistryPath(trimmed));
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    searchMutation.mutate(q);
  };

  return (
    <div className="space-y-4">
      <Card className="glass">
        <CardContent className="space-y-3 p-4">
          <nav aria-label="Registry path breadcrumbs" className="flex flex-wrap items-center gap-1 text-xs">
            {breadcrumbs.map((segment, index) => (
              <div key={segment.path} className="flex items-center gap-1">
                {index > 0 && <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
                <button
                  type="button"
                  onClick={() => onNavigate(segment.path)}
                  className={cn(
                    "rounded px-1.5 py-0.5 font-mono transition-colors",
                    index === breadcrumbs.length - 1
                      ? "bg-primary/10 font-semibold text-primary"
                      : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                  )}
                >
                  {segment.label}
                </button>
              </div>
            ))}
          </nav>

          <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
            <form onSubmit={handleAddressSubmit} className="flex flex-1 items-center gap-2">
              <input
                type="text"
                value={addressInput}
                onChange={(e) => setAddressInput(e.target.value)}
                aria-label="Registry path"
                placeholder="HKCU\Software\..."
                className="flex-1 rounded-lg border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
              />
              <Button type="submit" size="sm" variant="secondary">
                Go
              </Button>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!parentPath}
                onClick={() => parentPath && onNavigate(parentPath)}
              >
                <ArrowUp className="h-3.5 w-3.5" />
                Up Parent
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => refetch()}
                disabled={isFetching}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
                Refresh
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => exportBackupMutation.mutate()}
                disabled={exportBackupMutation.isPending}
              >
                <Download className="h-3.5 w-3.5" />
                {exportBackupMutation.isPending ? "Exporting…" : "Export .reg Backup"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => openRegeditMutation.mutate()}
                disabled={openRegeditMutation.isPending}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open in Regedit
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {banner && (
        <Card
          role="status"
          className={cn(
            "border",
            banner.tone === "error"
              ? "border-destructive/40 bg-destructive/10"
              : banner.tone === "success"
                ? "border-success/40 bg-success/10"
                : "border-primary/40 bg-primary/10"
          )}
        >
          <CardContent className="flex items-start justify-between gap-3 p-3 text-xs">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 font-medium">
                {banner.tone === "error" ? (
                  <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
                ) : (
                  <CheckCircle2
                    className={cn(
                      "h-4 w-4 shrink-0",
                      banner.tone === "success" ? "text-success" : "text-primary"
                    )}
                  />
                )}
                <span>{banner.title}</span>
              </div>
              {banner.detail && (
                <p className="break-all font-mono text-[11px] text-muted-foreground">
                  {banner.detail}
                </p>
              )}
              {banner.backupFile && (
                <p className="break-all font-mono text-[11px] text-foreground">
                  Backup .reg created: {banner.backupFile}
                </p>
              )}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => setBanner(null)}
              className="rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-4">
          <Card className="glass">
            <CardContent className="space-y-3 p-4">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                <Database className="h-3.5 w-3.5" />
                <span>Registry Hives</span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {hives.map((hive) => (
                  <button
                    key={hive}
                    type="button"
                    onClick={() => onNavigate(hive)}
                    aria-pressed={activeHive.toUpperCase() === hive.toUpperCase()}
                    className={cn(
                      "rounded-md border px-2 py-1.5 font-mono text-xs font-medium transition-colors",
                      activeHive.toUpperCase() === hive.toUpperCase()
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-input text-muted-foreground hover:bg-secondary hover:text-foreground"
                    )}
                  >
                    {hive}
                  </button>
                ))}
              </div>

              <div className="border-t border-border/60 pt-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Subkeys
                  </span>
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium tabular-nums text-secondary-foreground">
                    {browse?.subkeys.length ?? 0}
                  </span>
                </div>
                {isLoading ? (
                  <p className="py-4 text-xs text-muted-foreground">Loading subkeys…</p>
                ) : !browse || browse.subkeys.length === 0 ? (
                  <p className="py-4 text-xs text-muted-foreground">No subkeys under this key.</p>
                ) : (
                  <ul className="max-h-72 space-y-1 overflow-y-auto pr-1">
                    {browse.subkeys.map((subkey) => (
                      <li key={subkey}>
                        <button
                          type="button"
                          onClick={() => onNavigate(`${currentPath}\\${subkey}`)}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors hover:bg-secondary"
                        >
                          <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                          <span className="truncate">{subkey}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>

          <Card className="glass">
            <CardContent className="space-y-3 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Search Registry
                </span>
                {searchResults !== null && (
                  <button
                    type="button"
                    onClick={() => setSearchResults(null)}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    Clear results
                  </button>
                )}
              </div>
              <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search keys or values…"
                    aria-label="Search registry under current path"
                    className="w-full rounded-lg border border-input bg-background py-1.5 pl-8 pr-3 text-xs outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
                <Button type="submit" size="sm" disabled={searchMutation.isPending}>
                  {searchMutation.isPending ? "…" : "Find"}
                </Button>
              </form>

              {searchResults !== null && (
                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <p className="text-[11px] tabular-nums text-muted-foreground">
                    {searchResults.length} hit(s) under current key
                  </p>
                  {searchResults.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No matching keys or values found.</p>
                  ) : (
                    <ul className="max-h-64 space-y-1 overflow-y-auto pr-1">
                      {searchResults.map((hit, idx) => (
                        <li key={`${hit.registry_path}-${hit.value_name ?? "key"}-${idx}`}>
                          <button
                            type="button"
                            onClick={() => onNavigate(normalizeRegistryPath(hit.registry_path))}
                            className="w-full rounded-md border border-border/60 p-2 text-left transition-colors hover:bg-secondary"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium uppercase text-primary">
                                {hit.match_kind}
                              </span>
                              {hit.value_name && (
                                <span className="truncate font-mono text-[10px] text-muted-foreground">
                                  {hit.value_name}
                                </span>
                              )}
                            </div>
                            <p className="mt-1 break-all font-mono text-[11px] text-foreground">
                              {hit.registry_path}
                            </p>
                            {hit.value_data && (
                              <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                                = {hit.value_data}
                              </p>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4 lg:col-span-8">
          {isProtected && (
            <Card className="border-warning/50 bg-warning/10" role="alert">
              <CardContent className="flex items-start gap-3 p-4 text-xs">
                <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                <div>
                  <p className="font-semibold text-foreground">Protected System Key</p>
                  <p className="mt-0.5 text-muted-foreground">
                    This hive root or core Windows container is write-protected by Sentinel. Deleting
                    the key or mutating its values is disabled to preserve OS stability.
                  </p>
                </div>
              </CardContent>
            </Card>
          )}

          <Card className="glass">
            <CardContent className="space-y-4 p-4">
              <div className="flex flex-col justify-between gap-3 border-b border-border/60 pb-3 sm:flex-row sm:items-center">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 shrink-0 text-primary" />
                    <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      Registry Values
                    </span>
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium tabular-nums text-secondary-foreground">
                      {browse?.values.length ?? 0}
                    </span>
                  </div>
                  <p className="mt-1 break-all font-mono text-xs text-foreground">{currentPath}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isLoading || isError || isProtected}
                    onClick={() => setCreatingValue(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New Value
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isLoading || isError || isProtected}
                    onClick={() => setCreatingSubkey(true)}
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    New Subkey
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={isLoading || isError || isProtected}
                    onClick={() => {
                      setDeleteError(null);
                      setDeleteTarget({ kind: "key", path: currentPath });
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Key
                  </Button>
                </div>
              </div>

              {isLoading && (
                <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                  Reading registry key…
                </div>
              )}

              {isError && (
                <div className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-xs">
                  <div className="flex items-center gap-2 text-destructive">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{getErrorMessage(error)}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => refetch()}>
                      Retry
                    </Button>
                    {parentPath && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onNavigate(parentPath)}
                      >
                        Go to Parent
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {!isLoading && !isError && browse && browse.values.length === 0 && (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  No values stored directly in this key.
                </div>
              )}

              {!isLoading && !isError && browse && browse.values.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border/60 text-[11px] uppercase tracking-wider text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">Name</th>
                        <th className="py-2 pr-3 font-medium">Type</th>
                        <th className="py-2 pr-3 font-medium">Data</th>
                        <th className="py-2 pr-3 text-right font-medium">Size</th>
                        <th className="py-2 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {browse.values.map((entry) => {
                        const displayName = entry.name === "" ? "(Default)" : entry.name;
                        const badgeStyle =
                          VALUE_TYPE_BADGE_STYLES[entry.value_type] ??
                          "border-border bg-secondary text-secondary-foreground";
                        return (
                          <tr key={entry.name || "__default__"} className="hover:bg-secondary/30">
                            <td className="py-2.5 pr-3 align-top font-mono">
                              <span
                                className={cn(
                                  entry.name === "" && "italic text-muted-foreground"
                                )}
                              >
                                {displayName}
                              </span>
                            </td>
                            <td className="py-2.5 pr-3 align-top">
                              <span
                                className={cn(
                                  "inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium",
                                  badgeStyle
                                )}
                              >
                                {entry.value_type}
                              </span>
                            </td>
                            <td className="max-w-xs break-all py-2.5 pr-3 align-top font-mono text-muted-foreground">
                              {entry.data === "" ? (
                                <span className="italic opacity-60">(empty)</span>
                              ) : (
                                entry.data
                              )}
                            </td>
                            <td className="whitespace-nowrap py-2.5 pr-3 text-right align-top tabular-nums text-muted-foreground">
                              {formatBytes(entry.raw_size)}
                            </td>
                            <td className="whitespace-nowrap py-2.5 text-right align-top">
                              <div className="inline-flex items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={isProtected}
                                  aria-label={`Edit ${displayName}`}
                                  onClick={() => setEditingValue(entry)}
                                >
                                  <Pencil className="h-3 w-3" />
                                  Edit
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={isProtected}
                                  aria-label={`Delete ${displayName}`}
                                  onClick={() => {
                                    setDeleteError(null);
                                    setDeleteTarget({
                                      kind: "value",
                                      path: currentPath,
                                      name: entry.name,
                                    });
                                  }}
                                  className="hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Delete
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {(creatingValue || editingValue) && (
        <ValueEditorModal
          keyPath={currentPath}
          initialValue={editingValue}
          onClose={() => {
            setCreatingValue(false);
            setEditingValue(null);
          }}
          onSaved={(backup, savedName) => {
            setCreatingValue(false);
            setEditingValue(null);
            queryClient.invalidateQueries({ queryKey: ["registry-browse", currentPath] });
            queryClient.invalidateQueries({ queryKey: ["registry-backups"] });
            setBanner({
              tone: "success",
              title: `Saved registry value "${savedName || "(Default)"}"`,
              detail: currentPath,
              backupFile: backup?.backup_file ?? null,
            });
          }}
        />
      )}

      {creatingSubkey && (
        <CreateSubkeyModal
          parentPath={currentPath}
          onClose={() => setCreatingSubkey(false)}
          onCreated={(subkeyName) => {
            setCreatingSubkey(false);
            queryClient.invalidateQueries({ queryKey: ["registry-browse", currentPath] });
            setBanner({
              tone: "success",
              title: `Created subkey "${subkeyName}"`,
              detail: `${currentPath}\\${subkeyName}`,
            });
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDeleteModal
          target={deleteTarget}
          isPending={deleteMutation.isPending}
          error={deleteError}
          onClose={() => {
            if (!deleteMutation.isPending) {
              setDeleteTarget(null);
              setDeleteError(null);
            }
          }}
          onConfirm={() => deleteMutation.mutate(deleteTarget)}
        />
      )}
    </div>
  );
}

export function Registry() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const pathParam = searchParams.get("path");

  const [lastEditorPath, setLastEditorPath] = useState<string>(() =>
    pathParam && pathParam.trim().length > 0 ? normalizeRegistryPath(pathParam) : "HKCU"
  );

  const activeTab: RegistryTab =
    tabParam === "issues"
      ? "issues"
      : tabParam === "editor" || Boolean(pathParam && pathParam.trim().length > 0)
        ? "editor"
        : "issues";

  const currentEditorPath =
    pathParam && pathParam.trim().length > 0
      ? normalizeRegistryPath(pathParam)
      : lastEditorPath;

  const switchTab = (nextTab: RegistryTab) => {
    if (nextTab === "issues") {
      setLastEditorPath(currentEditorPath);
      setSearchParams({ tab: "issues" });
    } else {
      setSearchParams({ tab: "editor", path: currentEditorPath });
    }
  };

  const navigateEditorPath = (rawPath: string) => {
    const normalized = normalizeRegistryPath(rawPath);
    setLastEditorPath(normalized);
    setSearchParams({ tab: "editor", path: normalized });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Registry</h1>
          <p className="text-sm text-muted-foreground">
            Audit broken registry entries and inspect or edit hives with automatic{" "}
            <span className="font-mono">.reg</span> backups.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Registry workspace view"
          className="inline-flex rounded-xl border border-border bg-secondary/60 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "issues"}
            onClick={() => switchTab("issues")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "issues"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Play className="h-3.5 w-3.5" />
            Registry Cleaner
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "editor"}
            onClick={() => switchTab("editor")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === "editor"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <BookMarked className="h-3.5 w-3.5" />
            Registry Explorer &amp; Editor
          </button>
        </div>
      </div>

      {activeTab === "issues" ? (
        <RegistryCleanerTab onInspectInEditor={navigateEditorPath} />
      ) : (
        <RegistryExplorerTab currentPath={currentEditorPath} onNavigate={navigateEditorPath} />
      )}
    </div>
  );
}
