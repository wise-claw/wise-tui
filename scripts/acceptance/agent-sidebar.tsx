/** Render the production workspace header and list against the native group fixture. */
import { useState } from "react";
import { ProjectRepositoryList } from "../../src/components/LeftSidebar/ProjectRepositoryList";
import "../../src/App.css";
import "../../src/components/LeftSidebar/LeftSidebarVisualPolish.css";
const noop = () => {};
export function AgentSidebarAcceptance() {
  const [collapsed, setCollapsed] = useState(false);
  return <aside className="app-left-sidebar" style={{ width: 300, height: 760, display: "flex", background: "#f7f8fa" }}>
    <div className="app-left-sidebar-project-and-files" style={{ width: "100%" }}>
      <section className="app-left-sidebar-section app-left-sidebar-section--workspace" style={{ display: "flex", flexDirection: "column", height: "100%" }}>
        <ProjectRepositoryList projects={[]} repositoriesById={new Map()} floatingRepositories={[]} activeProjectId={null} activeRepositoryId={null}
          pinnedProjectIds={[]} expandedProjects={new Set()} projectDropTargetId={null} repoSidebarDragRef={{ current: null }}
          sectionCollapsed={collapsed} onSectionCollapsedChange={setCollapsed}
          onProjectSelect={noop} onRepositorySelect={noop} onCreateProjectClick={noop} onAddFloatingRepositoryClick={noop}
          onToggleProjectExpand={noop} onTogglePinProject={noop} onRenameProject={noop} onDeleteProject={noop} onCreateProjectTask={noop}
          onOpenInFinder={noop} onOpenRepositoryInBrowser={noop} openRepositoryInPreferredEditor={noop}
          onRemoveFloatingRepository={noop} onDetachRepositoryFromProject={noop} onMoveRepositoryToProjectWithExpand={async () => {}}
          onProjectDropTargetChange={noop} onClearRepoSidebarDrag={noop} onMoveRepositoryError={noop} />
      </section>
    </div>
  </aside>;
}
