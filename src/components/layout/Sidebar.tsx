import {
  LayoutDashboard,
  AppWindow,
  Store,
  PackageOpen,
  Rocket,
  Cog,
  HardDriveDownload,
  CalendarClock,
  BookMarked,
  Trash2,
  PackageMinus,
  Sparkles,
  Code2,
  Gamepad2,
  Globe,
  PieChart,
  FileWarning,
  ShieldCheck,
  Lock,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { NavLink } from "react-router-dom";
import { cn } from "@/lib/utils";

interface NavItem {
  label: string;
  path: string;
  icon: LucideIcon;
  /** Set to true only once the route and its backend commands are fully implemented. */
  implemented: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { label: "Dashboard", path: "/", icon: LayoutDashboard, implemented: true },
  { label: "Installed Apps", path: "/apps", icon: AppWindow, implemented: false },
  { label: "Microsoft Store Apps", path: "/store-apps", icon: Store, implemented: false },
  { label: "Portable Apps", path: "/portable-apps", icon: PackageOpen, implemented: false },
  { label: "Startup", path: "/startup", icon: Rocket, implemented: false },
  { label: "Services", path: "/services", icon: Cog, implemented: false },
  { label: "Drivers", path: "/drivers", icon: HardDriveDownload, implemented: false },
  { label: "Scheduled Tasks", path: "/tasks", icon: CalendarClock, implemented: false },
  { label: "Registry", path: "/registry", icon: BookMarked, implemented: false },
  { label: "Leftovers", path: "/leftovers", icon: Trash2, implemented: false },
  { label: "Bloatware", path: "/bloatware", icon: PackageMinus, implemented: false },
  { label: "Junk Cleaner", path: "/junk", icon: Sparkles, implemented: false },
  { label: "Developer Cleanup", path: "/dev-cleanup", icon: Code2, implemented: false },
  { label: "Gaming Cleanup", path: "/gaming-cleanup", icon: Gamepad2, implemented: false },
  { label: "Browser Cleanup", path: "/browser-cleanup", icon: Globe, implemented: false },
  { label: "Large Files", path: "/large-files", icon: FileWarning, implemented: false },
  { label: "Disk Usage", path: "/disk-usage", icon: PieChart, implemented: false },
  { label: "Health", path: "/health", icon: ShieldCheck, implemented: false },
  { label: "Privacy", path: "/privacy", icon: Lock, implemented: false },
  { label: "Settings", path: "/settings", icon: Settings, implemented: false },
];

export function Sidebar() {
  return (
    <aside className="glass-strong flex h-full w-64 flex-col border-r border-border/60 py-4">
      <div className="mb-4 flex items-center gap-2 px-5">
        <ShieldCheck className="h-6 w-6 text-primary" />
        <div>
          <p className="text-sm font-semibold leading-none">Sentinel</p>
          <p className="mt-1 text-[11px] leading-none text-muted-foreground">
            Know everything installed on your PC.
          </p>
        </div>
      </div>

      <nav className="no-scrollbar flex-1 overflow-y-auto px-2">
        <ul className="space-y-0.5">
          {NAV_ITEMS.map((item) => (
            <li key={item.path}>
              {item.implemented ? (
                <NavLink
                  to={item.path}
                  end={item.path === "/"}
                  className={({ isActive }) =>
                    cn(
                      "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors",
                      isActive
                        ? "bg-primary/10 text-primary font-medium"
                        : "text-foreground/80 hover:bg-secondary hover:text-foreground"
                    )
                  }
                >
                  <item.icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </NavLink>
              ) : (
                <div
                  title="Not implemented yet — under active development"
                  className="flex cursor-not-allowed items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground/50"
                >
                  <item.icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                  <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
                    soon
                  </span>
                </div>
              )}
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}
