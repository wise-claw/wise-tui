import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { GitPanel } from "../../src/components/GitPanel";
import { RepositoryWorkspaceSessionTree } from "../../src/components/LeftSidebar/RepositoryWorkspaceSessionTree";
import { useKeyChangeEnterAnimation } from "../../src/hooks/useKeyChangeEnterAnimation";
import type { ClaudeSession, GitStatusResponse } from "../../src/types";
import "../../src/App.css";
import "../../src/components/GitPanel/index.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
import "../../src/components/LeftSidebar/RepositoryWorkspaceSessionTree.css";
import "../../src/components/ClaudeSessions/index.css";

const STATUS_BY_PATH: Record<string, GitStatusResponse> = {
  "/fixture/repo-a": {
    staged: [{ path: "src/App.tsx", status: "M", additions: 6, deletions: 2 }],
    unstaged: [
      { path: "src/components/Chat.tsx", status: "M", additions: 12, deletions: 4 },
      { path: "src/utils/motion.ts", status: "A", additions: 30, deletions: 0 },
    ],
    branch: "main",
    additions: 48,
    deletions: 6,
    ahead: 0,
    behind: 0,
    upstream: "origin/main",
  },
  "/fixture/repo-b": {
    staged: [],
    unstaged: [{ path: "docs/README.md", status: "M", additions: 3, deletions: 1 }],
    branch: "main",
    additions: 3,
    deletions: 1,
    ahead: 1,
    behind: 0,
    upstream: "origin/main",
  },
};

mockIPC(async (command, payload) => {
  if (command === "plugin:event|listen") return 1;
  if (command === "git_status") {
    return STATUS_BY_PATH[(payload as { path?: string }).path ?? ""] ?? STATUS_BY_PATH["/fixture/repo-a"]!;
  }
  if (/list|scan|models|commands|skills|watcher/.test(command)) return [];
  return null;
});

const noop = () => {};

function sessionsFor(prefix: string): ClaudeSession[] {
  return ["检查切换动效", "统一消息区层级"].map((content, index) => ({
    id: `${prefix}-session-${index}`,
    claudeSessionId: `${prefix}-session-${index}`,
    repositoryPath: `/fixture/${prefix}`,
    repositoryName: prefix,
    executionEngine: "codex",
    model: "default",
    createdAt: Date.now(),
    pendingPrompt: "",
    status: "completed" as const,
    messages: [{ id: index, role: "user" as const, content, parts: [{ type: "text" as const, text: content }], timestamp: Date.now() }],
  }));
}

function ChatSurface({ sessionKey }: { sessionKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useKeyChangeEnterAnimation(rootRef, sessionKey);
  return (
    <div className="app-claude-chat" ref={rootRef} data-chat-session={sessionKey}>
      <div className="app-claude-chat-body">
        <div className="app-claude-chat-main">
          <div className="app-claude-chat-workbench">
            <div className="app-claude-chat-center-pane app-claude-chat-messages-pane">
              <div className="app-claude-messages">
                <div className="app-claude-messages-virtual-row" style={{ padding: "20px 0", fontSize: 14 }}>
                  {sessionKey} · 正文内容
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="app-claude-chat-bottom" style={{ padding: 16, borderTop: "1px solid var(--ant-color-border-secondary)" }}>
        Enter 发送，Tab 立即发送，Shift+Enter 换行
      </div>
    </div>
  );
}

const REPOS = ["repo-a", "repo-b"] as const;

function Fixture() {
  const [repo, setRepo] = useState<(typeof REPOS)[number]>("repo-a");
  const [activeSession, setActiveSession] = useState("repo-a-session-0");
  const sessions = sessionsFor(repo);
  return (
    <div style={{ display: "flex", height: "100vh", overflow: "hidden", background: "var(--ant-color-bg-layout)" }}>
      <aside className="app-left-sidebar" style={{ width: 320, flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
        <div className="app-left-sidebar-project-and-files" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <div className="app-repository-list">
            {REPOS.map((item) => (
              <div className="app-repository-row" key={item}>
                <div
                  role="button"
                  tabIndex={0}
                  data-testid={`repo-${item}`}
                  className={`app-repository-item app-repository-item--repo${repo === item ? " app-repository-item--repo-active" : ""}`}
                  onClick={() => { setRepo(item); setActiveSession(`${item}-session-0`); }}
                >
                  <span className="app-repository-icon-wrap" />
                  <span className="app-repository-name-block"><span className="app-repository-name">{item}</span></span>
                </div>
                {repo === item ? (
                  <RepositoryWorkspaceSessionTree
                    repositoryPath={`/fixture/${item}`}
                    repositoryName={item}
                    sessions={sessions}
                    activeSessionId={activeSession}
                    onSelectSession={setActiveSession}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </div>
        <div style={{ height: 320, minHeight: 0, borderTop: "1px solid var(--ant-color-border-secondary)" }}>
          <GitPanel repositoryPath={`/fixture/${repo}`} repositoryName={repo} onOpenFile={noop} />
        </div>
      </aside>
      <main style={{ flex: 1, minWidth: 0, minHeight: 0, margin: 12, borderRadius: 16, overflow: "hidden", display: "flex", background: "var(--ant-color-bg-container)" }}>
        <ChatSurface sessionKey={activeSession} />
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <ConfigProvider theme={{ algorithm: new URLSearchParams(location.search).has("dark") ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
    <App><Fixture /></App>
  </ConfigProvider>,
);
