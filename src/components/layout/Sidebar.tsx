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
import { NerdModeToggle } from "@/components/ui/nerd-toggle";
import { useNerdMode } from "@/lib/nerd-mode";
import { cn } from "@/lib/utils";

interface NavItem {
  label: string;
  simpleLabel?: string;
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
      { label: "Registry", simpleLabel: "Settings Repair", path: "/registry", icon: BookMarked },
      { label: "Startup", simpleLabel: "Sign-In Apps", path: "/startup", icon: Rocket },
      { label: "Safety & Logs", simpleLabel: "Backups & Safety", path: "/safety", icon: ShieldCheck },
    ],
  },
];

const FOCUS_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function getInitialDarkMode(): boolean {
  if (typeof window === "undefined") return true;
  const saved = window.localStorage.getItem("sentinel-theme");
  if (saved === "light") return false;
  return true;
}

export function Sidebar() {
  const [isDark, setIsDark] = useState<boolean>(getInitialDarkMode);
  const [iconError, setIconError] = useState(false);
  const { nerdMode } = useNerdMode();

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
    <aside className="glass-strong flex h-full w-64 shrink-0 flex-col border-r border-border/40 py-4">
      <div className="mb-5 flex items-center gap-2.5 px-5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-primary/25 bg-card/85 shadow-frost-sm">
          {!iconError ? (
            <img
              src="/sentinel-icon.png"
              alt="Sentinel"
              width={32}
              height={32}
              onError={() => setIconError(true)}
              className="h-full w-full object-cover"
            />
          ) : (
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-4 w-4 text-primary"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 2.5 19.5 5.8v5.7c0 4.8-3.2 9-7.5 10-4.3-1-7.5-5.2-7.5-10V5.8L12 2.5Z" />
              <path d="m9.5 12.2 1.8 1.8 3.7-4" />
            </svg>
          )}
        </div>
        <div className="min-w-0">
          <p
            translate="no"
            className="font-display text-sm font-semibold leading-none tracking-tight text-foreground"
          >
            Sentinel
          </p>
          <p className="mt-1 text-xs font-normal leading-none text-muted-foreground">
            Windows System Utility
          </p>
        </div>
      </div>

      <nav
        aria-label="Primary navigation"
        className="no-scrollbar flex-1 space-y-5 overflow-y-auto px-3"
      >
        {NAV_GROUPS.map((group) => (
          <div key={group.title}>
            <p className="mb-1.5 px-2.5 text-xs font-medium text-muted-foreground">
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
                        "flex items-center gap-3 whitespace-nowrap rounded-lg border px-2.5 py-2 text-sm transition-[background-color,color,border-color,box-shadow] duration-150",
                        FOCUS_RING_CLASS,
                        isActive
                          ? "border-primary/25 bg-primary/[0.12] font-medium text-primary shadow-frost-sm"
                          : "border-transparent font-normal text-foreground/80 hover:bg-secondary/75 hover:text-foreground"
                      )
                    }
                  >
                    <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      {nerdMode ? item.label : (item.simpleLabel ?? item.label)}
                    </span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="mt-auto space-y-2 px-3 pt-3">
        <NerdModeToggle className="w-full justify-between px-2.5 py-2" />
        <div
          aria-label="Safety Guardrails Active"
          className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-border/45 bg-secondary/40 px-2.5 py-2 text-xs font-medium text-muted-foreground"
        >
          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full bg-success"
          />
          <Lock className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
          <span className="truncate">Safety Guardrails Active</span>
        </div>
        <button
          type="button"
          onClick={() => setIsDark((prev) => !prev)}
          aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
          className={cn(
            "flex w-full shrink-0 items-center justify-between whitespace-nowrap rounded-lg border border-border/45 bg-secondary/45 px-2.5 py-2 text-xs font-medium text-muted-foreground transition-[background-color,color,border-color] duration-150 hover:border-primary/25 hover:bg-secondary/80 hover:text-foreground",
            FOCUS_RING_CLASS
          )}
        >
          <span className="flex items-center gap-2 whitespace-nowrap">
            {isDark ? (
              <Moon className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <Sun className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            )}
            <span>{isDark ? "Dark Theme" : "Light Theme"}</span>
          </span>
          <span className="shrink-0 text-xs font-normal text-muted-foreground">
            Switch
          </span>
        </button>
      </div>
    </aside>
  );
}
