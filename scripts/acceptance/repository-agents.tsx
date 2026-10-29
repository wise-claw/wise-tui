/** Isolated browser fixture: production sidebar and conversation, in-memory IPC only. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { ProjectRepositoryList } from "../../src/components/LeftSidebar/ProjectRepositoryList";
import { CollabRepositoryAgentsModal } from "../../src/components/Collaboration/agents/CollabRepositoryAgentsModal";
import type { Repository } from "../../src/types";
import "../../src/App.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
const repos = [1, 2].map((id) => ({ id, name: id === 1 ? "wise-tui" : "docs", path: `/fixture/${id === 1 ? "wise-tui" : "docs"}`, repositoryType: "local", sddMode: "off", createdAt: 1 })) as Repository[];
const projects: { id: string; name: string; repositoryIds: number[] }[] = [];
const agents = [{ id: "developer", name: "研发伙伴", status: "enabled", bindings: [] as unknown[] }];
const mutations: unknown[] = [];
function record(command: string, args: unknown) {
  mutations.push({ command, args });
  const output = document.getElementById("mutations");
  if (output) output.textContent = JSON.stringify(mutations);
}
mockIPC(async (command, args) => {
  if (command === "plugin:event|listen") return 1;
  if (command === "plugin:event|unlisten") return;
  if (command === "list_repositories") return repos;
  if (command === "list_projects") return projects;
  if (command === "create_project") { const p = { id: "created-project", name: "wise-tui", repositoryIds: [] }; projects.push(p); record(command, args); return p; }
  if (command === "add_repository_to_project") { projects[0].repositoryIds.push(Number(args?.repositoryId)); record(command, args); return projects[0]; }
  if (command === "collab_bind_agent") { const input = args!.input as object; agents[0].bindings.push({ ...input, id: "binding", status: "active", roleTags: [] }); record(command, args); return agents[0].bindings[0]; }
  if (command === "collab_list_resources" || command === "assistants_list" || command === "mcp_list_servers") return [];
  if (command === "collab_capability_matrix") return { claude: {}, codex: {} };
  if (command === "collab_list_agents") return agents;
  if (command === "collab_list_spaces") return [];
  if (command === "get_app_setting") return null;
  if (command === "collab_list_groups") return [];
  // Optional repository status decorations do not participate in this fixture.
  if (command === "get_repository_run_command_row_action_preference") return null;
  throw new Error(`Unexpected fixture IPC: ${command}`);
});
const noop = () => {};
function Fixture() {
  const [expanded, setExpanded] = useState(new Set([1, 2]));
  const [active, setActive] = useState<number | null>(1);
  const [collapsed, setCollapsed] = useState(false);
  return <div style={{ display: "flex", height: "100vh" }}>
    <aside className="app-left-sidebar" style={{ width: 300, height: "100vh", display: "flex", flexShrink: 0, background: "#f7f8fa" }}><div className="app-left-sidebar-project-and-files" style={{ width: "100%", height: "100%" }}><section className="app-left-sidebar-section app-left-sidebar-section--workspace" style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      <ProjectRepositoryList projects={[]} repositoriesById={new Map(repos.map((r) => [r.id, r]))} floatingRepositories={repos} activeProjectId={null} activeRepositoryId={active}
        pinnedProjectIds={[]} expandedProjects={new Set()} expandedRepositoryIds={expanded} onToggleRepositoryExpand={(id) => setExpanded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
        projectDropTargetId={null} repoSidebarDragRef={{ current: null }} sectionCollapsed={collapsed} onSectionCollapsedChange={setCollapsed}
        onProjectSelect={noop} onRepositorySelect={setActive} onCreateProjectClick={noop} onAddFloatingRepositoryClick={noop} onToggleProjectExpand={noop} onTogglePinProject={noop} onRenameProject={noop} onDeleteProject={noop} onCreateProjectTask={noop}
        onOpenInFinder={noop} onOpenRepositoryInBrowser={noop} openRepositoryInPreferredEditor={noop} onRemoveFloatingRepository={noop} onDetachRepositoryFromProject={noop} onMoveRepositoryToProjectWithExpand={async () => {}} onProjectDropTargetChange={noop} onClearRepoSidebarDrag={noop} onMoveRepositoryError={noop}/>
    </section></div></aside>
    <CollabRepositoryAgentsModal /><pre id="mutations" hidden>{JSON.stringify(mutations)}</pre><main className="app-workspace-main"><div style={{ padding: 32 }}>普通会话区域</div></main>
  </div>;
}
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><Fixture /></App></ConfigProvider>);
