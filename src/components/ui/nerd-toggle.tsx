import { Cpu, Sparkles } from "lucide-react";
import { useNerdMode } from "@/lib/nerd-mode";
import { cn } from "@/lib/utils";

export function NerdModeToggle({ className }: { className?: string }) {
  const { nerdMode, toggleNerdMode } = useNerdMode();

  return (
    <button
      type="button"
      role="switch"
      aria-checked={nerdMode}
      onClick={toggleNerdMode}
      title={
        nerdMode
          ? "Showing full technical registry paths, raw types, and system labels. Click for plain English."
          : "Showing plain-English explanations. Click 'For Nerds' for raw technical terms."
      }
      className={cn(
        "inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        nerdMode
          ? "bg-primary text-primary-foreground shadow-color-primary"
          : "frost-panel text-foreground hover:bg-secondary/80",
        className
      )}
    >
      {nerdMode ? (
        <Cpu className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
      )}
      <span>For Nerds</span>
      <span
        className={cn(
          "rounded-full px-1.5 py-0.5 text-xs font-semibold leading-none",
          nerdMode ? "bg-primary-foreground/20 text-primary-foreground" : "bg-primary/15 text-primary"
        )}
      >
        {nerdMode ? "ON" : "OFF"}
      </span>
    </button>
  );
}
