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
  Sparkles,
  Trash2,
  Vault,
  type LucideIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CodeMark, FadeGroup, ScrollGlassHeader } from "@/components/ui/code-mark";
import {
  AnimatedCounter,
  ScrollReveal,
  SpotlightBentoCard,
} from "@/components/ui/motion-primitives";
import { NerdModeToggle } from "@/components/ui/nerd-toggle";
import { useNerdMode } from "@/lib/nerd-mode";
import { commands } from "@/lib/tauri";
import { cn, formatBytes, formatUptime } from "@/lib/utils";

interface StatusTone {
  label: string;
  badgeClass: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function getScoreTone(score: number): StatusTone {
  if (score >= 80) {
    return {
      label: "Optimal",
      badgeClass: "bg-success/15 text-success shadow-color-success",
    };
  }
  if (score >= 50) {
    return {
      label: "Fair",
      badgeClass: "bg-warning/15 text-warning shadow-color-warning",
    };
  }
  return {
    label: "Action required",
    badgeClass: "bg-destructive/15 text-destructive shadow-color-destructive",
  };
}

function getUsageStatusBadge(percent: number): StatusTone | null {
  if (percent >= 90) {
    return {
      label: "Action required",
      badgeClass: "bg-destructive/15 text-destructive shadow-color-destructive",
    };
  }
  if (percent >= 75) {
    return {
      label: "High load",
      badgeClass: "bg-warning/15 text-warning shadow-color-warning",
    };
  }
  return null;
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

  return (
    <div className="relative flex h-36 w-36 shrink-0 items-center justify-center">
      <svg className="h-36 w-36 -rotate-90" viewBox="0 0 120 120" aria-hidden="true">
        <circle
          cx="60"
          cy="60"
          r={radius}
          fill="none"
          stroke="hsl(var(--muted))"
          strokeWidth="10"
        />
        <motion.circle
          cx="60"
          cy="60"
          r={radius}
          fill="none"
          stroke="hsl(var(--primary))"
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 0.8, ease: "easeOut" }}
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <AnimatedCounter value={clamped} className="num-hero text-3xl text-foreground" />
        <span className="text-xs font-medium text-muted-foreground">Health</span>
      </div>
    </div>
  );
}

function HealthBreakdownBar({ label, score }: { label: string; score: number }) {
  const clamped = clampPercent(score);

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="truncate font-medium text-foreground/90">{label}</span>
        <AnimatedCounter value={clamped} suffix="%" className="num-hero shrink-0 text-primary" />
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
          className="h-full rounded-full bg-primary transition-all duration-500"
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
  delay = 0,
}: {
  icon: LucideIcon;
  label: string;
  value: React.ReactNode;
  sub: React.ReactNode;
  percent?: number;
  delay?: number;
}) {
  const clamped = percent !== undefined ? clampPercent(percent) : undefined;
  const usageBadge = clamped !== undefined ? getUsageStatusBadge(clamped) : null;

  return (
    <SpotlightBentoCard delay={delay} className="min-w-0">
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="min-w-0 truncate text-xs font-medium text-muted-foreground">
          {label}
        </CardTitle>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
          <Icon className="h-4 w-4" />
        </div>
      </CardHeader>
      <CardContent className="min-w-0 space-y-2.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="num-hero text-2xl text-foreground">{value}</span>
          {usageBadge ? (
            <span
              className={cn(
                "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium",
                usageBadge.badgeClass
              )}
            >
              {usageBadge.label}
            </span>
          ) : null}
        </div>
        {clamped !== undefined && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-500"
              style={{ width: `${clamped}%` }}
            />
          </div>
        )}
        <div className="min-w-0 text-xs font-normal text-muted-foreground">{sub}</div>
      </CardContent>
    </SpotlightBentoCard>
  );
}

