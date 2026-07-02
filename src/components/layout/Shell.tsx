import type { PropsWithChildren } from "react";
import { Sidebar } from "./Sidebar";

export function Shell({ children }: PropsWithChildren) {
  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background">
      <Sidebar />
      <main className="no-scrollbar flex-1 overflow-y-auto">
        <div className="mx-auto max-w-7xl px-8 py-6">{children}</div>
      </main>
    </div>
  );
}
