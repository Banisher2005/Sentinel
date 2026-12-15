import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Calculator,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileCode,
  FileText,
  Flame,
  Folder,
  FolderCog,
  FolderOpen,
  FolderSearch,
  HardDrive,
  Image,
  Info,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
  User,
  X,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { commands } from "@/lib/tauri";
import { cn, formatBytes } from "@/lib/utils";
import type {
  CleanupCategory,
  CleanupTarget,
  DirectoryListing,
  DiskInfo,
  ExplorerDeleteReport,
  FolderSizeResult,
  FsEntry,
  QuickPin,
} from "@/types/system";

type ExplorerTab = "browse" | "cleanup";
type SortColumn = "name" | "modified" | "size";
type SortDirection = "asc" | "desc";

const LARGE_FILE_THRESHOLDS_MB = [50, 100, 250, 500, 1024] as const;

const FILE_EXTENSION_RE =
  /^[^.].*\.(?:[a-z][a-z0-9]{0,7}|7z|3gp|mp3|mp4|m4a|m4v|x86|x64)$/i;

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeWinPath(raw: string): string {
  let cleaned = stripWrappingQuotes(raw);
  if (!cleaned) return "";

  const isUnc = cleaned.startsWith("\\\\") || cleaned.startsWith("//");
  cleaned = cleaned.replace(/\//g, "\\");

  if (isUnc) {
    const rest = cleaned.slice(2).replace(/\\{2,}/g, "\\").replace(/\\+$/, "");
    return `\\\\${rest}`;
  }

  cleaned = cleaned.replace(/\\{2,}/g, "\\");
  if (/^[A-Za-z]:$/.test(cleaned)) {
    return `${cleaned}\\`;
  }
  if (/^[A-Za-z]:\\$/.test(cleaned)) {
    return cleaned;
  }
  return cleaned.replace(/\\+$/, "");
}

function getParentPath(raw: string): string | null {
  const normalized = normalizeWinPath(raw);
  if (!normalized || /^[A-Za-z]:\\$/.test(normalized)) return null;

  if (normalized.startsWith("\\\\")) {
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    if (parts.length <= 2) return null;
    return `\\\\${parts.slice(0, -1).join("\\")}`;
  }

  const lastSlash = normalized.lastIndexOf("\\");
  if (lastSlash < 0) return null;
  if (lastSlash === 2 && /^[A-Za-z]:\\/.test(normalized)) {
    return normalized.slice(0, 3);
  }
  return normalized.slice(0, lastSlash);
}

function getBaseName(raw: string): string {
  const normalized = normalizeWinPath(raw);
  if (!normalized || /^[A-Za-z]:\\$/.test(normalized)) return normalized;
  const lastSlash = normalized.lastIndexOf("\\");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

function looksLikeFilePath(raw: string): { parent: string; name: string } | null {
  const trimmed = stripWrappingQuotes(raw);
  if (!trimmed || trimmed.endsWith("\\") || trimmed.endsWith("/")) {
    return null;
  }
  const normalized = normalizeWinPath(trimmed);
  if (/^[A-Za-z]:\\?$/.test(normalized)) {
    return null;
  }
  const name = getBaseName(normalized);
  const parent = getParentPath(normalized);
  if (!parent || !name || !FILE_EXTENSION_RE.test(name)) {
    return null;
  }
  return { parent, name };
}

function splitBreadcrumbs(path: string): Array<{ label: string; path: string }> {
  const normalized = normalizeWinPath(path);
  if (!normalized) return [];

  if (normalized.startsWith("\\\\")) {
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    if (parts.length === 0) return [];
    const crumbs: Array<{ label: string; path: string }> = [];
    if (parts.length >= 2) {
      const shareRoot = `\\\\${parts[0]}\\${parts[1]}`;
      crumbs.push({ label: shareRoot, path: shareRoot });
      let acc = shareRoot;
      for (let i = 2; i < parts.length; i += 1) {
        acc = `${acc}\\${parts[i]}`;
        crumbs.push({ label: parts[i], path: acc });
      }
    } else {
      crumbs.push({ label: `\\\\${parts[0]}`, path: `\\\\${parts[0]}` });
    }
    return crumbs;
  }

  const driveMatch = normalized.match(/^([A-Za-z]:\\)(.*)$/);
  if (!driveMatch) {
    return [{ label: normalized, path: normalized }];
  }

  const root = driveMatch[1];
  const rest = driveMatch[2].split("\\").filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = [{ label: root, path: root }];
  let acc = root.slice(0, 2);
  for (const seg of rest) {
    acc = `${acc}\\${seg}`;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase();
}

function isPathUnderRoot(path: string, root: string): boolean {
  const normPath = normalizeWinPath(path).toLowerCase();
  const normRoot = normalizeWinPath(root).toLowerCase();
  if (!normPath || !normRoot) return false;
  if (normPath === normRoot) return true;
  if (normRoot.endsWith("\\")) return normPath.startsWith(normRoot);
  return normPath.startsWith(`${normRoot}\\`);
}

function formatModifiedDate(value: string | null): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function getPinIcon(pin: QuickPin) {
  const key = `${pin.kind} ${pin.label}`.toLowerCase();
  if (key.includes("download")) return Download;
  if (key.includes("desktop")) return Monitor;
  if (key.includes("document")) return FileText;
  if (key.includes("temp")) return Flame;
  if (key.includes("appdata") || key.includes("local") || key.includes("roaming")) return FolderCog;
  if (key.includes("user") || key.includes("home")) return User;
  return Folder;
}

function getEntryIcon(entry: FsEntry) {
  if (entry.is_dir) return Folder;
  const ext = (entry.extension ?? getBaseName(entry.name).split(".").pop() ?? "").toLowerCase();
  if (["zip", "7z", "rar", "tar", "gz", "bz2", "xz", "cab"].includes(ext)) return FileArchive;
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return Image;
  if (
    ["ts", "tsx", "js", "jsx", "rs", "py", "json", "toml", "yaml", "yml", "xml", "ps1", "bat", "cmd", "sh"].includes(
      ext
    )
  ) {
    return FileCode;
  }
  if (["txt", "md", "log", "ini", "cfg", "csv"].includes(ext)) return FileText;
  return File;
}

interface DeleteModalState {
  source: "browse" | "cleanup";
  paths: string[];
  totalKnownBytes: number;
  hasUncalculatedFolders: boolean;
  hasCautionTargets: boolean;
  useRecycleBin: boolean;
  dryRun: boolean;
}

function DeleteConfirmationModal({
  modal,
  isPending,
  onCancel,
  onConfirm,
}: {
  modal: DeleteModalState;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const previewLimit = 6;
  const visiblePaths = modal.paths.slice(0, previewLimit);
  const remaining = modal.paths.length - visiblePaths.length;

  const title = modal.dryRun
    ? "Confirm Dry-Run Simulation"
    : modal.useRecycleBin
      ? "Move Selected Items to Recycle Bin"
      : "Permanently Delete Selected Items";

  const actionLabel = modal.dryRun
    ? "Run Dry-Run"
    : modal.useRecycleBin
      ? "Move to Recycle Bin"
      : "Permanently Delete";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-confirm-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="glass-strong w-full max-w-lg rounded-xl border border-border/60 shadow-2xl">
        <div className="flex items-center justify-between border-b border-border/60 px-5 py-4">
          <div className="flex items-center gap-2.5">
            {modal.dryRun ? (
              <Info className="h-5 w-5 text-primary" />
            ) : modal.useRecycleBin ? (
              <Trash2 className="h-5 w-5 text-warning" />
            ) : (
              <ShieldAlert className="h-5 w-5 text-destructive" />
            )}
            <div>
              <h2 id="delete-confirm-title" className="text-sm font-semibold">
                {title}
              </h2>
              <p className="text-xs text-muted-foreground tabular-nums">
                {modal.paths.length} {modal.paths.length === 1 ? "target" : "targets"} ·{" "}
                {modal.totalKnownBytes > 0 ? formatBytes(modal.totalKnownBytes) : "size uncalculated"}
                {modal.hasUncalculatedFolders ? " (plus uncalculated folders)" : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close confirmation dialog"
            onClick={onCancel}
            disabled={isPending}
            className="rounded-md p-1 hover:bg-secondary disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={cn(
                "rounded-full border px-2.5 py-0.5 font-medium",
                modal.dryRun
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : modal.useRecycleBin
                    ? "border-warning/40 bg-warning/10 text-warning"
                    : "border-destructive/40 bg-destructive/10 text-destructive"
              )}
            >
              {modal.dryRun
                ? "Dry-Run (no files modified)"
                : modal.useRecycleBin
                  ? "Recycle Bin enabled"
                  : "Permanent Delete (bypasses Recycle Bin)"}
            </span>
            {modal.hasCautionTargets && (
              <span className="rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 font-medium text-warning">
                Includes caution targets
              </span>
            )}
          </div>

          <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-muted/40 p-2.5">
            {visiblePaths.map((p) => (
              <p key={p} className="truncate font-mono text-xs text-foreground/90" title={p}>
                {p}
              </p>
            ))}
            {remaining > 0 && (
              <p className="pt-1 text-xs text-muted-foreground tabular-nums">
                …and {remaining} more {remaining === 1 ? "item" : "items"}
              </p>
            )}
          </div>

          {!modal.dryRun && !modal.useRecycleBin && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Permanent deletion cannot be undone and bypasses the Windows Recycle Bin. Protected Windows
                system directories remain guarded by Sentinel safety rules.
              </span>
            </div>
          )}

          {modal.dryRun && (
            <div className="flex items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 p-3 text-xs text-primary">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Dry-run validates paths and estimates reclaimable space without deleting or moving any files.
              </span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onCancel} disabled={isPending}>
              Cancel
            </Button>
            <Button
              type="button"
              variant={modal.dryRun ? "default" : "destructive"}
              onClick={onConfirm}
              disabled={isPending}
            >
              {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {actionLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DeleteReportBanner({
  report,
  onDismiss,
}: {
  report: ExplorerDeleteReport;
  onDismiss: () => void;
}) {
  const hasFailures = report.failed.length > 0;
  return (
    <Card
      role="status"
      className={cn(
        hasFailures
          ? "border-warning/40 bg-warning/10"
          : report.dry_run
            ? "border-primary/40 bg-primary/10"
            : "border-success/40 bg-success/10"
      )}
    >
      <CardContent className="flex items-start justify-between gap-3 py-3 text-xs">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
            {hasFailures ? (
              <TriangleAlert className="h-4 w-4 text-warning" />
            ) : (
              <CheckCircle2 className={cn("h-4 w-4", report.dry_run ? "text-primary" : "text-success")} />
            )}
            <span className="tabular-nums">
              {report.dry_run ? "Dry-Run Report:" : "Cleanup Complete:"} {report.deleted}{" "}
              {report.deleted === 1 ? "item" : "items"} {report.dry_run ? "would be removed" : "deleted"} ·{" "}
              {formatBytes(report.freed_bytes)} ({report.freed_bytes.toLocaleString()} bytes){" "}
              {report.dry_run ? "reclaimable" : "freed"}
            </span>
            <span className="rounded-full border border-border/80 bg-background/60 px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
              {report.dry_run
                ? "Dry-Run"
                : report.moved_to_recycle_bin
                  ? "Moved to Recycle Bin"
                  : "Permanently Deleted"}
            </span>
          </div>
          {hasFailures && (
            <div className="space-y-0.5 text-muted-foreground">
              <p className="font-medium text-warning">
                Failed items ({report.failed.length}):
              </p>
              {report.failed.map((f, idx) => (
                <p key={`${f}-${idx}`} className="font-mono text-[11px] text-foreground/90">
                  {f}
                </p>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss report"
          onClick={onDismiss}
          className="rounded-md p-1 text-muted-foreground hover:bg-background/60 hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </CardContent>
    </Card>
  );
}

function DriveCard({
  drive,
  active,
  onSelect,
}: {
  drive: DiskInfo;
  active: boolean;
  onSelect: (path: string) => void;
}) {
  const usedBytes = Math.max(0, drive.total_bytes - drive.available_bytes);
  const usedPercent =
    drive.total_bytes > 0 ? Math.min(100, Math.round((usedBytes / drive.total_bytes) * 100)) : 0;
  const barColor =
    usedPercent >= 90 ? "bg-destructive" : usedPercent >= 75 ? "bg-warning" : "bg-primary";

  return (
    <button
      type="button"
      onClick={() => onSelect(drive.mount_point)}
      className={cn(
        "w-full rounded-lg border px-3 py-2.5 text-left transition-colors",
        active
          ? "border-primary/60 bg-primary/10"
          : "border-border/70 bg-background/40 hover:bg-secondary/70"
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <HardDrive className={cn("h-4 w-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} />
          <span className="truncate text-xs font-semibold">
            {drive.volume_name ? `${drive.volume_name} (${drive.mount_point})` : drive.mount_point}
          </span>
        </div>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {drive.file_system || (drive.is_removable ? "REM" : "NTFS")}
        </span>
      </div>

      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", barColor)}
          style={{ width: `${usedPercent}%` }}
        />
      </div>

      <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>{formatBytes(drive.available_bytes)} free</span>
        <span>{formatBytes(drive.total_bytes)}</span>
      </div>
    </button>
  );
}

function CleanupCategoryCard({
  category,
  expanded,
  selectedPaths,
  onToggleExpand,
  onToggleCategory,
  onToggleItem,
  onJumpToTarget,
}: {
  category: CleanupCategory;
  expanded: boolean;
  selectedPaths: Set<string>;
  onToggleExpand: () => void;
  onToggleCategory: () => void;
  onToggleItem: (path: string) => void;
  onJumpToTarget: (target: CleanupTarget) => void;
}) {
  const checkboxRef = useRef<HTMLInputElement | null>(null);
  const selectedInCat = category.items.filter((i) => selectedPaths.has(i.path)).length;
  const allSelected = category.items.length > 0 && selectedInCat === category.items.length;
  const someSelected = selectedInCat > 0 && selectedInCat < category.items.length;

  useEffect(() => {
    if (checkboxRef.current) {
      checkboxRef.current.indeterminate = someSelected;
    }
  }, [someSelected]);

  const isSafe = category.safety_level === "safe";

  return (
    <Card className="glass overflow-hidden">
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <input
            ref={checkboxRef}
            type="checkbox"
            aria-label={`Select all in ${category.label}`}
            checked={allSelected}
            disabled={category.items.length === 0}
            onChange={onToggleCategory}
            className="mt-1 h-4 w-4 rounded border-input accent-primary"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">{category.label}</h3>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize",
                  isSafe
                    ? "border-success/40 bg-success/10 text-success"
                    : "border-warning/40 bg-warning/10 text-warning"
                )}
              >
                {isSafe ? (
                  <ShieldCheck className="h-3 w-3" />
                ) : (
                  <TriangleAlert className="h-3 w-3" />
                )}
                {category.safety_level}
              </span>
              {selectedInCat > 0 && (
                <span className="text-xs text-primary tabular-nums">
                  {selectedInCat} selected
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{category.description}</p>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 sm:justify-end">
          <div className="text-right tabular-nums">
            <p className="text-sm font-semibold">{formatBytes(category.total_bytes)}</p>
            <p className="text-[11px] text-muted-foreground">
              {category.item_count} {category.item_count === 1 ? "item" : "items"}
            </p>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${category.label}`}
            onClick={onToggleExpand}
            disabled={category.items.length === 0}
          >
            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            <span>{expanded ? "Hide" : "Show"}</span>
          </Button>
        </div>
      </div>

      {expanded && category.items.length > 0 && (
        <div className="divide-y divide-border/60 border-t border-border/60 bg-background/40">
          {category.items.map((item) => {
            const checked = selectedPaths.has(item.path);
            return (
              <div
                key={item.path}
                className={cn(
                  "flex flex-col gap-2 px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between",
                  checked && "bg-primary/5"
                )}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.name}`}
                    checked={checked}
                    onChange={() => onToggleItem(item.path)}
                    className="h-4 w-4 shrink-0 rounded border-input accent-primary"
                  />
                  {item.is_dir ? (
                    <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                  ) : (
                    <File className="h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">{item.name}</p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground" title={item.path}>
                      {item.path}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center justify-between gap-3 pl-7 sm:justify-end sm:pl-0">
                  <span className="font-medium tabular-nums text-foreground">
                    {formatBytes(item.size_bytes)}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onJumpToTarget(item)}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Jump to Folder
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function Explorer() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab: ExplorerTab = searchParams.get("tab") === "cleanup" ? "cleanup" : "browse";
  const urlPathParam = searchParams.get("path");

  const [activeTab, setActiveTab] = useState<ExplorerTab>(urlTab);
  const [currentPath, setCurrentPath] = useState<string>("");
  const [addressInput, setAddressInput] = useState<string>("");
  const [highlightTarget, setHighlightTarget] = useState<{ path: string; name: string } | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);

  const [showHidden, setShowHidden] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortColumn, setSortColumn] = useState<SortColumn>("name");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const [calculatedSizes, setCalculatedSizes] = useState<Map<string, FolderSizeResult>>(new Map());
  const [selectedBrowsePaths, setSelectedBrowsePaths] = useState<Set<string>>(new Set());
  const [browseRecycleBin, setBrowseRecycleBin] = useState<boolean>(true);
  const [browseDryRun, setBrowseDryRun] = useState<boolean>(false);

  const [deepSearchQuery, setDeepSearchQuery] = useState<string | null>(null);
  const [browseActionError, setBrowseActionError] = useState<string | null>(null);
  const [browseDeleteReport, setBrowseDeleteReport] = useState<ExplorerDeleteReport | null>(null);

  // Cleanup mode state
  const [includeDevCaches, setIncludeDevCaches] = useState<boolean>(false);
  const [minLargeFileMb, setMinLargeFileMb] = useState<number>(100);
  const [cleanupCategories, setCleanupCategories] = useState<CleanupCategory[] | null>(null);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [selectedCleanupPaths, setSelectedCleanupPaths] = useState<Set<string>>(new Set());
  const [cleanupRecycleBin, setCleanupRecycleBin] = useState<boolean>(true);
  const [cleanupDryRun, setCleanupDryRun] = useState<boolean>(false);
  const [cleanupReport, setCleanupReport] = useState<ExplorerDeleteReport | null>(null);

  const [deleteModal, setDeleteModal] = useState<DeleteModalState | null>(null);

  const lastAppliedUrlPathRef = useRef<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  // Sync tab when URL changes externally
  useEffect(() => {
    setActiveTab(urlTab);
  }, [urlTab]);

  // Roots query (drives & quick access pins)
  const rootsQuery = useQuery({
    queryKey: ["explorer-roots"],
    queryFn: commands.getExplorerRoots,
    retry: false,
  });

  const navigateToPath = useCallback(
    (
      rawTarget: string,
      options?: {
        recordHistory?: boolean;
        syncUrl?: boolean;
        switchTabToBrowse?: boolean;
        explicitHighlight?: { path: string; name: string } | null;
      }
    ) => {
      const cleaned = stripWrappingQuotes(rawTarget);
      if (!cleaned) return;

      const fileGuess = looksLikeFilePath(cleaned);
      const targetDir = fileGuess ? fileGuess.parent : normalizeWinPath(cleaned);
      const nextHighlight =
        options?.explicitHighlight !== undefined
          ? options.explicitHighlight
          : fileGuess
            ? { path: normalizeWinPath(cleaned), name: fileGuess.name }
            : null;

      setCurrentPath(targetDir);
      setAddressInput(targetDir);
      setHighlightTarget(nextHighlight);
      setSelectedBrowsePaths(new Set());
      setBrowseActionError(null);
      setDeepSearchQuery(null);

      if (options?.recordHistory !== false) {
        setHistory((prev) => {
          const base = historyIndex >= 0 ? prev.slice(0, historyIndex + 1) : [];
          if (base.length > 0 && samePath(base[base.length - 1], targetDir)) {
            setHistoryIndex(base.length - 1);
            return base;
          }
          const next = [...base, targetDir];
          setHistoryIndex(next.length - 1);
          return next;
        });
      }

      if (options?.switchTabToBrowse) {
        setActiveTab("browse");
      }

      if (options?.syncUrl !== false) {
        const nextUrlPath = nextHighlight ? nextHighlight.path : targetDir;
        lastAppliedUrlPathRef.current = nextUrlPath;
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set("path", nextUrlPath);
            if (options?.switchTabToBrowse) {
              next.set("tab", "browse");
            }
            return next;
          },
          { replace: true }
        );
      }
    },
    [historyIndex, setSearchParams]
  );

  // Sync ?path= param whenever it arrives or changes externally
  useEffect(() => {
    if (!urlPathParam) return;
    if (lastAppliedUrlPathRef.current === urlPathParam) return;
    lastAppliedUrlPathRef.current = urlPathParam;
    navigateToPath(urlPathParam, {
      recordHistory: true,
      syncUrl: false,
      switchTabToBrowse: searchParams.get("tab") !== "cleanup",
    });
  }, [urlPathParam, searchParams, navigateToPath]);

  // Auto-open first drive or Quick Pin when no ?path= is provided
  useEffect(() => {
    if (activeTab !== "browse" || urlPathParam || currentPath) return;
    if (rootsQuery.data) {
      const downloadsPin = rootsQuery.data.pins.find(
        (p) => p.kind.toLowerCase() === "downloads" || p.label.toLowerCase() === "downloads"
      );
      const initial =
        rootsQuery.data.drives[0]?.mount_point ??
        downloadsPin?.path ??
        rootsQuery.data.pins[0]?.path ??
        "C:\\";
      navigateToPath(initial, { recordHistory: true, syncUrl: false });
    } else if (rootsQuery.isError) {
      navigateToPath("C:\\", { recordHistory: true, syncUrl: false });
    }
  }, [activeTab, urlPathParam, currentPath, rootsQuery.data, rootsQuery.isError, navigateToPath]);

  // Directory listing query
  const directoryQuery = useQuery({
    queryKey: ["explorer-dir", currentPath, showHidden],
    enabled: activeTab === "browse" && Boolean(currentPath),
    retry: false,
    queryFn: async (): Promise<{
      listing: DirectoryListing;
      fallbackHighlight: { path: string; name: string } | null;
    }> => {
      try {
        const listing = await commands.listDirectory(currentPath, showHidden, false, null);
        return { listing, fallbackHighlight: null };
      } catch (err) {
        const parent = getParentPath(currentPath);
        const name = getBaseName(currentPath);
        if (parent && name && !highlightTarget) {
          try {
            const parentListing = await commands.listDirectory(parent, showHidden, false, null);
            return {
              listing: parentListing,
              fallbackHighlight: { path: currentPath, name },
            };
          } catch {
            throw err;
          }
        }
        throw err;
      }
    },
  });

  // Apply fallback highlight & normalized current_path when listing resolves
  useEffect(() => {
    if (!directoryQuery.data) return;
    const { listing, fallbackHighlight } = directoryQuery.data;
    if (fallbackHighlight) {
      setCurrentPath(listing.current_path);
      setAddressInput(listing.current_path);
      setHighlightTarget(fallbackHighlight);
    } else if (listing.current_path && !samePath(listing.current_path, currentPath)) {
      setCurrentPath(listing.current_path);
      setAddressInput(listing.current_path);
    }
  }, [directoryQuery.data, currentPath]);

  const listing = directoryQuery.data?.listing;

  const getEffectiveSize = useCallback(
    (entry: FsEntry): { bytes: number | null; truncated: boolean } => {
      const cached = calculatedSizes.get(normalizeWinPath(entry.path).toLowerCase());
      if (cached) {
        return { bytes: cached.size_bytes, truncated: cached.truncated };
      }
      if (!entry.is_dir || entry.size_calculated) {
        return { bytes: entry.size_bytes, truncated: false };
      }
      return { bytes: null, truncated: false };
    },
    [calculatedSizes]
  );

  // Instant filter + sorting
  const visibleEntries = useMemo(() => {
    const raw = listing?.entries ?? [];
    const q = searchQuery.trim().toLowerCase();
    const filtered = q ? raw.filter((e) => e.name.toLowerCase().includes(q)) : raw;

    return [...filtered].sort((a, b) => {
      const dirFactor = sortDirection === "asc" ? 1 : -1;
      if (sortColumn === "name") {
        if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) * dirFactor;
      }
      if (sortColumn === "modified") {
        const ta = a.modified_at ? new Date(a.modified_at).getTime() : 0;
        const tb = b.modified_at ? new Date(b.modified_at).getTime() : 0;
        if (ta !== tb) return (ta - tb) * dirFactor;
        return a.name.localeCompare(b.name);
      }
      const sa = getEffectiveSize(a).bytes ?? -1;
      const sb = getEffectiveSize(b).bytes ?? -1;
      if (sa !== sb) return (sa - sb) * dirFactor;
      return a.name.localeCompare(b.name);
    });
  }, [listing?.entries, searchQuery, sortColumn, sortDirection, getEffectiveSize]);

  const maxVisibleSize = useMemo(() => {
    let max = 0;
    for (const entry of visibleEntries) {
      const size = getEffectiveSize(entry).bytes;
      if (size !== null && size > max) {
        max = size;
      }
    }
    return max;
  }, [visibleEntries, getEffectiveSize]);

  // Selection summary for Browse mode
  const allVisibleSelected =
    visibleEntries.length > 0 && visibleEntries.every((e) => selectedBrowsePaths.has(e.path));
  const someVisibleSelected =
    visibleEntries.some((e) => selectedBrowsePaths.has(e.path)) && !allVisibleSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const selectedBrowseStats = useMemo(() => {
    const byPath = new Map((listing?.entries ?? []).map((e) => [e.path, e]));
    let totalBytes = 0;
    let hasUncalculatedFolders = false;
    for (const p of selectedBrowsePaths) {
      const entry = byPath.get(p);
      if (!entry) continue;
      const eff = getEffectiveSize(entry);
      if (eff.bytes !== null) {
        totalBytes += eff.bytes;
      } else if (entry.is_dir) {
        hasUncalculatedFolders = true;
      }
    }
    return { count: selectedBrowsePaths.size, totalBytes, hasUncalculatedFolders };
  }, [listing?.entries, selectedBrowsePaths, getEffectiveSize]);

  const highlightedEntryMissing = useMemo(() => {
    if (!highlightTarget || !listing) return false;
    return !listing.entries.some(
      (e) =>
        e.name.toLowerCase() === highlightTarget.name.toLowerCase() ||
        samePath(e.path, highlightTarget.path)
    );
  }, [highlightTarget, listing]);

  // Mutations
  const folderSizesMutation = useMutation({
    mutationFn: (paths: string[]) => commands.calculateFolderSizes(paths),
    onSuccess: (results) => {
      setCalculatedSizes((prev) => {
        const next = new Map(prev);
        for (const r of results) {
          next.set(normalizeWinPath(r.path).toLowerCase(), r);
        }
        return next;
      });
    },
    onError: (err) => {
      setBrowseActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const deepSearchMutation = useMutation({
    mutationFn: ({ root, query }: { root: string; query: string }) =>
      commands.searchDirectory(root, query, 200),
    onError: (err) => {
      setBrowseActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteBrowseMutation = useMutation({
    mutationFn: ({
      paths,
      useRecycleBin,
      dryRun,
    }: {
      paths: string[];
      useRecycleBin: boolean;
      dryRun: boolean;
    }) => commands.deleteExplorerPaths(paths, useRecycleBin, dryRun),
    onSuccess: (report) => {
      setBrowseDeleteReport(report);
      setDeleteModal(null);
      if (!report.dry_run) {
        setSelectedBrowsePaths(new Set());
        directoryQuery.refetch();
        rootsQuery.refetch();
      }
    },
    onError: (err) => {
      setDeleteModal(null);
      setBrowseActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const scanCleanupMutation = useMutation({
    mutationFn: ({ devCaches, thresholdMb }: { devCaches: boolean; thresholdMb: number }) =>
      commands.scanDiskCleanup(devCaches, thresholdMb),
    onSuccess: (categories) => {
      setCleanupCategories(categories);
      setExpandedCategories(new Set(categories.filter((c) => c.items.length > 0).map((c) => c.id)));
      const safeDefaults = new Set<string>();
      for (const cat of categories) {
        if (cat.safety_level === "safe") {
          for (const item of cat.items) {
            safeDefaults.add(item.path);
          }
        }
      }
      setSelectedCleanupPaths(safeDefaults);
      setCleanupReport(null);
    },
  });

  const cleanTargetsMutation = useMutation({
    mutationFn: ({
      paths,
      useRecycleBin,
      dryRun,
    }: {
      paths: string[];
      useRecycleBin: boolean;
      dryRun: boolean;
    }) => commands.cleanDiskTargets(paths, useRecycleBin, dryRun),
    onSuccess: (report, variables) => {
      setCleanupReport(report);
      setDeleteModal(null);
      if (!report.dry_run && report.deleted > 0) {
        const failedSet = new Set(report.failed.map((f) => f.toLowerCase()));
        const removedSet = new Set(
          variables.paths.filter((p) => !failedSet.has(p.toLowerCase()))
        );
        setCleanupCategories((prev) => {
          if (!prev) return prev;
          return prev.map((cat) => {
            const remainingItems = cat.items.filter((i) => !removedSet.has(i.path));
            const remainingBytes = remainingItems.reduce((sum, i) => sum + i.size_bytes, 0);
            return {
              ...cat,
              items: remainingItems,
              item_count: remainingItems.length,
              total_bytes: remainingBytes,
            };
          });
        });
        setSelectedCleanupPaths((prev) => {
          const next = new Set(prev);
          for (const p of removedSet) next.delete(p);
          return next;
        });
        rootsQuery.refetch();
      }
    },
  });

  // Handlers
  const switchTab = (nextTab: ExplorerTab) => {
    setActiveTab(nextTab);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", nextTab);
        return next;
      },
      { replace: true }
    );
  };

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1;
  const canGoUp = Boolean(listing?.parent_path);

  const handleBack = () => {
    if (!canGoBack) return;
    const nextIdx = historyIndex - 1;
    setHistoryIndex(nextIdx);
    navigateToPath(history[nextIdx], { recordHistory: false, explicitHighlight: null });
  };

  const handleForward = () => {
    if (!canGoForward) return;
    const nextIdx = historyIndex + 1;
    setHistoryIndex(nextIdx);
    navigateToPath(history[nextIdx], { recordHistory: false, explicitHighlight: null });
  };

  const handleUp = () => {
    if (!listing?.parent_path) return;
    navigateToPath(listing.parent_path, { recordHistory: true, explicitHighlight: null });
  };

  const handleRefresh = () => {
    setBrowseActionError(null);
    directoryQuery.refetch();
    rootsQuery.refetch();
  };

  const handleAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!addressInput.trim()) return;
    navigateToPath(addressInput, { recordHistory: true });
  };

  const handleCalculateFolderSizes = () => {
    const dirPaths = (listing?.entries ?? []).filter((e) => e.is_dir).map((e) => e.path);
    if (dirPaths.length === 0) return;
    setBrowseActionError(null);
    folderSizesMutation.mutate(dirPaths);
  };

  const handleOpenInNativeExplorer = async () => {
    if (!currentPath) return;
    setBrowseActionError(null);
    try {
      await commands.openInNativeExplorer(currentPath);
    } catch (err) {
      setBrowseActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchFile = async (path: string) => {
    setBrowseActionError(null);
    try {
      await commands.launchFile(path);
    } catch (err) {
      setBrowseActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeepSearch = () => {
    const q = searchQuery.trim();
    if (!q || !currentPath) return;
    setBrowseActionError(null);
    setDeepSearchQuery(q);
    deepSearchMutation.mutate({ root: currentPath, query: q });
  };

  const handleJumpFromSearch = (entry: FsEntry) => {
    if (entry.is_dir) {
      navigateToPath(entry.path, {
        recordHistory: true,
        switchTabToBrowse: true,
        explicitHighlight: null,
      });
      return;
    }
    const parent = getParentPath(entry.path);
    if (parent) {
      navigateToPath(parent, {
        recordHistory: true,
        switchTabToBrowse: true,
        explicitHighlight: { path: entry.path, name: entry.name },
      });
    }
  };

  const toggleSort = (col: SortColumn) => {
    if (sortColumn === col) {
      setSortDirection((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortColumn(col);
      setSortDirection(col === "size" || col === "modified" ? "desc" : "asc");
    }
  };

  const toggleBrowseSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedBrowsePaths((prev) => {
        const next = new Set(prev);
        for (const e of visibleEntries) next.delete(e.path);
        return next;
      });
    } else {
      setSelectedBrowsePaths((prev) => {
        const next = new Set(prev);
        for (const e of visibleEntries) next.add(e.path);
        return next;
      });
    }
  };

  const toggleBrowsePath = (path: string) => {
    setSelectedBrowsePaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const openBrowseDeleteModal = (paths: string[]) => {
    const byPath = new Map((listing?.entries ?? []).map((e) => [e.path, e]));
    let totalKnownBytes = 0;
    let hasUncalculatedFolders = false;
    for (const p of paths) {
      const entry = byPath.get(p);
      if (!entry) continue;
      const eff = getEffectiveSize(entry);
      if (eff.bytes !== null) totalKnownBytes += eff.bytes;
      else if (entry.is_dir) hasUncalculatedFolders = true;
    }
    setDeleteModal({
      source: "browse",
      paths,
      totalKnownBytes,
      hasUncalculatedFolders,
      hasCautionTargets: false,
      useRecycleBin: browseRecycleBin,
      dryRun: browseDryRun,
    });
  };

  // Cleanup computed stats
  const allCleanupTargets = useMemo(() => {
    const map = new Map<string, CleanupTarget>();
    for (const cat of cleanupCategories ?? []) {
      for (const item of cat.items) {
        map.set(item.path, item);
      }
    }
    return map;
  }, [cleanupCategories]);

  const cleanupSummary = useMemo(() => {
    const categories = cleanupCategories ?? [];
    const totalReclaimable = categories.reduce((sum, c) => sum + c.total_bytes, 0);
    const totalItems = categories.reduce((sum, c) => sum + c.item_count, 0);
    let selectedBytes = 0;
    let hasCautionTargets = false;
    for (const p of selectedCleanupPaths) {
      const item = allCleanupTargets.get(p);
      if (item) {
        selectedBytes += item.size_bytes;
        if (item.safety_level === "caution") hasCautionTargets = true;
      }
    }
    return { totalReclaimable, totalItems, selectedBytes, hasCautionTargets };
  }, [cleanupCategories, selectedCleanupPaths, allCleanupTargets]);

  const handleJumpFromCleanup = (target: CleanupTarget) => {
    if (target.is_dir) {
      navigateToPath(target.path, {
        recordHistory: true,
        switchTabToBrowse: true,
        explicitHighlight: null,
      });
      return;
    }
    const parent = getParentPath(target.path);
    if (parent) {
      navigateToPath(parent, {
        recordHistory: true,
        switchTabToBrowse: true,
        explicitHighlight: { path: target.path, name: target.name },
      });
    } else {
      navigateToPath(target.path, {
        recordHistory: true,
        switchTabToBrowse: true,
      });
    }
  };

  const openCleanupDeleteModal = () => {
    if (selectedCleanupPaths.size === 0) return;
    setDeleteModal({
      source: "cleanup",
      paths: Array.from(selectedCleanupPaths),
      totalKnownBytes: cleanupSummary.selectedBytes,
      hasUncalculatedFolders: false,
      hasCautionTargets: cleanupSummary.hasCautionTargets,
      useRecycleBin: cleanupRecycleBin,
      dryRun: cleanupDryRun,
    });
  };

  const confirmModalExecution = () => {
    if (!deleteModal) return;
    if (deleteModal.source === "browse") {
      deleteBrowseMutation.mutate({
        paths: deleteModal.paths,
        useRecycleBin: deleteModal.useRecycleBin,
        dryRun: deleteModal.dryRun,
      });
    } else {
      cleanTargetsMutation.mutate({
        paths: deleteModal.paths,
        useRecycleBin: deleteModal.useRecycleBin,
        dryRun: deleteModal.dryRun,
      });
    }
  };

  const breadcrumbs = useMemo(() => splitBreadcrumbs(currentPath), [currentPath]);
  const dirCountInCurrent = useMemo(
    () => (listing?.entries ?? []).filter((e) => e.is_dir).length,
    [listing?.entries]
  );

  return (
    <div className="space-y-5">
      {/* Page Header & Top Mode Switch */}
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-semibold">Explorer &amp; Disk Cleanup</h1>
          <p className="text-sm text-muted-foreground">
            {activeTab === "browse"
              ? "Inspect drives, calculate folder footprints, search deeply, and remove clutter safely."
              : "Scan Windows temp caches, developer build artifacts, and oversized files."}
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Explorer mode"
          className="inline-flex rounded-xl border border-border bg-card/80 p-1 shadow-sm"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "browse"}
            onClick={() => switchTab("browse")}
            className={cn(
              "flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors",
              activeTab === "browse"
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground"
            )}
          >
            <FolderSearch className="h-4 w-4" />
            <span>File Explorer &amp; Size Analyzer</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "cleanup"}
            onClick={() => switchTab("cleanup")}
            className={cn(
              "flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors",
              activeTab === "cleanup"
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground"
            )}
          >
            <Sparkles className="h-4 w-4" />
            <span>Disk Cleanup &amp; Junk Scanner</span>
          </button>
        </div>
      </div>

      {/* BROWSE MODE */}
      {activeTab === "browse" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
          {/* Left Sidebar: Drives + Quick Access */}
          <aside className="space-y-4">
            <Card className="glass">
              <CardContent className="space-y-3 p-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Drives
                  </h2>
                  {rootsQuery.isFetching && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                  )}
                </div>

                {rootsQuery.isError && (
                  <p className="flex items-center gap-1.5 text-xs text-destructive">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    Failed to load drives
                  </p>
                )}

                <div className="space-y-2">
                  {(rootsQuery.data?.drives ?? []).map((drive) => (
                    <DriveCard
                      key={drive.mount_point}
                      drive={drive}
                      active={isPathUnderRoot(currentPath, drive.mount_point)}
                      onSelect={(p) =>
                        navigateToPath(p, { recordHistory: true, explicitHighlight: null })
                      }
                    />
                  ))}
                  {!rootsQuery.isLoading &&
                    !rootsQuery.isError &&
                    (rootsQuery.data?.drives.length ?? 0) === 0 && (
                      <p className="text-xs text-muted-foreground">No mounted drives reported.</p>
                    )}
                </div>
              </CardContent>
            </Card>

            <Card className="glass">
              <CardContent className="space-y-2 p-4">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Quick Access
                </h2>
                <div className="space-y-1">
                  {(rootsQuery.data?.pins ?? []).map((pin) => {
                    const PinIcon = getPinIcon(pin);
                    const active = samePath(currentPath, pin.path);
                    return (
                      <button
                        key={`${pin.kind}-${pin.path}`}
                        type="button"
                        title={pin.path}
                        onClick={() =>
                          navigateToPath(pin.path, {
                            recordHistory: true,
                            explicitHighlight: null,
                          })
                        }
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                          active
                            ? "bg-primary/10 font-medium text-primary"
                            : "text-foreground/85 hover:bg-secondary"
                        )}
                      >
                        <PinIcon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{pin.label}</span>
                      </button>
                    );
                  })}
                  {!rootsQuery.isLoading &&
                    !rootsQuery.isError &&
                    (rootsQuery.data?.pins.length ?? 0) === 0 && (
                      <p className="text-xs text-muted-foreground">No Quick Access pins.</p>
                    )}
                </div>
              </CardContent>
            </Card>
          </aside>

          {/* Main File Explorer Area */}
          <div className="min-w-0 space-y-4">
            {/* Toolbar + Breadcrumbs + Search */}
            <Card className="glass">
              <CardContent className="space-y-3 p-4">
                {/* Row 1: Nav buttons + Address bar + Action buttons */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Back"
                      title="Back"
                      disabled={!canGoBack}
                      onClick={handleBack}
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Forward"
                      title="Forward"
                      disabled={!canGoForward}
                      onClick={handleForward}
                    >
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Up"
                      title="Up to parent folder"
                      disabled={!canGoUp}
                      onClick={handleUp}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Refresh"
                      title="Refresh listing"
                      disabled={!currentPath || directoryQuery.isFetching}
                      onClick={handleRefresh}
                    >
                      <RefreshCw
                        className={cn("h-4 w-4", directoryQuery.isFetching && "animate-spin")}
                      />
                    </Button>
                  </div>

                  <form onSubmit={handleAddressSubmit} className="flex min-w-[220px] flex-1 items-center gap-1.5">
                    <input
                      type="text"
                      aria-label="Address bar"
                      value={addressInput}
                      onChange={(e) => setAddressInput(e.target.value)}
                      placeholder="Enter folder or file path (e.g. C:\Users)"
                      className="h-9 w-full rounded-lg border border-input bg-background px-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    <Button type="submit" variant="secondary" size="sm">
                      Go
                    </Button>
                  </form>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs hover:bg-secondary">
                      <input
                        type="checkbox"
                        checked={showHidden}
                        onChange={(e) => {
                          setShowHidden(e.target.checked);
                          setSelectedBrowsePaths(new Set());
                        }}
                        className="accent-primary"
                      />
                      <span>Show hidden</span>
                    </label>

                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={dirCountInCurrent === 0 || folderSizesMutation.isPending}
                      onClick={handleCalculateFolderSizes}
                    >
                      {folderSizesMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Calculator className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {folderSizesMutation.isPending
                          ? "Calculating…"
                          : "Calculate folder sizes"}
                      </span>
                    </Button>

                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!currentPath}
                      onClick={handleOpenInNativeExplorer}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Open in Windows Explorer</span>
                    </Button>
                  </div>
                </div>

                {/* Row 2: Clickable Breadcrumb segments */}
                {breadcrumbs.length > 0 && (
                  <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-xs">
                    {breadcrumbs.map((crumb, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return (
                        <span key={crumb.path} className="inline-flex items-center gap-1">
                          {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
                          <button
                            type="button"
                            onClick={() =>
                              navigateToPath(crumb.path, {
                                recordHistory: true,
                                explicitHighlight: null,
                              })
                            }
                            className={cn(
                              "rounded px-1.5 py-0.5 font-mono transition-colors",
                              isLast
                                ? "bg-primary/10 font-semibold text-primary"
                                : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                            )}
                          >
                            {crumb.label}
                          </button>
                        </span>
                      );
                    })}
                  </nav>
                )}

                {/* Row 3: Instant filter + Deep Search */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      aria-label="Filter or search folder"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && searchQuery.trim()) {
                          e.preventDefault();
                          handleDeepSearch();
                        }
                      }}
                      placeholder="Filter current folder or type a query for Deep Search…"
                      className="h-9 w-full rounded-lg border border-input bg-background pl-8 pr-8 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        aria-label="Clear search filter"
                        onClick={() => {
                          setSearchQuery("");
                          setDeepSearchQuery(null);
                        }}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={!currentPath || !searchQuery.trim() || deepSearchMutation.isPending}
                    onClick={handleDeepSearch}
                  >
                    {deepSearchMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FolderSearch className="h-3.5 w-3.5" />
                    )}
                    <span>Deep Search</span>
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* Deep Search Results Panel */}
            {deepSearchQuery && (
              <Card className="glass border-primary/30">
                <CardContent className="space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <FolderSearch className="h-4 w-4 text-primary" />
                      <span className="font-semibold">
                        Deep Search for &ldquo;{deepSearchQuery}&rdquo;
                      </span>
                      {deepSearchMutation.data && (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                          {deepSearchMutation.data.length}{" "}
                          {deepSearchMutation.data.length === 1 ? "match" : "matches"}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label="Close deep search results"
                      onClick={() => setDeepSearchQuery(null)}
                      className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  {deepSearchMutation.isPending && (
                    <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Searching recursively under <span className="font-mono">{currentPath}</span>…
                    </div>
                  )}

                  {deepSearchMutation.isSuccess && deepSearchMutation.data.length === 0 && (
                    <p className="py-3 text-xs text-muted-foreground">
                      No matching files or folders found under{" "}
                      <span className="font-mono">{currentPath}</span>.
                    </p>
                  )}

                  {deepSearchMutation.isSuccess && deepSearchMutation.data.length > 0 && (
                    <div className="max-h-60 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70 bg-background/50">
                      {deepSearchMutation.data.map((hit) => {
                        const HitIcon = getEntryIcon(hit);
                        return (
                          <button
                            key={hit.path}
                            type="button"
                            onClick={() => handleJumpFromSearch(hit)}
                            className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-primary/10"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <HitIcon
                                className={cn(
                                  "h-4 w-4 shrink-0",
                                  hit.is_dir ? "text-amber-500" : "text-muted-foreground"
                                )}
                              />
                              <div className="min-w-0">
                                <p className="truncate font-medium text-foreground">{hit.name}</p>
                                <p className="truncate font-mono text-[11px] text-muted-foreground">
                                  {hit.path}
                                </p>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-3 tabular-nums">
                              <span className="text-muted-foreground">
                                {!hit.is_dir || hit.size_calculated
                                  ? formatBytes(hit.size_bytes)
                                  : "Folder"}
                              </span>
                              <span className="inline-flex items-center gap-1 text-primary">
                                <CornerDownRight className="h-3.5 w-3.5" />
                                Jump
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {/* Action / Report Banners */}
            {browseActionError && (
              <Card className="border-destructive/40 bg-destructive/10">
                <CardContent className="flex items-center justify-between gap-3 py-3 text-xs text-destructive">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{browseActionError}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Dismiss error"
                    onClick={() => setBrowseActionError(null)}
                    className="rounded p-1 hover:bg-destructive/10"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </CardContent>
              </Card>
            )}

            {browseDeleteReport && (
              <DeleteReportBanner
                report={browseDeleteReport}
                onDismiss={() => setBrowseDeleteReport(null)}
              />
            )}

            {highlightedEntryMissing && highlightTarget && (
              <Card className="border-warning/40 bg-warning/10">
                <CardContent className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                  <span className="text-foreground">
                    Target <span className="font-mono font-medium">{highlightTarget.name}</span> was not
                    found in this listing
                    {!showHidden ? " — it may be hidden." : "."}
                  </span>
                  {!showHidden && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowHidden(true)}
                    >
                      Show hidden files
                    </Button>
                  )}
                </CardContent>
              </Card>
            )}

            {listing?.truncated && (
              <Card className="border-warning/40 bg-warning/10">
                <CardContent className="flex items-center gap-2 py-2.5 text-xs text-muted-foreground">
                  <TriangleAlert className="h-4 w-4 shrink-0 text-warning" />
                  <span>
                    Directory listing was truncated for responsiveness. Use the filter or Deep Search to
                    narrow specific entries.
                  </span>
                </CardContent>
              </Card>
            )}

            {/* Bulk Selection Action Bar */}
            {selectedBrowseStats.count > 0 && (
              <Card className="border-primary/40 bg-primary/5">
                <CardContent className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-foreground tabular-nums">
                      {selectedBrowseStats.count}{" "}
                      {selectedBrowseStats.count === 1 ? "item" : "items"} selected
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      · {formatBytes(selectedBrowseStats.totalBytes)}
                      {selectedBrowseStats.hasUncalculatedFolders ? " (+ uncalculated folders)" : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedBrowsePaths(new Set())}
                      className="ml-1 text-primary hover:underline"
                    >
                      Clear
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div
                      role="group"
                      aria-label="Deletion method"
                      className="inline-flex rounded-lg border border-input bg-background p-0.5 text-xs"
                    >
                      <button
                        type="button"
                        aria-pressed={browseRecycleBin}
                        onClick={() => setBrowseRecycleBin(true)}
                        className={cn(
                          "rounded-md px-2.5 py-1 transition-colors",
                          browseRecycleBin
                            ? "bg-primary text-primary-foreground font-medium"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        Move to Recycle Bin
                      </button>
                      <button
                        type="button"
                        aria-pressed={!browseRecycleBin}
                        onClick={() => setBrowseRecycleBin(false)}
                        className={cn(
                          "rounded-md px-2.5 py-1 transition-colors",
                          !browseRecycleBin
                            ? "bg-destructive text-destructive-foreground font-medium"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        Permanent Delete
                      </button>
                    </div>

                    <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={browseDryRun}
                        onChange={(e) => setBrowseDryRun(e.target.checked)}
                        className="accent-primary"
                      />
                      <span>Dry-Run</span>
                    </label>

                    <Button
                      type="button"
                      variant={browseDryRun ? "default" : "destructive"}
                      size="sm"
                      disabled={deleteBrowseMutation.isPending}
                      onClick={() => openBrowseDeleteModal(Array.from(selectedBrowsePaths))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Clean / Delete Selected</span>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Directory Listing Table */}
            <Card className="glass overflow-hidden">
              {directoryQuery.isLoading ? (
                <div className="flex h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading directory…
                </div>
              ) : directoryQuery.isError ? (
                <CardContent className="flex flex-col items-start gap-3 py-6 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2.5 text-sm text-destructive">
                    <AlertCircle className="h-5 w-5 shrink-0" />
                    <div>
                      <p className="font-medium">Unable to open path</p>
                      <p className="font-mono text-xs text-muted-foreground">
                        {directoryQuery.error instanceof Error
                          ? directoryQuery.error.message
                          : "Unknown directory error"}
                      </p>
                    </div>
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={handleRefresh}>
                    Retry
                  </Button>
                </CardContent>
              ) : (
                <>
                  <div className="flex items-center justify-between border-b border-border/60 px-4 py-2 text-xs text-muted-foreground tabular-nums">
                    <span>
                      Showing {visibleEntries.length} of {listing?.entries.length ?? 0}{" "}
                      {(listing?.entries.length ?? 0) === 1 ? "entry" : "entries"}
                    </span>
                    {listing && listing.total_size_bytes > 0 && (
                      <span>Known total: {formatBytes(listing.total_size_bytes)}</span>
                    )}
                  </div>

                  {visibleEntries.length === 0 ? (
                    <div className="py-12 text-center text-sm text-muted-foreground">
                      {searchQuery.trim()
                        ? `No entries match "${searchQuery.trim()}" in this folder. Try Deep Search to scan subdirectories.`
                        : "This folder is empty."}
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-border/60 bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                            <th className="w-10 px-3 py-2.5">
                              <input
                                ref={selectAllRef}
                                type="checkbox"
                                aria-label="Select all visible entries"
                                checked={allVisibleSelected}
                                onChange={toggleBrowseSelectAll}
                                className="h-4 w-4 rounded border-input accent-primary"
                              />
                            </th>
                            <th className="px-3 py-2.5">
                              <button
                                type="button"
                                onClick={() => toggleSort("name")}
                                className="inline-flex items-center gap-1 font-semibold hover:text-foreground"
                              >
                                <span>Name</span>
                                {sortColumn === "name" ? (
                                  sortDirection === "asc" ? (
                                    <ArrowUp className="h-3 w-3" />
                                  ) : (
                                    <ArrowDown className="h-3 w-3" />
                                  )
                                ) : (
                                  <ArrowUpDown className="h-3 w-3 opacity-50" />
                                )}
                              </button>
                            </th>
                            <th className="px-3 py-2.5">
                              <button
                                type="button"
                                onClick={() => toggleSort("modified")}
                                className="inline-flex items-center gap-1 font-semibold hover:text-foreground"
                              >
                                <span>Modified</span>
                                {sortColumn === "modified" ? (
                                  sortDirection === "asc" ? (
                                    <ArrowUp className="h-3 w-3" />
                                  ) : (
                                    <ArrowDown className="h-3 w-3" />
                                  )
                                ) : (
                                  <ArrowUpDown className="h-3 w-3 opacity-50" />
                                )}
                              </button>
                            </th>
                            <th className="min-w-[180px] px-3 py-2.5 text-right">
                              <button
                                type="button"
                                onClick={() => toggleSort("size")}
                                className="inline-flex items-center justify-end gap-1 font-semibold hover:text-foreground"
                              >
                                <span>Size</span>
                                {sortColumn === "size" ? (
                                  sortDirection === "asc" ? (
                                    <ArrowUp className="h-3 w-3" />
                                  ) : (
                                    <ArrowDown className="h-3 w-3" />
                                  )
                                ) : (
                                  <ArrowUpDown className="h-3 w-3 opacity-50" />
                                )}
                              </button>
                            </th>
                            <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/50">
                          {visibleEntries.map((entry) => {
                            const EntryIcon = getEntryIcon(entry);
                            const checked = selectedBrowsePaths.has(entry.path);
                            const isHighlighted = Boolean(
                              highlightTarget &&
                                (entry.name.toLowerCase() === highlightTarget.name.toLowerCase() ||
                                  samePath(entry.path, highlightTarget.path))
                            );
                            const effectiveSize = getEffectiveSize(entry);
                            const sizePct =
                              effectiveSize.bytes !== null && maxVisibleSize > 0
                                ? Math.min(100, (effectiveSize.bytes / maxVisibleSize) * 100)
                                : null;

                            return (
                              <tr
                                key={entry.path}
                                data-highlighted={isHighlighted ? "true" : undefined}
                                aria-current={isHighlighted ? "true" : undefined}
                                className={cn(
                                  "transition-colors hover:bg-secondary/40",
                                  checked && "bg-primary/5",
                                  isHighlighted && "bg-primary/10 ring-1 ring-inset ring-primary/50"
                                )}
                              >
                                <td className="px-3 py-2.5">
                                  <input
                                    type="checkbox"
                                    aria-label={`Select ${entry.name}`}
                                    checked={checked}
                                    onChange={() => toggleBrowsePath(entry.path)}
                                    className="h-4 w-4 rounded border-input accent-primary"
                                  />
                                </td>

                                <td className="max-w-[340px] px-3 py-2.5">
                                  <div className="flex items-center gap-2.5">
                                    <EntryIcon
                                      className={cn(
                                        "h-4 w-4 shrink-0",
                                        entry.is_dir ? "text-amber-500" : "text-muted-foreground"
                                      )}
                                    />
                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        {entry.is_dir ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              navigateToPath(entry.path, {
                                                recordHistory: true,
                                                explicitHighlight: null,
                                              })
                                            }
                                            className="truncate text-left font-medium text-foreground hover:text-primary hover:underline"
                                          >
                                            {entry.name}
                                          </button>
                                        ) : (
                                          <span className="truncate font-medium text-foreground">
                                            {entry.name}
                                          </span>
                                        )}

                                        {entry.is_hidden && (
                                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                            Hidden
                                          </span>
                                        )}
                                        {entry.is_system && (
                                          <span className="rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                                            System
                                          </span>
                                        )}
                                        {isHighlighted && (
                                          <span className="rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                                            Target
                                          </span>
                                        )}
                                      </div>
                                      {entry.is_dir && entry.item_count !== null && (
                                        <p className="text-[11px] text-muted-foreground tabular-nums">
                                          {entry.item_count}{" "}
                                          {entry.item_count === 1 ? "item" : "items"}
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                </td>

                                <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground tabular-nums">
                                  {formatModifiedDate(entry.modified_at)}
                                </td>

                                <td className="px-3 py-2.5 text-right tabular-nums">
                                  {effectiveSize.bytes !== null ? (
                                    <div className="space-y-1">
                                      <div className="flex items-center justify-end gap-1.5">
                                        <span className="font-medium text-foreground">
                                          {formatBytes(effectiveSize.bytes)}
                                        </span>
                                        {effectiveSize.truncated && (
                                          <span
                                            title="Folder traversal limit reached; size is a lower bound"
                                            className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground"
                                          >
                                            +
                                          </span>
                                        )}
                                        {sizePct !== null && (
                                          <span className="w-10 text-[11px] text-muted-foreground">
                                            {sizePct > 0 && sizePct < 1
                                              ? "<1%"
                                              : `${Math.round(sizePct)}%`}
                                          </span>
                                        )}
                                      </div>
                                      <div className="ml-auto h-1.5 w-32 overflow-hidden rounded-full bg-muted">
                                        <div
                                          className={cn(
                                            "h-full rounded-full transition-all",
                                            entry.is_dir ? "bg-amber-500" : "bg-primary"
                                          )}
                                          style={{ width: `${sizePct ?? 0}%` }}
                                        />
                                      </div>
                                    </div>
                                  ) : (
                                    <span className="text-muted-foreground">—</span>
                                  )}
                                </td>

                                <td className="whitespace-nowrap px-3 py-2.5 text-right">
                                  <div className="inline-flex items-center justify-end gap-1.5">
                                    {entry.is_dir ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          navigateToPath(entry.path, {
                                            recordHistory: true,
                                            explicitHighlight: null,
                                          })
                                        }
                                        className="inline-flex items-center gap-1 rounded-md border border-input px-2 py-1 text-xs hover:bg-accent hover:text-accent-foreground"
                                      >
                                        <FolderOpen className="h-3.5 w-3.5" />
                                        <span>Open</span>
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => handleLaunchFile(entry.path)}
                                        className="inline-flex items-center gap-1 rounded-md border border-input px-2 py-1 text-xs hover:bg-accent hover:text-accent-foreground"
                                      >
                                        <Play className="h-3.5 w-3.5" />
                                        <span>Launch</span>
                                      </button>
                                    )}

                                    <button
                                      type="button"
                                      aria-label={`Delete ${entry.name}`}
                                      onClick={() => openBrowseDeleteModal([entry.path])}
                                      className="inline-flex items-center gap-1 rounded-md border border-input px-2 py-1 text-xs transition-colors hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                      <span>Delete</span>
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </Card>
          </div>
        </div>
      )}

      {/* DISK CLEANUP & JUNK SCANNER MODE */}
      {activeTab === "cleanup" && (
        <div className="space-y-4">
          {/* Scan Controls Card */}
          <Card className="glass">
            <CardContent className="flex flex-col gap-4 p-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={includeDevCaches}
                    onChange={(e) => setIncludeDevCaches(e.target.checked)}
                    className="h-4 w-4 rounded border-input accent-primary"
                  />
                  <span>Include Developer Caches</span>
                </label>

                <label className="flex items-center gap-2 text-xs">
                  <span className="font-medium text-muted-foreground">Large File Threshold</span>
                  <select
                    aria-label="Large File Threshold"
                    value={String(minLargeFileMb)}
                    onChange={(e) => setMinLargeFileMb(Number(e.target.value))}
                    className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
                  >
                    {LARGE_FILE_THRESHOLDS_MB.map((mb) => (
                      <option key={mb} value={mb}>
                        {mb} MB
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {cleanupCategories && cleanupCategories.length > 0 && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const safe = new Set<string>();
                        for (const cat of cleanupCategories) {
                          if (cat.safety_level === "safe") {
                            for (const item of cat.items) safe.add(item.path);
                          }
                        }
                        setSelectedCleanupPaths(safe);
                      }}
                    >
                      Select safe only
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setSelectedCleanupPaths(new Set())}
                      disabled={selectedCleanupPaths.size === 0}
                    >
                      Clear
                    </Button>
                  </>
                )}

                <Button
                  type="button"
                  disabled={scanCleanupMutation.isPending}
                  onClick={() =>
                    scanCleanupMutation.mutate({
                      devCaches: includeDevCaches,
                      thresholdMb: minLargeFileMb,
                    })
                  }
                >
                  {scanCleanupMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Sparkles className="h-4 w-4" />
                  )}
                  <span>
                    {scanCleanupMutation.isPending
                      ? "Scanning…"
                      : "Scan System Junk & Large Files"}
                  </span>
                </Button>
              </div>
            </CardContent>
          </Card>

          {scanCleanupMutation.isError && (
            <Card className="border-destructive/40 bg-destructive/10">
              <CardContent className="flex items-center gap-2.5 py-3 text-xs text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>
                  {scanCleanupMutation.error instanceof Error
                    ? scanCleanupMutation.error.message
                    : "Disk cleanup scan failed"}
                </span>
              </CardContent>
            </Card>
          )}

          {cleanTargetsMutation.isError && (
            <Card className="border-destructive/40 bg-destructive/10">
              <CardContent className="flex items-center gap-2.5 py-3 text-xs text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>
                  {cleanTargetsMutation.error instanceof Error
                    ? cleanTargetsMutation.error.message
                    : "Disk cleanup execution failed"}
                </span>
              </CardContent>
            </Card>
          )}

          {cleanupReport && (
            <DeleteReportBanner
              report={cleanupReport}
              onDismiss={() => setCleanupReport(null)}
            />
          )}

          {scanCleanupMutation.isPending && (
            <div className="flex h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Scanning Windows temp folders, caches, and large files…
            </div>
          )}

          {!scanCleanupMutation.isPending && cleanupCategories === null && (
            <Card className="glass">
              <CardContent className="py-12 text-center text-sm text-muted-foreground">
                Configure scan options above and click{" "}
                <span className="font-medium text-foreground">Scan System Junk &amp; Large Files</span>{" "}
                to discover reclaimable disk space.
              </CardContent>
            </Card>
          )}

          {!scanCleanupMutation.isPending &&
            cleanupCategories !== null &&
            cleanupCategories.length === 0 && (
              <Card className="glass">
                <CardContent className="py-12 text-center text-sm text-muted-foreground">
                  No reclaimable junk or large files matched your scan settings.
                </CardContent>
              </Card>
            )}

          {!scanCleanupMutation.isPending && cleanupCategories && cleanupCategories.length > 0 && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                <span>
                  Found {cleanupSummary.totalItems} items across {cleanupCategories.length}{" "}
                  categories · {formatBytes(cleanupSummary.totalReclaimable)} total reclaimable
                </span>
                <span>
                  Selected: {selectedCleanupPaths.size} items ·{" "}
                  {formatBytes(cleanupSummary.selectedBytes)}
                </span>
              </div>

              <div className="space-y-3">
                {cleanupCategories.map((cat) => (
                  <CleanupCategoryCard
                    key={cat.id}
                    category={cat}
                    expanded={expandedCategories.has(cat.id)}
                    selectedPaths={selectedCleanupPaths}
                    onToggleExpand={() => {
                      setExpandedCategories((prev) => {
                        const next = new Set(prev);
                        if (next.has(cat.id)) next.delete(cat.id);
                        else next.add(cat.id);
                        return next;
                      });
                    }}
                    onToggleCategory={() => {
                      setSelectedCleanupPaths((prev) => {
                        const next = new Set(prev);
                        const allSelected =
                          cat.items.length > 0 && cat.items.every((i) => next.has(i.path));
                        if (allSelected) {
                          for (const item of cat.items) next.delete(item.path);
                        } else {
                          for (const item of cat.items) next.add(item.path);
                        }
                        return next;
                      });
                    }}
                    onToggleItem={(path) => {
                      setSelectedCleanupPaths((prev) => {
                        const next = new Set(prev);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      });
                    }}
                    onJumpToTarget={handleJumpFromCleanup}
                  />
                ))}
              </div>

              {/* Bulk Clean Footer */}
              <Card className="glass-strong sticky bottom-3 border-border/80 shadow-lg">
                <CardContent className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="text-xs tabular-nums">
                    <span className="font-semibold text-foreground">
                      {selectedCleanupPaths.size}{" "}
                      {selectedCleanupPaths.size === 1 ? "target" : "targets"} selected
                    </span>
                    <span className="ml-2 text-muted-foreground">
                      · {formatBytes(cleanupSummary.selectedBytes)} reclaimable
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={cleanupRecycleBin}
                        onChange={(e) => setCleanupRecycleBin(e.target.checked)}
                        className="h-4 w-4 rounded border-input accent-primary"
                      />
                      <span>Move to Recycle Bin</span>
                    </label>

                    <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={cleanupDryRun}
                        onChange={(e) => setCleanupDryRun(e.target.checked)}
                        className="h-4 w-4 rounded border-input accent-primary"
                      />
                      <span>Dry-Run</span>
                    </label>

                    <Button
                      type="button"
                      variant={cleanupDryRun ? "default" : "destructive"}
                      disabled={selectedCleanupPaths.size === 0 || cleanTargetsMutation.isPending}
                      onClick={openCleanupDeleteModal}
                    >
                      {cleanTargetsMutation.isPending ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                      <span>Free Selected Space</span>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      )}

      {/* Safety Confirmation Modal */}
      {deleteModal && (
        <DeleteConfirmationModal
          modal={deleteModal}
          isPending={deleteBrowseMutation.isPending || cleanTargetsMutation.isPending}
          onCancel={() => setDeleteModal(null)}
          onConfirm={confirmModalExecution}
        />
      )}
    </div>
  );
}
