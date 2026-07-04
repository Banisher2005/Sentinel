import { Routes, Route } from "react-router-dom";
import { Shell } from "@/components/layout/Shell";
import { Dashboard } from "@/pages/Dashboard";
import { InstalledApps } from "@/pages/InstalledApps";
import { Leftovers } from "@/pages/Leftovers";
import { Startup } from "@/pages/Startup";

export default function App() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/apps" element={<InstalledApps />} />
        <Route path="/leftovers" element={<Leftovers />} />
        <Route path="/startup" element={<Startup />} />
      </Routes>
    </Shell>
  );
}