function InventoryCard({
  icon: Icon,
  label,
  value,
  sub,
  statusLabel,
  statusTone = "neutral",
  delay = 0,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  value: number;
  sub: string;
  statusLabel?: string;
  statusTone?: "neutral" | "warning" | "safe";
  delay?: number;
  onClick: () => void;
}) {
  const statusBadgeClass =
    statusTone === "warning"
      ? "bg-warning/15 text-warning shadow-color-warning"
      : statusTone === "safe"
        ? "bg-success/15 text-success shadow-color-success"
        : "bg-primary/15 text-primary shadow-color-primary";

  return (
    <SpotlightBentoCard delay={delay} className="min-w-0">
      <button
        type="button"
        onClick={onClick}
        className="group flex h-full w-full min-w-0 shrink-0 flex-col justify-between whitespace-nowrap rounded-xl p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
            <Icon className="h-4 w-4" />
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            {statusLabel ? (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium",
                  statusBadgeClass
                )}
              >
                {statusLabel}
              </span>
            ) : null}
            <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-primary" />
          </div>
        </div>
        <div className="mt-3 w-full min-w-0">
          <p className="truncate text-xs font-medium text-muted-foreground">{label}</p>
          <AnimatedCounter
            value={value}
            className="num-hero mt-1 block text-2xl text-foreground"
          />
          <p className="mt-1 truncate text-xs font-normal text-muted-foreground" title={sub}>
            {sub}
          </p>
        </div>
      </button>
    </SpotlightBentoCard>
  );
}

