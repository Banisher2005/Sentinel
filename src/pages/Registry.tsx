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
import { CodeMark, FadeGroup, ScrollGlassHeader } from "@/components/ui/code-mark";
import {
  AnimatedCounter,
  ScrollReveal,
  SpotlightBentoCard,
} from "@/components/ui/motion-primitives";
import { NerdModeToggle } from "@/components/ui/nerd-toggle";
import { useNerdMode } from "@/lib/nerd-mode";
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

const ISSUE_TYPE_FRIENDLY_LABELS: Record<string, string> = {
  all: "All Types",
  broken_uninstall: "Broken App Remover",
  broken_startup: "Missing Sign-In App",
  dead_com: "Missing App Plugin",
  invalid_shell_ext: "Broken Right-Click Menu",
  invalid_dll: "Missing Shared File",
  unused_key: "Empty App Folder",
};

const ISSUE_TYPE_FRIENDLY_DESCRIPTIONS: Record<string, string> = {
  broken_uninstall: "This app entry no longer points to a working uninstaller.",
  broken_startup: "Windows still tries to start a program whose file is missing.",
  dead_com: "A background add-on links to a program file that is gone.",
  invalid_shell_ext: "An old right-click menu add-on points to a deleted program.",
  invalid_dll: "Windows references a shared component file that no longer exists.",
  unused_key: "An empty settings folder left behind after removing a program.",
};

const SEVERITY_FILTERS: readonly SeverityFilter[] = ["all", "critical", "warning", "safe"];

const SEVERITY_FRIENDLY_LABELS: Record<SeverityFilter, string> = {
  all: "All",
  safe: "Safe to clean",
  warning: "Check first",
  critical: "Important",
};

const HIVE_FRIENDLY_LABELS: Record<string, string> = {
  HKCU: "Your Settings (HKCU)",
  HKLM: "PC Settings (HKLM)",
  HKCR: "File Links (HKCR)",
  HKU: "All Users (HKU)",
  HKCC: "Hardware (HKCC)",
};

const VALUE_TYPE_FRIENDLY_LABELS: Record<string, string> = {
  REG_SZ: "Text",
  REG_EXPAND_SZ: "Folder Path",
  REG_DWORD: "Number (32-bit)",
  REG_QWORD: "Large Number",
  REG_MULTI_SZ: "Text List",
  REG_BINARY: "Raw Data",
};

const SEARCH_MATCH_FRIENDLY_LABELS: Record<string, string> = {
  key_name: "Folder name",
  value_name: "Setting name",
  value_data: "Setting value",
};

function getIssueTypeLabel(issueType: string, nerdMode: boolean): string {
  if (nerdMode) return ISSUE_TYPE_LABELS[issueType] ?? issueType;
  return ISSUE_TYPE_FRIENDLY_LABELS[issueType] ?? ISSUE_TYPE_LABELS[issueType] ?? issueType;
}

function getSeverityLabel(severity: SeverityFilter, nerdMode: boolean): string {
  if (nerdMode) return severity;
  return SEVERITY_FRIENDLY_LABELS[severity] ?? severity;
}

function getHiveLabel(hive: string, nerdMode: boolean): string {
  if (nerdMode) return hive;
  return HIVE_FRIENDLY_LABELS[hive.toUpperCase()] ?? hive;
}

function getValueTypeLabel(valueType: string, nerdMode: boolean): string {
  if (nerdMode) return valueType;
  return VALUE_TYPE_FRIENDLY_LABELS[valueType] ?? valueType;
}

