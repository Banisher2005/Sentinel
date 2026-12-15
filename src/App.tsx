import { Routes, Route } from "react-router-dom";
import { Shell } from "@/components/layout/Shell";
import { Dashboard } from "@/pages/Dashboard";
import { InstalledApps } from "@/pages/InstalledApps";
import { Explorer } from "@/pages/Explorer";
import { Leftovers } from "@/pages/Leftovers";
import { Registry } from "@/pages/Registry";
import { Startup } from "@/pages/Startup";
import { SafetyLogs } from "@/pages/SafetyLogs";

export default function App() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/apps" element={<InstalledApps />} />
        <Route path="/explorer" element={<Explorer />} />
        <Route path="/leftovers" element={<Leftovers />} />
        <Route path="/registry" element={<Registry />} />
        <Route path="/startup" element={<Startup />} />
        <Route path="/safety" element={<SafetyLogs />} />
      </Routes>
    </Shell>
  );
}
