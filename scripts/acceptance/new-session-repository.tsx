/** Production quick actions with in-memory settings; no real sessions are created. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { ClaudeChatQuickActionsChrome } from "../../src/components/ClaudeSessions/ClaudeChatQuickActionsChrome";
import type { Repository } from "../../src/types";
import "../../src/App.css";
import "../../src/components/ClaudeSessions/index.css";
const repositories: Repository[] = [
  { id: 1, name: "wise-tui", path: "/workspace/wise-tui", repositoryType: "frontend", createdAt: "", updatedAt: "" },
  { id: 2, name: "community", path: "/workspace/community", repositoryType: "document", createdAt: "", updatedAt: "" },
  { id: 3, name: "wise-tui", path: "/archive/wise-tui", repositoryType: "backend", createdAt: "", updatedAt: "" },
];
mockIPC(async (command) => {
  if (command === "plugin:event|listen") return 1;
  if (command === "assistants_list") return [];
  if (command === "get_app_setting") return null;
  if (command === "get_composer_common_phrases") return [];
  return null;
});
function Fixture() {
  const [created, setCreated] = useState<Repository[]>([]);
  const [busy, setBusy] = useState(false);
  const [project, setProject] = useState(false);
  return <main style={{ padding: "100px 24px 24px", maxWidth: 760, margin: "auto" }}>
    <h1>开始新会话</h1><p>选择仓库，再新建会话</p>
    <div style={{ marginTop: 180 }}><ClaudeChatQuickActionsChrome key={String(project)} sessionId="fixture" repositoryId={1} repositories={repositories}
      defaultRepository={repositories[0]} defaultProject={project ? { id: "hub", name: "协作工作区", repositoryIds: [1, 2] } : null}
      creatingNewSession={busy} onCreateNewSession={(repo) => setCreated((prev) => [...prev, repo ?? (project ? { ...repositories[0], id: 99, path: "/workspace/hub" } : repositories[0])])} /></div>
    <textarea aria-label="会话草稿" placeholder="随心输入" style={{ width: "100%", minHeight: 120, padding: 16, boxSizing: "border-box", borderRadius: 16, border: "1px solid #ddd", marginTop: 12 }} />
    <button onClick={() => setBusy((prev) => !prev)}>切换创建状态</button><button onClick={() => setProject((prev) => !prev)}>切换工作区模式</button>
    <pre id="created" aria-label="创建记录">{JSON.stringify(created.map((repo) => ({ id: repo.id, path: repo.path })))}</pre>
  </main>;
}
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><Fixture /></App></ConfigProvider>);
