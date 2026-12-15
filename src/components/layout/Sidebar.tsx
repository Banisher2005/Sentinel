import { useEffect, useState } from "react";
import {
  LayoutDashboard,
  AppWindow,
  FolderSearch,
  Trash2,
  BookMarked,
  Rocket,
  ShieldCheck,
  Sun,
  Moon,
  Lock,
  type LucideIcon,
} from "lucide-react";
import { NavLink } from "react-router-dom";
import { cn } from "@/lib/utils";

interface NavItem {
  label: string;
  path: string;
  icon: LucideIcon;
  hint?: string;
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    title: "Overview",
    items: [{ label: "Dashboard", path: "/", icon: LayoutDashboard }],
  },
  {
    title: "Discovery & Cleanup",
    items: [
      { label: "Installed Apps", path: "/apps", icon: AppWindow },
      { label: "Explorer & Cleaner", path: "/explorer", icon: FolderSearch },
      { label: "Leftovers", path: "/leftovers", icon: Trash2 },
    ],
  },
  {
    title: "System & Integrity",
    items: [
      { label: "Registry", path: "/registry", icon: BookMarked },
      { label: "Startup", path: "/startup", icon: Rocket },
      { label: "Safety & Logs", path: "/safety", icon: ShieldCheck },
    ],
  },
];

function getInitialDarkMode(): boolean {
  if (typeof window === "undefined") return true;
  const saved = window.localStorage.getItem("sentinel-theme");
  if (saved === "light") return false;
  return true;
}

export function Sidebar() {
  const [isDark, setIsDark] = useState<boolean>(getInitialDarkMode);

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add("dark");
      window.localStorage.setItem("sentinel-theme", "dark");
    } else {
      root.classList.remove("dark");
      window.localStorage.setItem("sentinel-theme", "light");
    }
  }, [isDark]);

  return (
    <aside className="glass-strong flex h-full w-64 shrink-0 flex-col border-r border-border/60 py-4">
      <div className="mb-5 flex items-center gap-2.5 px-5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 text-primary ring-1 ring-primary/30">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <div>
          <p className="text-sm font-semibold tracking-tight leading-none">Sentinel</p>
          <p className="mt-1 text-[11px] leading-none text-muted-foreground">
            Windows System Utility
          </p>
        </div>
      </div>

      <nav className="no-scrollbar flex-1 space-y-5 overflow-y-auto px-3">
        {NAV_GROUPS.map((group) => (
          <div key={group.title}>
            <p className="mb-1.5 px-2.5 text-[11px] font-medium text-muted-foreground">
              {group.title}
            </p>
            <ul className="space-y-0.5">
              {group.items.map((item) => (
                <li key={item.path}>
                  <NavLink
                    to={item.path}
                    end={item.path === "/"}
                    className={({ isActive }) =>
                      cn(
                        "flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm transition-colors",
                        isActive
                          ? "bg-primary/12 text-primary font-medium ring-1 ring-primary/20"
                          : "text-foreground/80 hover:bg-secondary/80 hover:text-foreground"
                      )
                    }
                  >
                    <item.icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="mt-auto space-y-2 border-t border-border/60 px-3 pt-3">
        <NavLink
          to="/safety"
          className="flex items-center gap-2 rounded-lg border border-border/60 bg-secondary/40 px-2.5 py-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <Lock className="h-3.5 w-3.5 shrink-0 text-success" />
          <span className="truncate">Safety Guardrails Active</span>
        </NavLink>
        <button
          type="button"
          onClick={() => setIsDark((prev) => !prev)}
          aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
          className="flex w-full items-center justify-between rounded-lg border border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <span className="flex items-center gap-2">
            {isDark ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
            {isDark ? "Dark Theme" : "Light Theme"}
          </span>
          <span className="text-[11px] opacity-75">Switch</span>
        </button>
      </div>
    </aside>
  );
}
