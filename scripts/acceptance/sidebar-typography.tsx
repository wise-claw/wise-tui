import { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { FileTreeView } from "../../src/components/GitPanel/FileTreeView";
import { RepositoryWorkspaceSessionTree } from "../../src/components/LeftSidebar/RepositoryWorkspaceSessionTree";
import { ClaudeChatMessageRow } from "../../src/components/ClaudeSessions/ClaudeChatMessageRow";
import { TurnFilesChangedSummaryCard } from "../../src/components/ClaudeSessions/TurnFilesChangedSummaryCard";
import { ComposerRegion } from "../../src/components/ClaudeChatInput/composer-region";
import type { ClaudeSession } from "../../src/types";
import "../../src/App.css";
import "../../src/components/GitPanel/index.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
import "../../src/components/ClaudeSessions/index.css";

mockIPC(async (command) => {
  if (command === "plugin:event|listen") return 1;
  if (/list|scan|models|commands|skills/.test(command)) return [];
  return null;
});
const noop = () => {};
const sessions: ClaudeSession[] = ["发送消息带了一堆额外信息，需要检查原始输入", "你好"].map((content, index) => ({
  id: `session-${index}`, claudeSessionId: `session-${index}`, repositoryPath: "/fixture/wise", repositoryName: "wise-tui",
  executionEngine: "codex", model: "default", createdAt: Date.now(), pendingPrompt: "", status: "completed",
  messages: [{ id: index, role: "user", content, parts: [{ type: "text", text: content }], timestamp: Date.now() }],
}));
function Fixture() {
  const [expanded, setExpanded] = useState(new Set(["scripts", "scripts/acceptance", "src", "src/utils"]));
  const [active, setActive] = useState("session-1");
  return <div style={{ display: "flex", height: "100vh", overflow: "hidden", background: "var(--ant-color-bg-layout)" }}><aside className="app-left-sidebar" style={{ width: 300, flexShrink: 0, minHeight: "100vh" }}>
    <section className="app-left-sidebar-project-and-files">
      <h4 style={{ padding: 8, margin: 0 }}>已暂存</h4>
      <FileTreeView section="staged" files={[
        { path: "scripts/acceptance/sidebar-typography.tsx", status: "A", additions: 20, deletions: 0 },
        { path: "src/utils/userMessageImportantInput.ts", status: "M", additions: 53, deletions: 4 },
      ]} expandedDirs={expanded} onToggleDir={(path) => setExpanded((current) => { const next = new Set(current); if (next.has(path)) next.delete(path); else next.add(path); return next; })} />
      <h4 style={{ padding: 8, marginTop: 80 }}>工作区</h4>
      <div className="app-repository-list">
      <div className="app-repository-item"><span className="app-repository-name">wise-tui</span></div>
      <RepositoryWorkspaceSessionTree repositoryPath="/fixture/wise" repositoryName="wise-tui" sessions={sessions} activeSessionId={active} onSelectSession={setActive} />
      </div>
    </section>
  </aside><main style={{ flex: 1, minWidth: 0, minHeight: 0, margin: 12, borderRadius: 16, display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--ant-color-bg-container)" }}>
    <div style={{ padding: "16px", borderBottom: "1px solid var(--ant-color-border-secondary)", fontSize: 13, color: "var(--ant-color-text-secondary)" }}>wise-tui · 工作台</div>
    <div className="app-claude-chat">
    <div className="app-claude-messages">
      <ClaudeChatMessageRow msg={{ id: 10, role: "user", content: "整体内容不协调，优化一下。", parts: [{ type: "text", text: "整体内容不协调，优化一下。" }], timestamp: 1 }} streamingThisBubble={false} mergedWithPrevious={false} toolUser={false} />
      <ClaudeChatMessageRow msg={{ id: 11, role: "assistant", content: "", parts: [
        { type: "text", text: "我会统一内容层级，让任务正文成为阅读重心。" },
        { type: "tool_use", id: "edit-fixture", name: "Edit", input: { file_path: "/fixture/wise/src/App.css", old_string: ".workspace {\n  padding: 8px;\n  border-radius: 18px;\n}", new_string: ".workspace {\n  padding: 16px;\n  border-radius: 12px;\n}" }, output: "Updated /fixture/wise/src/App.css", status: "completed" },
        { type: "tool_use", id: "bash-fixture", name: "Bash", input: { command: "bunx tsc --noEmit" }, output: "Type check passed", status: "completed" },
        { type: "text", text: "已统一消息与输入区的左右对齐，减轻卡片边框与投影。\n\n正文保持清晰，执行记录和代码差异采用更紧凑的辅助层级。" },
      ], timestamp: 2 }} streamingThisBubble={false} mergedWithPrevious={false} toolUser={false} />
      <TurnFilesChangedSummaryCard files={[{ filePath: "/fixture/wise/src/App.css", fileName: "App.css", addedLineCount: 2, removedLineCount: 2 }]} />
    </div>
    <div className="app-claude-chat-bottom"><ComposerRegion session={sessions[0]} onExecute={(_, prompt) => { document.body.dataset.sent = prompt; return true; }} onSessionModelChange={noop} onCancel={noop} todos={[]} questionRequest={null} permissionRequest={null} followupItems={[]} revertItems={[]} respondQuestionAt={noop} dismissQuestionAt={noop} onRespondToPermission={noop} onSendFollowup={noop} onRestoreRevert={noop} /></div>
    </div>
  </main></div>;
}
createRoot(document.getElementById("root")!).render(<ConfigProvider theme={{ algorithm: new URLSearchParams(location.search).has("dark") ? theme.darkAlgorithm : theme.defaultAlgorithm }}><App><Fixture /></App></ConfigProvider>);
