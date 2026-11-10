import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { RepositoryWorkspaceSessionTree } from "../../src/components/LeftSidebar/RepositoryWorkspaceSessionTree";
import {
  sidebarSessionPreferenceKey,
  updateSidebarSessionPreference,
} from "../../src/stores/sidebarSessionPreferencesStore";
import type { ClaudeSession } from "../../src/types";
import "../../src/App.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
import "../../src/components/LeftSidebar/RepositoryWorkspaceSessionTree.css";

mockIPC(async (command) => {
  if (command === "plugin:event|listen") return 1;
  if (/list|scan|models|commands|skills|watcher/.test(command)) return [];
  return null;
});

const REPO_PATH = "/fixture/pinned";
const TITLES = ["最新会话零", "会话一", "会话二", "会话三", "会话四", "置顶的老会话"];
const sessions: ClaudeSession[] = TITLES.map((content, index) => ({
  id: `pinned-s${index}`,
  claudeSessionId: `pinned-s${index}`,
  repositoryPath: REPO_PATH,
  repositoryName: "pinned",
  model: "default",
  createdAt: Date.now() - index * 60_000,
  pendingPrompt: "",
  status: "completed" as const,
  messages: [{ id: index, role: "user" as const, content, parts: [{ type: "text" as const, text: content }], timestamp: Date.now() - index * 60_000 }],
}));
const oldest = sessions[sessions.length - 1]!;
const preferenceKey = sidebarSessionPreferenceKey(REPO_PATH, oldest);

function Fixture() {
  return (
    <div style={{ display: "flex", height: "100vh", overflow: "hidden", background: "var(--ant-color-bg-layout)" }}>
      <aside className="app-left-sidebar" data-testid="sidebar" style={{ width: 320, flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
        <div className="app-left-sidebar-project-and-files" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <div className="app-repository-list">
            <div className="app-repository-row">
              <div className="app-repository-item app-repository-item--repo app-repository-item--repo-active">
                <span className="app-repository-icon-wrap" />
                <span className="app-repository-name-block"><span className="app-repository-name">pinned</span></span>
              </div>
              <RepositoryWorkspaceSessionTree
                repositoryPath={REPO_PATH}
                repositoryName="pinned"
                sessions={sessions}
                activeSessionId={null}
              />
            </div>
          </div>
        </div>
        <div style={{ padding: 12, display: "flex", gap: 8, borderTop: "1px solid var(--ant-color-border-secondary)" }}>
          <button type="button" data-testid="unpin" onClick={() => void updateSidebarSessionPreference(preferenceKey, { pinned: false })}>取消置顶</button>
          <button type="button" data-testid="repin" onClick={() => void updateSidebarSessionPreference(preferenceKey, { pinned: true })}>重新置顶</button>
        </div>
      </aside>
    </div>
  );
}

await updateSidebarSessionPreference(preferenceKey, { pinned: true });
createRoot(document.getElementById("root")!).render(
  <ConfigProvider theme={{ algorithm: new URLSearchParams(location.search).has("dark") ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
    <App><Fixture /></App>
  </ConfigProvider>,
);