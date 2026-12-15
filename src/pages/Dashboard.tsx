import { useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import {
  AlertCircle,
  AppWindow,
  ArrowUpRight,
  BookMarked,
  Cpu,
  FolderOpen,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Trash2,
  Vault,
  type LucideIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { commands } from "@/lib/tauri";
import { cn, formatBytes, formatUptime } from "@/lib/utils";

interface SeverityTone {
  label: string;
  textClass: string;
  barClass: string;
  badgeClass: string;
  stroke: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function getScoreTone(score: number): SeverityTone {
  if (score >= 80) {
    return {
      label: "Optimal",
      textClass: "text-success",
      barClass: "bg-success",
      badgeClass: "border-success/30 bg-success/10 text-success",
      stroke: "hsl(var(--success))",
    };
  }
  if (score >= 50) {
    return {
      label: "Fair",
      textClass: "text-warning",
      barClass: "bg-warning",
      badgeClass: "border-warning/30 bg-warning/10 text-warning",
      stroke: "hsl(var(--warning))",
    };
  }
  return {
    label: "Needs Attention",
    textClass: "text-destructive",
    barClass: "bg-destructive",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
    stroke: "hsl(var(--destructive))",
  };
}

function getUsageBarClass(percent: number): string {
  if (percent >= 90) return "bg-destructive";
  if (percent >= 75) return "bg-warning";
  return "bg-primary";
}

function formatScanTimestamp(timestamp: string | null): string {
  if (!timestamp) return "No full scan recorded";
  const normalized = timestamp.includes("T")
    ? timestamp.replace("T", " ").replace(/\.\d+Z?$|Z$/, "")
    : timestamp;
  return `Last scan ${normalized}`;
}

function ScoreRing({ score }: { score: number }) {
  const clamped = clampPercent(score);
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;
  const tone = getScoreTone(clamped);

  return (
    <div className="relative flex h-36 w-36 shrink-0 items-center justify-center">
      <svg className="h-36 w-36 -rotate-90" viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r={radius} fill="none" stroke="hsl(var(--muted))" strokeWidth="10" />
        <motion.circle
          cx="60"
          cy="60"
          r={radius}
          fill="none"
          stroke={tone.stroke}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 0.8, ease: "easeOut" }}
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span className="text-3xl font-semibold tabular-nums">{clamped}</span>
        <span className="text-xs text-muted-foreground">Health</span>
      </div>
    </div>
  );
}

function HealthBreakdownBar({ label, score }: { label: string; score: number }) {
  const clamped = clampPercent(score);
  const tone = getScoreTone(clamped);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-foreground/90">{label}</span>
        <span className={cn("font-semibold tabular-nums", tone.textClass)}>{clamped}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full transition-all duration-500", tone.barClass)}
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}

function TelemetryCard({
  icon: Icon,
  label,
  value,
  sub,
  percent,
  subMono,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  sub: string;
  percent?: number;
  subMono?: boolean;
}) {
  const clamped = percent !== undefined ? clampPercent(percent) : undefined;

  return (
    <Card className="glass">
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle>{label}</CardTitle>
        <Icon className="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent className="space-y-2.5">
        <div className="text-2xl font-semibold tabular-nums">{value}</div>
        {clamped !== undefined && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full transition-all duration-500", getUsageBarClass(clamped))}
              style={{ width: `${clamped}%` }}
            />
          </div>
        )}
        <p className={cn("truncate text-xs text-muted-foreground", subMono && "font-mono")} title={sub}>
          {sub}
        </p>
      </CardContent>
    </Card>
  );
}

