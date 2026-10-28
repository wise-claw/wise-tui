/** Development-only IPC transport adapter. All group state and mutations come from the real Rust/SQLite fixture. */
import "../../src/components/CockpitSurface/index.css";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { CollabGroupsHubSection } from "../../src/components/Collaboration/groups/CollabGroupsHubSection";
import { AgentSidebarAcceptance } from "./agent-sidebar";
const bridge = new URLSearchParams(location.search).get("bridge");
if (!bridge || !/^http:\/\/127\.0\.0\.1:\d+$/.test(bridge)) throw new Error("请使用原生验收服务返回的本地 bridge URL");
mockIPC(async (command, args) => {
  if (command === "plugin:event|listen") return 1;
  if (command === "plugin:event|unlisten") return;
  const response = await fetch(`${bridge}/ipc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command, args }) });
  const result = await response.json();
  if (!result.ok) throw result.error;
  return result.data;
});
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><main style={{ maxWidth: 1100, margin: "24px auto", padding: 16 }}>{new URLSearchParams(location.search).has("sidebar") ? <AgentSidebarAcceptance /> : <CollabGroupsHubSection />}</main></App></ConfigProvider>);
