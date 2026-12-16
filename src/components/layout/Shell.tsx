import { useRef, type PropsWithChildren } from "react";
import { MotionConfig } from "framer-motion";
import { ScrollContainerContext } from "@/components/ui/code-mark";
import { ScrollProgressRail } from "@/components/ui/motion-primitives";
import { Sidebar } from "./Sidebar";

export function Shell({ children }: PropsWithChildren) {
  const mainRef = useRef<HTMLElement>(null);

  return (
    <MotionConfig reducedMotion="user">
      <div className="relative flex h-svh min-h-svh w-full overflow-hidden bg-background/80 text-foreground">
        {/* Ambient Obsidian Atlas canvas layer (subtle warm amber accents + coordinate dots, zero gradients) */}
        <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
          <div className="absolute -left-24 -top-24 h-96 w-96 rounded-full bg-primary/[0.06] blur-3xl" />
          <div className="absolute -bottom-28 right-10 h-96 w-96 rounded-full bg-primary/[0.04] blur-3xl" />
          <div className="absolute left-1/3 top-1/3 h-72 w-72 rounded-full bg-primary/[0.03] blur-3xl" />
          <svg
            className="h-full w-full opacity-[0.05] dark:opacity-[0.07]"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <pattern
                id="frost-atlas-dots"
                width="28"
                height="28"
                patternUnits="userSpaceOnUse"
              >
                <circle cx="2" cy="2" r="1.15" fill="hsl(var(--primary))" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill="url(#frost-atlas-dots)" />
          </svg>
        </div>

        <Sidebar />
        <main
          ref={mainRef}
          className="no-scrollbar relative z-10 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          <ScrollContainerContext.Provider value={mainRef}>
            <ScrollProgressRail />
            <div className="mx-auto min-w-0 max-w-7xl px-6 py-5 sm:px-8">
              {children}
            </div>
          </ScrollContainerContext.Provider>
        </main>
      </div>
    </MotionConfig>
  );
}