const SEVERITY_STYLES: Record<RegistryIssue["severity"], string> = {
  safe: "text-success border-success/40 bg-success/10 shadow-color-success",
  warning: "text-warning border-warning/40 bg-warning/10 shadow-color-warning",
  critical: "text-destructive border-destructive/40 bg-destructive/10 shadow-color-destructive",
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

interface EditorBanner {
  tone: "success" | "error" | "info";
  title: string;
  detail?: string;
  backupFile?: string | null;
}

type DeleteTarget =
  | { kind: "key"; path: string }
  | { kind: "value"; path: string; name: string };

interface CleanTargetSummary {
  id: number;
  registry_path: string;
}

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

function validateRegistryValueData(
  valueType: string,
  data: string,
  nerdMode = true
): string | null {
  const trimmed = data.trim();
  const typeLabel = getValueTypeLabel(valueType, nerdMode);
  if (valueType === "REG_DWORD") {
    if (!/^(?:\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) {
      return nerdMode
        ? "REG_DWORD must be a decimal (0–4294967295) or hex (0x...) integer."
        : `${typeLabel} must be a whole number (0–4294967295) or hex (0x...) value.`;
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed < BigInt(0) || parsed > BigInt("0xffffffff")) {
        return nerdMode
          ? "REG_DWORD must be between 0 and 4294967295 (0xFFFFFFFF)."
          : `${typeLabel} must be between 0 and 4294967295 (0xFFFFFFFF).`;
      }
    } catch {
      return `Invalid ${typeLabel} integer value.`;
    }
  } else if (valueType === "REG_QWORD") {
    if (!/^(?:\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) {
      return nerdMode
        ? "REG_QWORD must be a decimal or hex (0x...) 64-bit unsigned integer."
        : `${typeLabel} must be a whole number or hex (0x...) value.`;
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed < BigInt(0) || parsed > BigInt("0xffffffffffffffff")) {
        return `${typeLabel} must be between 0 and 18446744073709551615.`;
      }
    } catch {
      return `Invalid ${typeLabel} integer value.`;
    }
  }
  return null;
}

function ModalFrame({
  title,
  subtitle,
  subtitleIsCode = false,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  subtitleIsCode?: boolean;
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="registry-modal-title"
    >
      <div className="glass-strong max-h-[90svh] w-full max-w-lg overflow-y-auto overflow-x-hidden rounded-xl p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 id="registry-modal-title" className="text-sm font-semibold text-foreground">
              {title}
            </h2>
            {subtitle &&
              (subtitleIsCode ? (
                <CodeMark className="inline-block max-w-full">{subtitle}</CodeMark>
              ) : (
                <p className="break-all text-xs font-normal text-muted-foreground">{subtitle}</p>
              ))}
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="shrink-0 whitespace-nowrap rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-4 min-w-0">{children}</div>
      </div>
    </div>
  );
}

function RegistryCleanerTab({
  onInspectInEditor,
}: {
  onInspectInEditor: (registryPath: string) => void;
}) {
  const { nerdMode } = useNerdMode();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [typeFilter, setTypeFilter] = useState<IssueTypeFilter>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [query, setQuery] = useState("");
  const [dryRun, setDryRun] = useState(false);
  const [confirmFixOpen, setConfirmFixOpen] = useState(false);
  const [fixReport, setFixReport] = useState<RegistryCleanReport | null>(null);
  const [cleanTargets, setCleanTargets] = useState<CleanTargetSummary[]>([]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["registry-issues"],
    queryFn: commands.getRegistryIssues,
  });

  const scanMutation = useMutation({
    mutationFn: commands.scanRegistryIssues,
    onSuccess: (scanned) => {
      setSelected(new Set());
      setFixReport(null);
      setCleanTargets([]);
      queryClient.setQueryData(["registry-issues"], scanned);
      queryClient.invalidateQueries({ queryKey: ["dashboard-summary"] });
    },
  });

  const fixMutation = useMutation({
    mutationFn: ({
      ids,
      isDryRun,
    }: {
      ids: number[];
      isDryRun: boolean;
      targets: CleanTargetSummary[];
    }) => commands.fixRegistryIssues(ids, isDryRun),
    onSuccess: (report, variables) => {
      setFixReport(report);
      setCleanTargets(variables.targets);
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
        const hay = `${issue.registry_path} ${issue.explanation} ${issue.issue_type} ${getIssueTypeLabel(issue.issue_type, false)}`.toLowerCase();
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

  const fixedTargetIds = useMemo(() => {
    if (!fixReport) return new Set<number>();
    const failedText = fixReport.failed.join("\n").toLowerCase();
    const ids = new Set<number>();
    for (const target of cleanTargets) {
      const stripped = stripValueSuffix(target.registry_path).toLowerCase();
      if (!failedText.includes(stripped)) {
        ids.add(target.id);
      }
    }
    return ids;
  }, [fixReport, cleanTargets]);

  const fixedTargetsForReport = useMemo(
    () => cleanTargets.filter((target) => fixedTargetIds.has(target.id)),
    [cleanTargets, fixedTargetIds]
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
    const targets = selectedIssues.map((issue) => ({
      id: issue.id,
      registry_path: issue.registry_path,
    }));
    fixMutation.mutate({ ids: Array.from(selected), isDryRun: dryRun, targets });
  };

  const hasActiveFilters =
    typeFilter !== "all" || severityFilter !== "all" || query.trim() !== "";

  const resetFilters = () => {
    setTypeFilter("all");
    setSeverityFilter("all");
    setQuery("");
  };

  const kpiCards = nerdMode
    ? [
        { label: "Total Issues", value: counts.total, icon: Database, accent: true },
        { label: "Critical", value: counts.critical, icon: ShieldAlert, accent: false },
        { label: "Warning", value: counts.warning, icon: TriangleAlert, accent: false },
        { label: "Safe to Fix", value: counts.safe, icon: ShieldCheck, accent: false },
      ]
    : [
        { label: "Found Issues", value: counts.total, icon: Database, accent: true },
        { label: "Important", value: counts.critical, icon: ShieldAlert, accent: false },
        { label: "Check First", value: counts.warning, icon: TriangleAlert, accent: false },
        { label: "Safe to Clean", value: counts.safe, icon: ShieldCheck, accent: false },
      ];

  return (
    <div className="space-y-4">
      <ScrollReveal delay={0} className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-3 sm:grid-cols-4">
          {kpiCards.map((kpi, idx) => {
            const KpiIcon = kpi.icon;
            return (
              <SpotlightBentoCard
                key={kpi.label}
                delay={idx * 0.05}
                className="min-w-0 p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {kpi.label}
                  </p>
                  <span
                    className={cn(
                      "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
                      kpi.accent
                        ? "border-primary/30 bg-primary/12 text-primary"
                        : "border-border/50 bg-muted/60 text-muted-foreground"
                    )}
                  >
                    <KpiIcon className="h-3.5 w-3.5" />
                  </span>
                </div>
                <p className="mt-1.5 text-2xl text-foreground num-hero">
                  <AnimatedCounter value={kpi.value} />
                </p>
              </SpotlightBentoCard>
            );
          })}
        </div>

        <Button
          onClick={() => scanMutation.mutate()}
          disabled={scanMutation.isPending}
          className="shrink-0 self-start whitespace-nowrap sm:self-center"
        >
          <RefreshCw className={cn("h-4 w-4", scanMutation.isPending && "animate-spin")} />
          {nerdMode
            ? scanMutation.isPending
              ? "Scanning Registry…"
              : "Scan Registry"
            : scanMutation.isPending
              ? "Scanning…"
              : "Scan Settings"}
        </Button>
      </ScrollReveal>

      <ScrollReveal delay={0.05}>
        <div className="frost-panel space-y-3 rounded-xl p-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Type:
            </span>
            {ISSUE_TYPE_FILTERS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTypeFilter(t)}
                aria-pressed={typeFilter === t}
                className={cn(
                  "shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  typeFilter === t
                    ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                    : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                )}
              >
                {getIssueTypeLabel(t, nerdMode)}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "Severity:" : "Safety:"}
              </span>
              {SEVERITY_FILTERS.map((sev) => (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setSeverityFilter(sev)}
                  aria-pressed={severityFilter === sev}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    nerdMode && "capitalize",
                    severityFilter === sev
                      ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                      : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                  )}
                >
                  {getSeverityLabel(sev, nerdMode)}
                </button>
              ))}
            </div>

            <div className="flex w-full min-w-0 items-center gap-2 lg:w-auto">
              <div className="relative min-w-0 flex-1 lg:w-64">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={nerdMode ? "Filter path or explanation…" : "Search issues or app names…"}
                  aria-label={nerdMode ? "Filter registry issues" : "Filter broken settings issues"}
                  className="w-full rounded-lg border border-input bg-background/80 py-1.5 pl-8 pr-8 text-xs font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear filter text"
                    onClick={() => setQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={resetFilters}
                  className="shrink-0 whitespace-nowrap"
                >
                  Reset Filters
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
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
              <label className="flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap text-xs font-medium text-muted-foreground">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                  className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>{nerdMode ? "Dry-Run" : "Preview Only"}</span>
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
                className={cn(
                  "whitespace-nowrap shrink-0",
                  !dryRun && selected.size > 0 && "shadow-color-destructive"
                )}
              >
                <Wrench className="h-3.5 w-3.5" />
                <span className="num-hero">
                  {nerdMode ? `Fix Selected (${selected.size})` : `Clean Selected (${selected.size})`}
                </span>
              </Button>
            </div>
          </div>
        </div>
      </ScrollReveal>

      {fixReport && (
        <div
          className={cn(
            "frost-panel space-y-2.5 rounded-xl border p-4 text-xs",
            fixReport.failed.length > 0
              ? "border-warning/40 bg-warning/10 shadow-color-warning"
              : "border-success/40 bg-success/10 shadow-color-success"
          )}
          role="status"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 font-medium">
              <CheckCircle2
                className={cn(
                  "h-4 w-4 shrink-0",
                  fixReport.failed.length > 0 ? "text-warning" : "text-success"
                )}
              />
              <span className="min-w-0">
                {fixReport.dry_run
                  ? nerdMode
                    ? "Dry-Run Simulation Complete:"
                    : "Preview Complete:"
                  : nerdMode
                    ? "Registry Cleanup Complete:"
                    : "Settings Cleanup Complete:"}{" "}
                <span className="num-hero text-foreground">{fixReport.fixed}</span>{" "}
                {nerdMode ? "fixed" : "cleaned"},{" "}
                <span className="num-hero text-foreground">{fixReport.failed.length}</span> failed
              </span>
            </div>
            <button
              type="button"
              aria-label="Dismiss clean report"
              onClick={() => {
                setFixReport(null);
                setCleanTargets([]);
              }}
              className="shrink-0 whitespace-nowrap rounded p-1 text-muted-foreground hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {!fixReport.dry_run && fixedTargetsForReport.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium text-foreground">
                Cleaned entries ({fixedTargetsForReport.length}):
              </p>
              <ul className="space-y-1">
                {fixedTargetsForReport.map((target) => (
                  <li key={target.id} className="min-w-0">
                    <CodeMark className="strike-highlight">{target.registry_path}</CodeMark>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {fixReport.backup_files.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium text-foreground">
                Generated <CodeMark>.reg</CodeMark> backup files ({fixReport.backup_files.length}):
              </p>
              <ul className="space-y-1">
                {fixReport.backup_files.map((file, idx) => (
                  <li key={`${file}-${idx}`} className="min-w-0">
                    <CodeMark>{file}</CodeMark>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {fixReport.failed.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium text-destructive">Failed items:</p>
              <ul className="space-y-1">
                {fixReport.failed.map((msg, idx) => (
                  <li key={`${msg}-${idx}`} className="min-w-0">
                    <CodeMark>{msg}</CodeMark>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {(scanMutation.isError || fixMutation.isError) && (
        <div className="frost-panel flex items-center gap-2.5 rounded-xl border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive shadow-color-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>
            {scanMutation.isError
              ? getErrorMessage(scanMutation.error)
              : getErrorMessage(fixMutation.error)}
          </span>
        </div>
      )}

      {isLoading && (
        <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">
          Loading cached registry issues…
        </div>
      )}

      {isError && (
        <div className="frost-panel flex items-center justify-between gap-3 rounded-xl border-destructive/40 p-4 text-sm shadow-color-destructive">
          <div className="flex min-w-0 items-center gap-2.5">
            <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
            <span className="min-w-0 break-all">{getErrorMessage(error)}</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      )}

      {!isLoading && !isError && issues.length === 0 && !scanMutation.isPending && (
        <div className="frost-panel rounded-xl py-10 text-center text-sm text-muted-foreground">
          {nerdMode ? (
            <>
              No registry issues cached yet. Click{" "}
              <span className="font-medium text-foreground">Scan Registry</span> to audit broken
              uninstallers, startup entries, COM registrations, shell extensions, and orphaned keys.
            </>
          ) : (
            <>
              No broken settings cached yet. Click{" "}
              <span className="font-medium text-foreground">Scan Settings</span> to check for
              broken app removers, missing sign-in apps, broken add-ons, and leftover folders.
            </>
          )}
        </div>
      )}

      {!isLoading && issues.length > 0 && filtered.length === 0 && (
        <div className="frost-panel rounded-xl py-8 text-center text-sm text-muted-foreground">
          {nerdMode
            ? "No registry issues match the active filters."
            : "No settings issues match your current filters."}
        </div>
      )}

      <div className="space-y-2.5">
        {filtered.map((issue) => {
          const Icon = SEVERITY_ICON[issue.severity];
          const isChecked = selected.has(issue.id);
          const isFixedInReport = fixedTargetIds.has(issue.id);
          const friendlyDescription = ISSUE_TYPE_FRIENDLY_DESCRIPTIONS[issue.issue_type];
          return (
            <div
              key={issue.id}
              className="frost-panel flex flex-col gap-3 rounded-xl p-4 sm:flex-row sm:items-start"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1.5 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  checked={isChecked}
                  onChange={() => toggleSelection(issue.id)}
                  aria-label={`Select issue ${issue.registry_path}`}
                />
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs font-medium uppercase tracking-wide text-foreground/85">
                      {getIssueTypeLabel(issue.issue_type, nerdMode)}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium tracking-wide",
                        nerdMode && "uppercase",
                        SEVERITY_STYLES[issue.severity]
                      )}
                    >
                      {getSeverityLabel(issue.severity, nerdMode)}
                    </span>
                    <span className="text-xs font-normal text-muted-foreground num-hero">
                      {issue.discovered_at}
                    </span>
                  </div>
                  {!nerdMode ? (
                    <>
                      {friendlyDescription && (
                        <p className="text-xs font-medium text-foreground">{friendlyDescription}</p>
                      )}
                      <p className="text-xs font-normal text-muted-foreground">
                        {issue.explanation}
                      </p>
                      <div className="min-w-0">
                        <CodeMark className={cn("font-medium", isFixedInReport && "strike-highlight")}>
                          {issue.registry_path}
                        </CodeMark>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="min-w-0">
                        <CodeMark className={cn("font-medium", isFixedInReport && "strike-highlight")}>
                          {issue.registry_path}
                        </CodeMark>
                      </div>
                      <p className="text-xs font-normal text-muted-foreground">{issue.explanation}</p>
                    </>
                  )}
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 self-end whitespace-nowrap sm:self-center"
                onClick={() => onInspectInEditor(stripValueSuffix(issue.registry_path))}
              >
                <BookMarked className="h-3.5 w-3.5" />
                {nerdMode ? "Inspect in Editor" : "Inspect in Browser"}
              </Button>
            </div>
          );
        })}
      </div>

      {confirmFixOpen && (
        <ModalFrame
          title={
            nerdMode
              ? dryRun
                ? "Confirm Dry-Run Registry Check"
                : "Confirm Registry Cleanup"
              : dryRun
                ? "Preview Settings Cleanup"
                : "Confirm Settings Cleanup"
          }
          subtitle={`${selected.size} issue(s) selected`}
          onClose={() => {
            if (!fixMutation.isPending) {
              fixMutation.reset();
              setConfirmFixOpen(false);
            }
          }}
        >
          <div className="space-y-4">
            <div className="rounded-lg border border-primary/30 bg-primary/10 p-3 text-xs shadow-color-primary">
              <p className="font-semibold text-foreground">
                {nerdMode ? "Automatic .reg Backups Enabled" : "Automatic Backups Enabled"}
              </p>
              <p className="mt-1 font-normal text-muted-foreground">
                {nerdMode
                  ? dryRun
                    ? "Dry-Run mode is enabled: Sentinel will simulate the cleanup without modifying the registry. Live fixes automatically export .reg backups before applying changes."
                    : "Sentinel automatically creates .reg backup files for every affected key before modifying or removing broken registry entries."
                  : dryRun
                    ? "Preview mode is enabled: Sentinel will show what can be cleaned without changing your PC. Real cleanups always save an automatic backup first."
                    : "Sentinel automatically saves a restore backup file for every affected setting before cleaning broken entries."}
              </p>
            </div>

            {selectedRiskCount > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs shadow-color-warning">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <span>
                  {nerdMode ? (
                    <>
                      Fix critical keys with care: your selection includes{" "}
                      <strong className="num-hero">{selectedRiskCount}</strong> warning/critical
                      item(s). Review <CodeMark>.reg</CodeMark> backups in the Safety Center if
                      needed.
                    </>
                  ) : (
                    <>
                      Review important items with care: your selection includes{" "}
                      <strong className="num-hero">{selectedRiskCount}</strong> Check first or
                      Important item(s). You can restore any backup from the Safety Center.
                    </>
                  )}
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
  const { nerdMode } = useNerdMode();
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
    const err = validateRegistryValueData(valueType, data, nerdMode);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    mutation.mutate();
  };

  return (
    <ModalFrame
      title={
        nerdMode
          ? isEditing
            ? "Edit Registry Value"
            : "New Registry Value"
          : isEditing
            ? "Edit Setting Value"
            : "New Setting Value"
      }
      subtitle={keyPath}
      subtitleIsCode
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
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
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
            className={cn(
              "w-full rounded-lg border border-input bg-background px-3 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
              nerdMode && "font-mono"
            )}
          >
            {typeOptions.map((t) => (
              <option key={t} value={t}>
                {getValueTypeLabel(t, nerdMode)}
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
              className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
              className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          )}
          {valueType === "REG_MULTI_SZ" && (
            <p className="text-xs font-normal text-muted-foreground">
              Enter one string per line for{" "}
              <CodeMark>{getValueTypeLabel("REG_MULTI_SZ", nerdMode)}</CodeMark>.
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
      subtitleIsCode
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
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
      subtitleIsCode
      onClose={() => {
        if (!isPending) onClose();
      }}
    >
      <div className="space-y-4">
        <p className="text-xs font-normal text-muted-foreground">
          {isKey
            ? "Are you sure you want to permanently delete this registry key and all of its subkeys/values?"
            : "Are you sure you want to permanently delete this registry value?"}
        </p>

        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 shadow-color-destructive">
          <CodeMark className="bg-transparent border-0 p-0 text-foreground">{displayTarget}</CodeMark>
        </div>

        <p className="text-xs font-normal text-muted-foreground">
          Sentinel automatically exports a <CodeMark>.reg</CodeMark> backup prior to deletion so
          you can restore it if needed.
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
  const { nerdMode } = useNerdMode();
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
      <ScrollReveal delay={0}>
        <div className="frost-panel space-y-3 rounded-xl p-4">
        <nav aria-label="Registry path breadcrumbs" className="flex flex-wrap items-center gap-1 text-xs">
          {breadcrumbs.map((segment, index) => (
            <div key={segment.path} className="flex items-center gap-1">
              {index > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
              <button
                type="button"
                onClick={() => onNavigate(segment.path)}
                className={cn(
                  "shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  (nerdMode || index > 0) && "font-mono",
                  index === breadcrumbs.length - 1
                    ? "bg-primary/15 font-semibold text-primary shadow-color-primary"
                    : "text-muted-foreground hover:bg-primary/10 hover:text-primary"
                )}
              >
                {index === 0 ? getHiveLabel(segment.label, nerdMode) : segment.label}
              </button>
            </div>
          ))}
        </nav>

        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <form onSubmit={handleAddressSubmit} className="flex min-w-0 flex-1 items-center gap-2">
            <input
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              aria-label="Registry path"
              placeholder="HKCU\Software\..."
              className="min-w-0 flex-1 rounded-lg border border-input bg-background/80 px-3 py-1.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
              {nerdMode ? "Up Parent" : "Up One Level"}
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
              {exportBackupMutation.isPending
                ? "Exporting…"
                : nerdMode
                  ? "Export .reg Backup"
                  : "Save Backup"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => openRegeditMutation.mutate()}
              disabled={openRegeditMutation.isPending}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {nerdMode ? "Open in Regedit" : "Open Windows Editor"}
            </Button>
          </div>
        </div>
      </div>
      </ScrollReveal>

      {banner && (
        <div
          role="status"
          className={cn(
            "frost-panel flex items-start justify-between gap-3 rounded-xl border p-3.5 text-xs",
            banner.tone === "error"
              ? "border-destructive/40 bg-destructive/10 shadow-color-destructive"
              : banner.tone === "success"
                ? "border-success/40 bg-success/10 shadow-color-success"
                : "border-primary/40 bg-primary/10 shadow-color-primary"
          )}
        >
          <div className="min-w-0 space-y-1.5">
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
              <div className="min-w-0">
                <CodeMark>{banner.detail}</CodeMark>
              </div>
            )}
            {banner.backupFile && (
              <p className="min-w-0 text-xs text-foreground">
                Backup <CodeMark>.reg</CodeMark> created: <CodeMark>{banner.backupFile}</CodeMark>
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setBanner(null)}
            className="shrink-0 whitespace-nowrap rounded p-1 text-muted-foreground hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
        <ScrollReveal delay={0.04} className="min-w-0 space-y-4 lg:col-span-4">
          <div className="frost-panel space-y-4 rounded-xl p-4">
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                <Database className="h-3.5 w-3.5" />
              </span>
              <span>{nerdMode ? "Registry Hives" : "Settings Areas"}</span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {hives.map((hive) => (
                <button
                  key={hive}
                  type="button"
                  onClick={() => onNavigate(hive)}
                  aria-pressed={activeHive.toUpperCase() === hive.toUpperCase()}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    nerdMode && "font-mono",
                    activeHive.toUpperCase() === hive.toUpperCase()
                      ? "border-primary/45 bg-primary/15 text-primary shadow-color-primary"
                      : "border-border/40 bg-background/60 text-muted-foreground hover:border-primary/30 hover:text-foreground"
                  )}
                >
                  {getHiveLabel(hive, nerdMode)}
                </button>
              ))}
            </div>

            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  {nerdMode ? "Subkeys" : "Subfolders"}
                </span>
                <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs text-foreground/85 num-hero">
                  {browse?.subkeys.length ?? 0}
                </span>
              </div>
              {isLoading ? (
                <p className="py-4 text-xs text-muted-foreground">
                  {nerdMode ? "Loading subkeys…" : "Loading subfolders…"}
                </p>
              ) : !browse || browse.subkeys.length === 0 ? (
                <p className="py-4 text-xs text-muted-foreground">
                  {nerdMode ? "No subkeys under this key." : "No subfolders inside this section."}
                </p>
              ) : (
                <ul className="max-h-72 space-y-1 overflow-y-auto overflow-x-hidden pr-1">
                  {browse.subkeys.map((subkey) => (
                    <li key={subkey} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onNavigate(`${currentPath}\\${subkey}`)}
                        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-xs transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                        <span className="min-w-0 truncate">{subkey}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="frost-panel space-y-3 rounded-xl p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {nerdMode ? "Search Registry" : "Search Settings"}
              </span>
              {searchResults !== null && (
                <button
                  type="button"
                  onClick={() => setSearchResults(null)}
                  className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Clear results
                </button>
              )}
            </div>
            <form onSubmit={handleSearchSubmit} className="flex min-w-0 items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={nerdMode ? "Search keys or values…" : "Search settings or values…"}
                  aria-label="Search registry under current path"
                  className="w-full rounded-lg border border-input bg-background/80 py-1.5 pl-8 pr-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <Button type="submit" size="sm" disabled={searchMutation.isPending}>
                {searchMutation.isPending ? "…" : "Find"}
              </Button>
            </form>

            {searchResults !== null && (
              <div className="space-y-2 pt-1">
                <p className="text-xs text-muted-foreground num-hero">
                  {searchResults.length} {nerdMode ? "hit(s) under current key" : "match(es) found"}
                </p>
                {searchResults.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {nerdMode
                      ? "No matching keys or values found."
                      : "No matching settings or values found."}
                  </p>
                ) : (
                  <ul className="max-h-64 space-y-1.5 overflow-y-auto overflow-x-hidden pr-1">
                    {searchResults.map((hit, idx) => (
                      <li key={`${hit.registry_path}-${hit.value_name ?? "key"}-${idx}`} className="min-w-0">
                        <button
                          type="button"
                          onClick={() => onNavigate(normalizeRegistryPath(hit.registry_path))}
                          className="w-full min-w-0 space-y-1.5 rounded-lg border border-border/30 bg-background/50 p-2.5 text-left transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2 py-0.5 text-xs font-medium uppercase text-foreground/85">
                              {nerdMode
                                ? hit.match_kind
                                : SEARCH_MATCH_FRIENDLY_LABELS[hit.match_kind] ?? hit.match_kind}
                            </span>
                            {hit.value_name && (
                              <CodeMark className="max-w-full truncate">{hit.value_name}</CodeMark>
                            )}
                          </div>
                          <div className="min-w-0">
                            <CodeMark className="block w-fit max-w-full">{hit.registry_path}</CodeMark>
                          </div>
                          {hit.value_data && (
                            <div className="min-w-0 text-xs text-muted-foreground">
                              = <CodeMark>{hit.value_data}</CodeMark>
                            </div>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </ScrollReveal>

        <ScrollReveal delay={0.08} className="min-w-0 space-y-4 lg:col-span-8">
          {isProtected && (
            <div
              className="frost-panel flex items-start gap-3 rounded-xl border-warning/50 bg-warning/10 p-4 text-xs shadow-color-warning"
              role="alert"
            >
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-foreground">
                    {nerdMode ? "Protected System Key" : "Protected Windows Setting"}
                  </p>
                  <span className="shrink-0 whitespace-nowrap rounded-full border border-warning/40 bg-warning/15 px-2.5 py-0.5 text-xs font-semibold text-warning shadow-color-warning">
                    {nerdMode ? "Protected OS key — locked" : "Locked for safety"}
                  </span>
                </div>
                <p className="font-normal text-muted-foreground">
                  {nerdMode
                    ? "This hive root or core Windows container is write-protected by Sentinel. Deleting the key or mutating its values is disabled to preserve OS stability."
                    : "This core Windows area is write-protected by Sentinel so critical system settings cannot be accidentally changed or deleted."}
                </p>
              </div>
            </div>
          )}

          <div className="frost-panel min-w-0 space-y-4 rounded-xl p-4">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/60 text-muted-foreground">
                    <KeyRound className="h-3.5 w-3.5" />
                  </span>
                  <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {nerdMode ? "Registry Values" : "Setting Values"}
                  </span>
                  <span className="shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2.5 py-0.5 text-xs text-foreground/85 num-hero">
                    {browse?.values.length ?? 0}
                  </span>
                </div>
                <div className="min-w-0">
                  <CodeMark>{currentPath}</CodeMark>
                </div>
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
                  {nerdMode ? "New Value" : "New Setting"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isLoading || isError || isProtected}
                  onClick={() => setCreatingSubkey(true)}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  {nerdMode ? "New Subkey" : "New Folder"}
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
                  {nerdMode ? "Delete Key" : "Delete Folder"}
                </Button>
              </div>
            </div>

            {isLoading && (
              <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                {nerdMode ? "Reading registry key…" : "Reading settings…"}
              </div>
            )}

            {isError && (
              <div className="frost-panel flex flex-col gap-2 rounded-lg border-destructive/40 bg-destructive/10 p-4 text-xs shadow-color-destructive">
                <div className="flex items-center gap-2 text-destructive">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="min-w-0 break-all">{getErrorMessage(error)}</span>
                </div>
                <p className="text-muted-foreground">
                  {nerdMode
                    ? "Use Up Parent or Refresh in the toolbar above to navigate away or try again."
                    : "Use Up One Level or Refresh in the toolbar above to go back or try again."}
                </p>
              </div>
            )}

            {!isLoading && !isError && browse && browse.values.length === 0 && (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {nerdMode
                  ? "No values stored directly in this key."
                  : "No settings stored directly in this folder."}
              </div>
            )}

            {!isLoading && !isError && browse && browse.values.length > 0 && (
              <div className="space-y-2">
                {browse.values.map((entry) => {
                  const displayName = entry.name === "" ? "(Default)" : entry.name;
                  return (
                    <div
                      key={entry.name || "__default__"}
                      className="frost-panel grid min-w-0 grid-cols-1 gap-3 rounded-xl p-3 transition-colors hover:bg-primary/5 md:grid-cols-12 md:items-center"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2 md:col-span-4">
                        <CodeMark
                          className={cn(
                            "font-medium",
                            entry.name === "" && "italic text-muted-foreground"
                          )}
                        >
                          {displayName}
                        </CodeMark>
                        <span
                          title={nerdMode ? undefined : entry.value_type}
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-full border border-border/50 bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground/85",
                            nerdMode && "font-mono"
                          )}
                        >
                          {getValueTypeLabel(entry.value_type, nerdMode)}
                        </span>
                      </div>

                      <div className="min-w-0 md:col-span-5">
                        {entry.data === "" ? (
                          <span className="text-xs italic text-muted-foreground">(empty)</span>
                        ) : (
                          <CodeMark>{entry.data}</CodeMark>
                        )}
                      </div>

                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 md:col-span-3 md:justify-end">
                        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground num-hero">
                          {formatBytes(entry.raw_size)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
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
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </ScrollReveal>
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
  const { nerdMode } = useNerdMode();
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
    <div className="min-w-0 space-y-5">
      <ScrollGlassHeader
        title={nerdMode ? "Registry" : "Settings Repair"}
        tag={
          nerdMode
            ? activeTab === "issues"
              ? "Registry Cleaner"
              : "Hive Editor"
            : activeTab === "issues"
              ? "Broken Settings Cleaner"
              : "Settings Browser"
        }
        description={
          nerdMode ? (
            <>
              Audit broken registry entries and inspect or edit hives with automatic{" "}
              <CodeMark>.reg</CodeMark> backups.
            </>
          ) : (
            "Find and clean broken app shortcuts and leftover system settings safely with automatic backups."
          )
        }
        urgentCopy={
          nerdMode
            ? activeTab === "issues"
              ? "Fix critical keys — automatic .reg backups protect every cleanup"
              : "Protected OS keys stay locked — manual edits export .reg backups automatically"
            : activeTab === "issues"
              ? "Automatic backups protect every cleanup — safe items are ready to clean"
              : "Core system settings stay locked — edits create automatic backups"
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <NerdModeToggle />
            <div
              role="tablist"
              aria-label={nerdMode ? "Registry workspace view" : "Settings repair view"}
              className="frost-panel inline-flex items-center gap-1 rounded-xl p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "issues"}
                onClick={() => switchTab("issues")}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  activeTab === "issues"
                    ? "border-primary/40 bg-primary/15 text-primary shadow-color-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                )}
              >
                <Play className="h-3.5 w-3.5" />
                {nerdMode ? "Registry Cleaner" : "Broken Settings Cleaner"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "editor"}
                onClick={() => switchTab("editor")}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  activeTab === "editor"
                    ? "border-primary/40 bg-primary/15 text-primary shadow-color-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                )}
              >
                <BookMarked className="h-3.5 w-3.5" />
                {nerdMode ? "Registry Explorer & Editor" : "Advanced Settings Browser"}
              </button>
            </div>
          </div>
        }
      />

      <FadeGroup className="space-y-5">
        {activeTab === "issues" ? (
          <RegistryCleanerTab onInspectInEditor={navigateEditorPath} />
        ) : (
          <RegistryExplorerTab currentPath={currentEditorPath} onNavigate={navigateEditorPath} />
        )}
      </FadeGroup>
    </div>
  );
}