export function Dashboard() {
  const navigate = useNavigate();
  const { nerdMode } = useNerdMode();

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
      <Card className="frost-panel border-destructive/40">
        <CardContent className="flex flex-wrap items-center gap-3 py-6">
          <AlertCircle className="h-5 w-5 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-foreground">Failed to load system metrics</p>
            <p className="text-xs font-normal text-muted-foreground">
              {error instanceof Error ? error.message : "Unknown error"}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => refetch()}
            className="ml-auto shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
          >
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { metrics, health } = data;
  const primaryDisk = metrics.disks[0];
  const diskUsedBytes = primaryDisk
    ? Math.max(0, primaryDisk.total_bytes - primaryDisk.available_bytes)
    : 0;
  const diskUsedPercent =
    primaryDisk && primaryDisk.total_bytes > 0
      ? Math.round((diskUsedBytes / primaryDisk.total_bytes) * 100)
      : 0;
  const memUsedPercent =
    metrics.total_memory_bytes > 0
      ? Math.round((metrics.used_memory_bytes / metrics.total_memory_bytes) * 100)
      : 0;

  const overallTone = getScoreTone(health.overall_score);
  const hasUrgentFindings =
    data.leftover_item_count > 0 || data.registry_issue_count > 0 || health.overall_score < 50;

  const urgentHeaderCopy = hasUrgentFindings
    ? `Action required: ${data.leftover_item_count} leftovers (${formatBytes(data.reclaimable_bytes)}) and ${data.registry_issue_count} registry issues — Reclaim now or protect system first.`
    : "System clear — Protect system first with restore checkpoints before deep cleanup.";

  const healthBreakdown = [
    { label: "Storage", score: health.storage_score },
    { label: "Memory", score: health.memory_score },
    { label: "Startup Load", score: health.startup_score },
    { label: "System Hygiene", score: health.privacy_score },
  ];

  return (
    <div className="min-w-0 space-y-6">
      <ScrollGlassHeader
        title="Dashboard"
        tag={
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full bg-primary",
                isFetching && "animate-pulse"
              )}
            />
            Live · 5s
          </span>
        }
        description={
          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <CodeMark>{metrics.host_name}</CodeMark>
            <span>
              {metrics.os_name} {metrics.os_version}
            </span>
            {nerdMode && (
              <>
                <span>·</span>
                <CodeMark>{metrics.kernel_version}</CodeMark>
              </>
            )}
            <span>·</span>
            <span className="tabular-nums">uptime {formatUptime(metrics.uptime_seconds)}</span>
            <span>·</span>
            <span className="tabular-nums">{formatScanTimestamp(data.last_scan_at)}</span>
          </span>
        }
        urgentCopy={urgentHeaderCopy}
        actions={
          <>
            <NerdModeToggle />
            <Button
              variant="outline"
              size="sm"
              className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => refetch()}
              disabled={isFetching}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
              Refresh
            </Button>
            <Button
              size="sm"
              className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => navigate("/explorer?tab=cleanup")}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Explore &amp; Clean
            </Button>
          </>
        }
      />

      <FadeGroup className="space-y-6">
        <ScrollReveal delay={0}>
          <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-12">
            <SpotlightBentoCard delay={0} className="min-w-0 xl:col-span-5">
              <CardContent className="flex min-w-0 flex-col items-center gap-6 p-5 sm:flex-row">
                <div className="flex shrink-0 flex-col items-center">
                  <ScoreRing score={health.overall_score} />
                  <span
                    className={cn(
                      "mt-2 inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
                      overallTone.badgeClass
                    )}
                  >
                    {overallTone.label}
                  </span>
                </div>

                <div className="w-full min-w-0 flex-1 space-y-3">
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Health Breakdown
                    </p>
                    <span className="num-hero shrink-0 text-xs text-muted-foreground">
                      <AnimatedCounter
                        value={data.running_service_count}
                        className="text-foreground"
                      />{" "}
                      services active
                    </span>
                  </div>
                  {healthBreakdown.map((metric) => (
                    <HealthBreakdownBar
                      key={metric.label}
                      label={metric.label}
                      score={metric.score}
                    />
                  ))}
                </div>
              </CardContent>
            </SpotlightBentoCard>

            <div className="flex min-w-0 flex-col gap-3 xl:col-span-7">
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-3">
                <TelemetryCard
                  icon={Cpu}
                  label="CPU Usage"
                  delay={0.05}
                  value={
                    <AnimatedCounter
                      value={metrics.cpu_usage_percent}
                      decimals={1}
                      suffix="%"
                      className="num-hero text-2xl text-foreground"
                    />
                  }
                  percent={metrics.cpu_usage_percent}
                  sub={
                    <span
                      className="block truncate"
                      title={`${metrics.cpu_brand} · ${metrics.cpu_core_count} cores`}
                    >
                      {metrics.cpu_brand} · {metrics.cpu_core_count} cores
                    </span>
                  }
                />
                <TelemetryCard
                  icon={MemoryStick}
                  label="RAM Usage"
                  delay={0.1}
                  value={
                    <AnimatedCounter
                      value={memUsedPercent}
                      suffix="%"
                      className="num-hero text-2xl text-foreground"
                    />
                  }
                  percent={memUsedPercent}
                  sub={
                    <span className="block truncate tabular-nums">
                      {formatBytes(metrics.used_memory_bytes)} /{" "}
                      {formatBytes(metrics.total_memory_bytes)}
                      {nerdMode &&
                        ` · swap ${formatBytes(metrics.used_swap_bytes)}`}
                    </span>
                  }
                />
                <TelemetryCard
                  icon={HardDrive}
                  label="Primary Storage"
                  delay={0.15}
                  value={
                    primaryDisk ? (
                      <AnimatedCounter
                        value={diskUsedPercent}
                        suffix="%"
                        className="num-hero text-2xl text-foreground"
                      />
                    ) : (
                      "N/A"
                    )
                  }
                  percent={primaryDisk ? diskUsedPercent : undefined}
                  sub={
                    primaryDisk ? (
                      <span className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="tabular-nums">
                          {formatBytes(diskUsedBytes)} / {formatBytes(primaryDisk.total_bytes)} on
                        </span>
                        <CodeMark>{primaryDisk.mount_point}</CodeMark>
                      </span>
                    ) : (
                      <span>No disks detected</span>
                    )
                  }
                />
              </div>

              <SpotlightBentoCard delay={0.15} className="min-w-0">
                <CardContent className="flex min-w-0 flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3.5">
                    <div className="w-28 shrink-0 overflow-hidden rounded-lg border border-primary/25 bg-card shadow-color-primary">
                      <img
                        src="/sentinel-preview.svg"
                        alt="Sentinel system preview"
                        className="aspect-[1200/630] w-full object-cover"
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          System Guard Summary
                        </span>
                        <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                          Unified Guard
                        </span>
                      </div>
                      <p className="text-xs font-normal text-muted-foreground">
                        <AnimatedCounter
                          value={data.installed_app_count}
                          className="num-hero text-foreground"
                        />{" "}
                        apps ·{" "}
                        <AnimatedCounter
                          value={data.startup_item_count}
                          className="num-hero text-foreground"
                        />{" "}
                        startup ·{" "}
                        <AnimatedCounter
                          value={data.reclaimable_bytes}
                          format={formatBytes}
                          className="num-hero text-foreground"
                        />{" "}
                        reclaimable
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border/60 bg-secondary/50 px-2.5 py-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-success" />
                      <AnimatedCounter
                        value={data.backup_count}
                        className="num-hero text-foreground"
                      />{" "}
                      backups ready
                    </span>
                  </div>
                </CardContent>
              </SpotlightBentoCard>
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal delay={0.05}>
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <InventoryCard
              icon={AppWindow}
              label="Installed Programs"
              value={data.installed_app_count}
              sub={nerdMode ? "Registry, MSI, Store & WinGet" : "Manage apps & uninstall"}
              delay={0}
              onClick={() => navigate("/apps")}
            />
            <InventoryCard
              icon={Rocket}
              label="Startup Apps"
              value={data.startup_item_count}
              sub={nerdMode ? "Run keys, tasks & services" : "Inspect boot entries"}
              delay={0.05}
              onClick={() => navigate("/startup")}
            />
            <InventoryCard
              icon={Trash2}
              label="Leftovers & Reclaimable Space"
              value={data.leftover_item_count}
              sub={`${formatBytes(data.reclaimable_bytes)} reclaimable`}
              statusLabel={data.leftover_item_count > 0 ? "Reclaim now" : "Clear"}
              statusTone={data.leftover_item_count > 0 ? "warning" : "safe"}
              delay={0.1}
              onClick={() => navigate("/leftovers")}
            />
            <InventoryCard
              icon={BookMarked}
              label="Registry Issues"
              value={data.registry_issue_count}
              sub={nerdMode ? "Orphaned HKLM / HKCU keys" : "Inspect & safely repair"}
              statusLabel={data.registry_issue_count > 0 ? "Action required" : "Clear"}
              statusTone={data.registry_issue_count > 0 ? "warning" : "safe"}
              delay={0.15}
              onClick={() => navigate("/registry")}
            />
            <InventoryCard
              icon={Vault}
              label="Safety Backups"
              value={data.backup_count}
              sub={`${data.action_log_count} audit log events`}
              statusLabel={data.backup_count > 0 ? "Protected" : "Create backup"}
              statusTone={data.backup_count > 0 ? "safe" : "warning"}
              delay={0.15}
              onClick={() => navigate("/safety")}
            />
          </div>
        </ScrollReveal>

        <ScrollReveal delay={0.1}>
          <SpotlightBentoCard delay={0.1} className="min-w-0">
            <CardHeader className="flex-row items-center justify-between gap-3 space-y-0 pb-3">
              <div className="min-w-0">
                <CardTitle className="text-base font-semibold text-foreground">
                  Disks Breakdown
                </CardTitle>
                <p className="text-xs font-normal text-muted-foreground">
                  <AnimatedCounter
                    value={metrics.disks.length}
                    className="num-hero text-foreground"
                  />{" "}
                  {metrics.disks.length === 1 ? "volume" : "volumes"} detected
                </p>
              </div>
            </CardHeader>
            <CardContent className="min-w-0 space-y-3">
              {metrics.disks.length === 0 && (
                <p className="py-4 text-center text-sm font-normal text-muted-foreground">
                  No disks detected.
                </p>
              )}
              {metrics.disks.map((disk) => {
                const used = Math.max(0, disk.total_bytes - disk.available_bytes);
                const percent =
                  disk.total_bytes > 0 ? Math.round((used / disk.total_bytes) * 100) : 0;
                const diskBadge = getUsageStatusBadge(percent);

                return (
                  <div
                    key={disk.mount_point}
                    className="frost-panel min-w-0 space-y-2.5 rounded-xl p-3.5"
                  >
                    <div className="flex min-w-0 flex-col justify-between gap-3 sm:flex-row sm:items-center">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <CodeMark>{disk.mount_point}</CodeMark>
                        {disk.volume_name && (
                          <span className="truncate text-sm font-semibold text-foreground">
                            {disk.volume_name}
                          </span>
                        )}
                        <CodeMark>{disk.file_system || "Unknown FS"}</CodeMark>
                        {disk.is_removable && (
                          <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-medium text-primary shadow-color-primary">
                            Removable
                          </span>
                        )}
                        {diskBadge && (
                          <span
                            className={cn(
                              "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
                              diskBadge.badgeClass
                            )}
                          >
                            {diskBadge.label}
                          </span>
                        )}
                      </div>

                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <div className="text-xs font-normal text-muted-foreground tabular-nums">
                          <span className="font-medium text-foreground">
                            {formatBytes(disk.available_bytes)} free
                          </span>{" "}
                          · {formatBytes(used)} / {formatBytes(disk.total_bytes)} (
                          <AnimatedCounter
                            value={percent}
                            suffix="%"
                            className="num-hero text-foreground"
                          />
                          )
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          className="shrink-0 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring"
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
                        className="h-full rounded-full bg-primary transition-all duration-500"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </SpotlightBentoCard>
        </ScrollReveal>
      </FadeGroup>
    </div>
  );
}
