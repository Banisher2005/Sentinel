import { useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { Cpu, MemoryStick, HardDrive, ShieldCheck, AlertCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { commands } from "@/lib/tauri";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(" ");
}

function ScoreRing({ score }: { score: number }) {
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (score / 100) * circumference;
  const color =
    score >= 80 ? "hsl(var(--success))" : score >= 50 ? "hsl(var(--warning))" : "hsl(var(--destructive))";

  return (
    <div className="relative flex h-36 w-36 items-center justify-center">
      <svg className="h-36 w-36 -rotate-90" viewBox="0 0 120 120">
        <circle cx="60" cy="60" r={radius} fill="none" stroke="hsl(var(--muted))" strokeWidth="10" />
        <motion.circle
          cx="60"
          cy="60"
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 1, ease: "easeOut" }}
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span className="text-3xl font-semibold">{score}</span>
        <span className="text-xs text-muted-foreground">Health</span>
      </div>
    </div>
  );
}

function MetricCard({
  icon: Icon,
  label,
  value,
  sub,
}: {
  icon: typeof Cpu;
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Card className="glass">
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle>{label}</CardTitle>
        <Icon className="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-semibold">{value}</div>
        {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  );
}

export function Dashboard() {
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["dashboard-summary"],
    queryFn: commands.getDashboardSummary,
    refetchInterval: 5_000,
  });

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
        Scanning system…
      </div>
    );
  }

  if (isError || !data) {
    return (
      <Card className="border-destructive/40">
        <CardContent className="flex items-center gap-3 py-6">
          <AlertCircle className="h-5 w-5 text-destructive" />
          <div>
            <p className="text-sm font-medium">Failed to load system metrics</p>
            <p className="text-xs text-muted-foreground">
              {error instanceof Error ? error.message : "Unknown error"}
            </p>
          </div>
          <button
            onClick={() => refetch()}
            className="ml-auto rounded-md border border-input px-3 py-1.5 text-xs hover:bg-accent"
          >
            Retry
          </button>
        </CardContent>
      </Card>
    );
  }

  const { metrics, health } = data;
  const primaryDisk = metrics.disks[0];
  const diskUsedBytes = primaryDisk ? primaryDisk.total_bytes - primaryDisk.available_bytes : 0;
  const diskUsedPercent = primaryDisk && primaryDisk.total_bytes > 0
    ? Math.round((diskUsedBytes / primaryDisk.total_bytes) * 100)
    : 0;
  const memUsedPercent = metrics.total_memory_bytes > 0
    ? Math.round((metrics.used_memory_bytes / metrics.total_memory_bytes) * 100)
    : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          {metrics.host_name} · {metrics.os_name} {metrics.os_version} · uptime {formatUptime(metrics.uptime_seconds)}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
        <Card className="glass flex flex-col items-center justify-center py-6 lg:col-span-1">
          <ScoreRing score={health.overall_score} />
          <p className="mt-3 text-center text-xs text-muted-foreground">
            System Health Score
          </p>
        </Card>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:col-span-3 lg:grid-cols-3">
          <MetricCard
            icon={Cpu}
            label="CPU Usage"
            value={`${metrics.cpu_usage_percent.toFixed(1)}%`}
            sub={`${metrics.cpu_brand} · ${metrics.cpu_core_count} cores`}
          />
          <MetricCard
            icon={MemoryStick}
            label="RAM Usage"
            value={`${memUsedPercent}%`}
            sub={`${formatBytes(metrics.used_memory_bytes)} / ${formatBytes(metrics.total_memory_bytes)}`}
          />
          <MetricCard
            icon={HardDrive}
            label="Storage"
            value={primaryDisk ? `${diskUsedPercent}%` : "N/A"}
            sub={
              primaryDisk
                ? `${formatBytes(diskUsedBytes)} / ${formatBytes(primaryDisk.total_bytes)} on ${primaryDisk.mount_point}`
                : "No disks detected"
            }
          />
          <MetricCard icon={ShieldCheck} label="Installed Programs" value={String(data.installed_app_count)} sub="Run a scan to populate" />
          <MetricCard icon={ShieldCheck} label="Startup Apps" value={String(data.startup_item_count)} sub="Run a scan to populate" />
          <MetricCard icon={ShieldCheck} label="Registry Issues" value={String(data.registry_issue_count)} sub="Run a scan to populate" />
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Disks</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {metrics.disks.length === 0 && (
            <p className="text-sm text-muted-foreground">No disks detected.</p>
          )}
          {metrics.disks.map((disk) => {
            const used = disk.total_bytes - disk.available_bytes;
            const percent = disk.total_bytes > 0 ? Math.round((used / disk.total_bytes) * 100) : 0;
            return (
              <div key={disk.mount_point}>
                <div className="mb-1 flex items-center justify-between text-sm">
                  <span className="font-medium">
                    {disk.mount_point} {disk.volume_name && `(${disk.volume_name})`}
                  </span>
                  <span className="text-muted-foreground">
                    {formatBytes(used)} / {formatBytes(disk.total_bytes)} · {disk.file_system}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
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