function InventoryCard({
  icon: Icon,
  label,
  value,
  sub,
  tone = "neutral",
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  sub: string;
  tone?: "neutral" | "warning" | "safe";
  onClick: () => void;
}) {
  const accentRing =
    tone === "warning"
      ? "text-warning bg-warning/10"
      : tone === "safe"
        ? "text-success bg-success/10"
        : "text-primary bg-primary/10";

  return (
    <button
      type="button"
      onClick={onClick}
      className="glass group flex w-full flex-col justify-between rounded-xl border border-border/60 p-4 text-left shadow-sm transition-all hover:border-primary/50 hover:bg-card/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex w-full items-start justify-between gap-2">
        <div className={cn("flex h-8 w-8 items-center justify-center rounded-lg", accentRing)}>
          <Icon className="h-4 w-4" />
        </div>
        <ArrowUpRight className="h-4 w-4 text-muted-foreground transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-primary" />
      </div>
      <div className="mt-3">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
        <p className="mt-1 truncate text-xs text-muted-foreground" title={sub}>
          {sub}
        </p>
      </div>
    </button>
  );
}

export function Dashboard() {
  const navigate = useNavigate();

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["dashboard-summary"],
    queryFn: commands.getDashboardSummary,
    refetchInterval: 5_000,
  });

  if (isLoading) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        <RefreshCw className="h-5 w-5 animate-spin text-primary" />
        <span>Scanning system…</span>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <Card className="border-destructive/40">
        <CardContent className="flex items-center gap-3 py-6">
          <AlertCircle className="h-5 w-5 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="text-sm font-medium">Failed to load system metrics</p>
            <p className="text-xs text-muted-foreground">
              {error instanceof Error ? error.message : "Unknown error"}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()} className="ml-auto shrink-0">
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { metrics, health } = data;
  const primaryDisk = metrics.disks[0];
  const diskUsedBytes = primaryDisk ? Math.max(0, primaryDisk.total_bytes - primaryDisk.available_bytes) : 0;
  const diskUsedPercent =
    primaryDisk && primaryDisk.total_bytes > 0
      ? Math.round((diskUsedBytes / primaryDisk.total_bytes) * 100)
      : 0;
  const memUsedPercent =
    metrics.total_memory_bytes > 0
      ? Math.round((metrics.used_memory_bytes / metrics.total_memory_bytes) * 100)
      : 0;

  const overallTone = getScoreTone(health.overall_score);

  const healthBreakdown = [
    { label: "Storage", score: health.storage_score },
    { label: "Memory", score: health.memory_score },
    { label: "Startup Load", score: health.startup_score },
    { label: "System Hygiene", score: health.privacy_score },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/10 px-2.5 py-0.5 text-[11px] font-medium text-success">
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full bg-success",
                  isFetching && "animate-pulse"
                )}
              />
              Live · 5s
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="font-mono text-foreground/90">{metrics.host_name}</span> · {metrics.os_name}{" "}
            {metrics.os_version} · uptime{" "}
            <span className="tabular-nums">{formatUptime(metrics.uptime_seconds)}</span> ·{" "}
            <span className="tabular-nums">{formatScanTimestamp(data.last_scan_at)}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => navigate("/explorer?tab=cleanup")}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Scan Disk Cleanup
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate("/explorer")}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Open Explorer
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate("/safety")}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Safety Center
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <Card className="glass xl:col-span-5">
          <CardContent className="flex flex-col items-center gap-6 p-5 sm:flex-row">
            <div className="flex flex-col items-center">
              <ScoreRing score={health.overall_score} />
              <span
                className={cn(
                  "mt-2 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                  overallTone.badgeClass
                )}
              >
                {overallTone.label}
              </span>
            </div>

            <div className="w-full flex-1 space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Health Breakdown
                </p>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {data.running_service_count} services active
                </span>
              </div>
              {healthBreakdown.map((metric) => (
                <HealthBreakdownBar key={metric.label} label={metric.label} score={metric.score} />
              ))}
            </div>
          </CardContent>
        </Card>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 xl:col-span-7">
          <TelemetryCard
            icon={Cpu}
            label="CPU Usage"
            value={`${metrics.cpu_usage_percent.toFixed(1)}%`}
            percent={metrics.cpu_usage_percent}
            sub={`${metrics.cpu_brand} · ${metrics.cpu_core_count} cores`}
          />
          <TelemetryCard
            icon={MemoryStick}
            label="RAM Usage"
            value={`${memUsedPercent}%`}
            percent={memUsedPercent}
            sub={`${formatBytes(metrics.used_memory_bytes)} / ${formatBytes(metrics.total_memory_bytes)}`}
          />
          <TelemetryCard
            icon={HardDrive}
            label="Primary Storage"
            value={primaryDisk ? `${diskUsedPercent}%` : "N/A"}
            percent={primaryDisk ? diskUsedPercent : undefined}
            sub={
              primaryDisk
                ? `${formatBytes(diskUsedBytes)} / ${formatBytes(primaryDisk.total_bytes)} on ${primaryDisk.mount_point}`
                : "No disks detected"
            }
            subMono={Boolean(primaryDisk)}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <InventoryCard
          icon={AppWindow}
          label="Installed Programs"
          value={String(data.installed_app_count)}
          sub="Manage apps & uninstall"
          onClick={() => navigate("/apps")}
        />
        <InventoryCard
          icon={Rocket}
          label="Startup Apps"
          value={String(data.startup_item_count)}
          sub="Inspect boot entries"
          onClick={() => navigate("/startup")}
        />
        <InventoryCard
          icon={Trash2}
          label="Leftovers & Reclaimable Space"
          value={String(data.leftover_item_count)}
          sub={`${formatBytes(data.reclaimable_bytes)} reclaimable`}
          tone={data.leftover_item_count > 0 ? "warning" : "safe"}
          onClick={() => navigate("/leftovers")}
        />
        <InventoryCard
          icon={BookMarked}
          label="Registry Issues"
          value={String(data.registry_issue_count)}
          sub="Inspect & safely repair"
          tone={data.registry_issue_count > 0 ? "warning" : "safe"}
          onClick={() => navigate("/registry")}
        />
        <InventoryCard
          icon={Vault}
          label="Safety Backups"
          value={String(data.backup_count)}
          sub={`${data.action_log_count} audit log events`}
          tone="safe"
          onClick={() => navigate("/safety")}
        />
      </div>

      <Card className="glass">
        <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
          <div>
            <CardTitle className="text-base font-semibold text-foreground">Disks Breakdown</CardTitle>
            <p className="text-xs text-muted-foreground">
              {metrics.disks.length} {metrics.disks.length === 1 ? "volume" : "volumes"} detected
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => refetch()} disabled={isFetching}>
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
            Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {metrics.disks.length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">No disks detected.</p>
          )}
          {metrics.disks.map((disk) => {
            const used = Math.max(0, disk.total_bytes - disk.available_bytes);
            const percent = disk.total_bytes > 0 ? Math.round((used / disk.total_bytes) * 100) : 0;

            return (
              <div
                key={disk.mount_point}
                className="rounded-lg border border-border/60 bg-background/40 p-3.5"
              >
                <div className="mb-2 flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold">{disk.mount_point}</span>
                    {disk.volume_name && (
                      <span className="text-sm text-foreground/90">{disk.volume_name}</span>
                    )}
                    <span className="rounded border border-border bg-secondary/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {disk.file_system || "Unknown FS"}
                    </span>
                    {disk.is_removable && (
                      <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                        Removable
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div className="text-xs text-muted-foreground tabular-nums">
                      <span className="font-medium text-foreground">
                        {formatBytes(disk.available_bytes)} free
                      </span>{" "}
                      · {formatBytes(used)} / {formatBytes(disk.total_bytes)} ({percent}%)
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        navigate(`/explorer?path=${encodeURIComponent(disk.mount_point)}`)
                      }
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      Browse in Explorer
                    </Button>
                  </div>
                </div>

                <div
                  role="progressbar"
                  aria-label={`Disk usage for ${disk.mount_point}`}
                  aria-valuenow={percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-2 w-full overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className={cn("h-full rounded-full transition-all duration-500", getUsageBarClass(percent))}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
