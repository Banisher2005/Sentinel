import { useRef, type PropsWithChildren } from "react";
import { MotionConfig } from "framer-motion";
import { ScrollContainerContext } from "@/components/ui/code-mark";
import { Sidebar } from "./Sidebar";

export function Shell({ children }: PropsWithChildren) {
  const mainRef = useRef<HTMLElement>(null);

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex h-svh min-h-svh w-full overflow-hidden bg-background text-foreground">
        <Sidebar />
        <main
          ref={mainRef}
          className="no-scrollbar min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          <ScrollContainerContext.Provider value={mainRef}>
            <div className="mx-auto min-w-0 max-w-7xl px-6 py-5 sm:px-8">
              {children}
            </div>
          </ScrollContainerContext.Provider>
        </main>
      </div>
    </MotionConfig>
  );
}
