import { getClaudeSessionsSnapshot, publishClaudeSessions } from "../../src/stores/claudeSessionsLiveStore";
import { listWorkspaceSidebarHistorySessions } from "../../src/utils/repositoryWorkspaceTree";
/** Isolated browser fixture: production sidebar and conversation, in-memory IPC only. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { ProjectRepositoryList } from "../../src/components/LeftSidebar/ProjectRepositoryList";
import { WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION } from "../../src/stores/workspaceMemoPanelStore";
import { RepositoryGroupWorkspace } from "../../src/components/Collaboration/groups/RepositoryGroupWorkspace";
import { emptyGroupScope } from "../../src/components/Collaboration/groups/CollabGroupSettings";
import type { ClaudeSession, Repository } from "../../src/types";
import type { CollabAgentGroup, CollabGroupMessage } from "../../src/types/collaboration";
import "../../src/App.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
const repos = [1, 2].map((id) => ({ id, name: id === 1 ? "wise-tui" : "docs", path: `/fixture/${id === 1 ? "wise-tui" : "docs"}`, repositoryType: "local", sddMode: "off", createdAt: 1 })) as Repository[];
const member = { agentId: "developer", name: "研发伙伴", status: "active", revision: 1, instanceId: "instance-1", taskState: "running", sessionId: "worker-developer" };
const groups: CollabAgentGroup[] = [
  { id: "group-1", name: "产品研发群", repositoryId: 1, projectId: "project", requirementId: "req-1", scope: emptyGroupScope(), status: "active", members: [member, { ...member, agentId: "frontend", instanceId: "instance-2", name: "前端", sessionId: null, taskState: "ready", blockReasons: ["引擎 codex 无法通过独立指令通道挂载 SOUL/AGENTS.md（unverified）；无法关闭隐式 MCP 继承（unsupported）"] }], rowVersion: 1, scopeVersion: 1, maxAutoTurns: 32, updatedAt: 1, archivedAt: null },
  { id: "group-2", name: "文档讨论群", repositoryId: 2, projectId: "project", requirementId: "req-2", scope: emptyGroupScope(), status: "paused", members: [{ ...member, instanceId: "docs-instance", sessionId: "worker-docs" }], rowVersion: 1, scopeVersion: 1, maxAutoTurns: 32, updatedAt: 1, archivedAt: null },
];
const messages: Record<string, CollabGroupMessage[]> = { "group-1": [{ id: "hello", sequence: 1, senderAgentId: "developer", content: "仓库群组已就绪\n\n**共享上下文**可用于需求协作。", runs: [{ taskId: "example-task", agentId: "developer", agentName: "研发伙伴", instanceId: "instance-1", state: "succeeded", active: false, failureCount: 0, attemptBudget: 3, error: null, sessionId: null, updatedAt: Date.now() }], mentions: [], createdAt: Date.now() }], "group-2": [] };
const profiles = new Map(["developer", "frontend"].map((id) => [id, {
  id, name: id === "developer" ? "研发伙伴" : "前端", description: "原职责", status: "enabled",
  assistantId: null, avatarColor: null, defaultOwnerProjectId: "project", activeRevision: 1,
  rowVersion: 1, hasUnpublishedChanges: false, revisions: [], bindings: [], lastCheck: null,
  draft: {
    soulMd: "研发身份", agentsMd: "完成后验证", engineId: "codex", model: null,
    knowledgeRefs: [], skillBindings: [], mcpBindings: [],
    memoryPolicy: { enabled: true, autoSaveVerified: true, maxItems: 20 },
    delegationPolicy: { allowedExecutorAgentIds: [] },
    runPolicy: { defaultMode: "execute", maxConcurrentAttempts: 2, repairRoundBudget: 3, executionAttemptBudget: 3, budgetMs: null, isolation: "strict", acceptancePolicy: "manual" },
    templateId: null, templateHash: null,
  },
}]));
messages["group-1"].push({ id: "frontend-reply", sequence: 2, senderAgentId: "frontend", content: "前端回复：页面检查已完成", mentions: [], createdAt: Date.now() });
const workerInput = new URLSearchParams(location.search).has("compactUser") ? "你好\n<wise-page-development-verification>\n" + "执行说明和上下文\n".repeat(8) : "检查仓库";
const liveWorker: ClaudeSession = { id: "worker-developer", claudeSessionId: "worker-developer", repositoryPath: "/fixture/wise-tui", repositoryName: "群员后台执行", executionEngine: "codex-rpc", model: "default", createdAt: Date.now(), pendingPrompt: "", status: "running", messages: [
  { id: 1, role: "user", content: workerInput, parts: [{ type: "text", text: workerInput }], timestamp: Date.now() },
  { id: 2, role: "assistant", content: "正在读取仓库并检查代码", parts: [{ type: "text", text: "正在读取仓库并检查代码" }, { type: "tool_use", id: "tool-read", name: "Read", input: { file_path: "/fixture/wise-tui/README.md" }, output: "fixture repository", status: "completed" }], timestamp: Date.now() },
] };
publishClaudeSessions([liveWorker, { ...liveWorker, id: "ordinary", claudeSessionId: "ordinary", repositoryName: "普通会话", status: "idle", messages: [] }]);
let failSend = false;
const settings = new Map<string, string>();
mockIPC(async (command, args) => {
  if (command === "plugin:event|listen") return 1;
  if (command === "plugin:event|unlisten") return;
  if (command === "search_repository_files") return [{ path: "src/main.ts", isDir: false }];
  if (command === "list_repositories") return repos;
  if (command === "list_projects") return [{ id: "project", name: "验收工作区", repositoryIds: [1, 2] }];
  if (command === "collab_get_agent") return { profile: profiles.get(String(args?.agentId)), bindings: [], activeRevision: null, groupScopes: [] };
  if (command === "collab_update_agent") {
    const input = args!.input as { agentId: string; expectedRowVersion: number };
    const profile = profiles.get(input.agentId)!;
    if (profile.rowVersion !== input.expectedRowVersion) throw new Error("版本冲突");
    Object.assign(profile, input, { rowVersion: profile.rowVersion + 1, hasUnpublishedChanges: true });
    return profile;
  }
  if (command === "collab_capability_matrix") return { codex: {}, claude: {} };
  if (command === "collab_list_resources") return [];
  if (command === "codex_list_models") return [{ id: "model-review", displayName: "审查模型" }];
  if (command === "collab_list_agents") return [{ id: "developer", name: "研发伙伴", activeRevision: 1, status: "active" }];
  if (command === "collab_list_spaces") return [];
  if (command === "get_app_setting") return settings.get(String(args?.key)) ?? null;
  if (command === "set_app_setting") { settings.set(String(args?.key), String(args?.value)); return; }
  if (command === "delete_app_setting") { settings.delete(String(args?.key)); return; }
  if (command === "collab_list_groups") return groups.filter((g) => args?.includeArchived || !g.archivedAt);
  if (command === "collab_group_history") { const rows = messages[String(args?.groupId)] ?? []; return { messages: rows, hasOlder: false, hasNewer: false, oldest: rows[0]?.sequence, newest: rows.at(-1)?.sequence }; }
  if (command === "collab_create_group") {
    const input = args!.input as { name: string; repositoryId: number; projectId: string };
    const group = { ...groups[0], ...input, id: `group-${groups.length + 1}` }; groups.push(group); messages[group.id] = []; return group;
  }
  if (command === "collab_send_group_message") {
    if (failSend) throw new Error("验收：发送失败");
    const input = args!.input as { groupId: string; content: string; mentions: string[] };
    document.body.dataset.lastGroupSend = JSON.stringify(input);
    const rows = messages[input.groupId]; rows.push({ id: `msg-${rows.length + 1}`, sequence: rows.length + 1, senderAgentId: null, content: input.content, mentions: input.mentions, createdAt: Date.now() });
    return { id: rows.at(-1)!.id, replayed: false };
  }
  if (command === "collab_control_group") {
    const group = groups.find((g) => g.id === args?.groupId)!;
    group.status = args?.paused ? "paused" : "active"; group.rowVersion++;
    return group;
  }
  if (command === "collab_update_group") {
    const input = args!.input as { groupId: string; expectedRowVersion: number; name: string };
    const group = groups.find((g) => g.id === input.groupId)!;
    if (group.rowVersion !== input.expectedRowVersion) throw new Error("群组版本冲突");
    Object.assign(group, input, { rowVersion: group.rowVersion + 1 }); return group;
  }
  if (command === "collab_archive_group") { const group = groups.find((g) => g.id === args?.groupId)!; group.archivedAt = Date.now(); return group; }
  // Optional repository status decorations do not participate in this fixture.
  if (command === "get_repository_run_command_row_action_preference") return null;
  if (command.startsWith("collab_")) throw new Error(`Unexpected fixture IPC: ${command}`);
  if (/list|scan|models|commands|skills/.test(command)) return [];
  return null;
});
const noop = () => {};
function Fixture() {
  const [expanded, setExpanded] = useState(new Set([1, 2]));
  const [active, setActive] = useState<number | null>(1);
  const [collapsed, setCollapsed] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: Event) => setSessionId((event as CustomEvent<{ sessionId: string }>).detail.sessionId);
    window.addEventListener(WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION, open);
    return () => window.removeEventListener(WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION, open);
  }, []);
  return <div style={{ display: "flex", height: "100vh" }}>
    <aside className="app-left-sidebar" style={{ width: 300, height: "100vh", display: "flex", flexShrink: 0, background: "#f7f8fa" }}><div className="app-left-sidebar-project-and-files" style={{ width: "100%", height: "100%" }}><section className="app-left-sidebar-section app-left-sidebar-section--workspace" style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      <ProjectRepositoryList activeSessionId={sessionId} projects={[]} repositoriesById={new Map(repos.map((r) => [r.id, r]))} floatingRepositories={repos} activeProjectId={null} activeRepositoryId={active}
        pinnedProjectIds={[]} expandedProjects={new Set()} expandedRepositoryIds={expanded} onToggleRepositoryExpand={(id) => setExpanded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
        projectDropTargetId={null} repoSidebarDragRef={{ current: null }} sectionCollapsed={collapsed} onSectionCollapsedChange={setCollapsed}
        onProjectSelect={noop} onRepositorySelect={setActive} onCreateProjectClick={noop} onAddFloatingRepositoryClick={noop} onToggleProjectExpand={noop} onTogglePinProject={noop} onRenameProject={noop} onDeleteProject={noop} onCreateProjectTask={noop}
        onOpenInFinder={noop} onOpenRepositoryInBrowser={noop} openRepositoryInPreferredEditor={noop} onRemoveFloatingRepository={noop} onDetachRepositoryFromProject={noop} onMoveRepositoryToProjectWithExpand={async () => {}} onProjectDropTargetChange={noop} onClearRepoSidebarDrag={noop} onMoveRepositoryError={noop}/>
    </section></div></aside>
    <main className="app-workspace-main"><div style={{ padding: 32 }} data-execution-session-id={sessionId}>{sessionId ? `执行会话：${sessionId}` : "普通会话区域"}</div><RepositoryGroupWorkspace /></main>
    <button id="update-worker-output" style={{ position: "fixed", bottom: 0, left: 140 }} onClick={() => {
      const current = getClaudeSessionsSnapshot();
      publishClaudeSessions(current.map((session) => session.id === "worker-developer" ? { ...session, messages: [...session.messages, { id: 3, role: "assistant", content: "实时更新：检查完成", parts: [{ type: "text", text: "实时更新：检查完成" }], timestamp: Date.now() }] } : session));
    }}>更新成员实时输出</button>
    <button id="read-ordinary-session-list" style={{ position: "fixed", bottom: 26, left: 0 }} onClick={() => { document.body.dataset.ordinarySessionIds = JSON.stringify(listWorkspaceSidebarHistorySessions(getClaudeSessionsSnapshot(), "/fixture/wise-tui").map((session) => session.id)); }}>检查普通会话列表</button>
    <button style={{ position: "fixed", bottom: 0, left: 0 }} id="toggle-send-error" onClick={() => { failSend = !failSend; }}>切换发送故障</button>
  </div>;
}
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><Fixture /></App></ConfigProvider>);
