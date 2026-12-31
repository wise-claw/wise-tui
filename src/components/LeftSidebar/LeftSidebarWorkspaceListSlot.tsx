import { memo, type ReactNode, type RefObject, useCallback, useMemo, useRef } from "react";
import type {
  ClaudeHostProcess,
  ClaudeSession,
  EmployeeMonitorItem,
  Repository,
  SessionConversationTaskItem,
  StandaloneRepo,
  TaskMode,
  TeamMonitorItem,
  Workspace,
} from "../../types";
import type { ProjectItem } from "../../types";
import type { ReconcileProjectMode } from "../../constants/reconcileProjectMode";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import { resolveScheduledTasksRepository } from "../../utils/workspaceSelectionState";
import { collectFlatWorkspaceRepositories } from "../../utils/repositoryWorkspaceTree";
import { collectRunningSessionRepositoryIds } from "../../utils/sidebarRunningSessionRepositories";
import { getClaudeSessionsSnapshot } from "../../stores/claudeSessionsLiveStore";
import { ProjectRepositoryList } from "./ProjectRepositoryList";
import { useProjectRepositorySidebarState } from "./useProjectRepositorySidebarState";
import { useSidebarScheduledTasksMap } from "./useSidebarScheduledTasksMap";
import { useSidebarRunningMainSessionIndicators } from "./useSidebarRunningMainSessionIndicators";

export type LeftSidebarWorkspaceListSlotProps = {
  showLeftSidebarWorkspaceList: boolean;
  workspaceSessionSummary?: ReactNode;
  projects: Workspace[];
  repositories: Repository[];
  floatingRepositories: StandaloneRepo[];
  workspaceRepositoryOrder?: readonly number[];
  hiddenWorkspaceRepositoryIds?: readonly number[];
  activeProjectId: string | null;
  activeWorkspaceFocus: WorkspaceFocus;
  activeRepositoryId: number | null;
  showRepositoryIconBadgesInWorkspaceList: boolean;
  pinnedProjectIds: string[];
  sectionCollapsed: boolean;
  onSectionCollapsedChange?: (collapsed: boolean) => void;
  sessionsStructureKey: string;
  sessionsRef: RefObject<readonly ClaudeSession[]>;
  repositoryMainSessionBindings: Record<string, string>;
  claudeProcesses: ReadonlyArray<ClaudeHostProcess>;
  claudeProcessFingerprint: string;
  claudeRegistryRunningFingerprint: string;
  registryRunningClaudeSessionIds?: ReadonlySet<string>;
  onMoveRepositoryToProject?: (targetProjectId: string, repositoryId: number) => void | Promise<void>;
  onProjectSelect: (projectId: Workspace["id"]) => void;
  onRepositorySelect: (id: number | null) => void;
  onSelectMultiRepoWorkspace?: (workspace: import("../../types/multiRepoWorkspace").MultiRepoWorkspace) => void;
  onNewSessionForMultiRepoWorkspace?: (workspace: import("../../types/multiRepoWorkspace").MultiRepoWorkspace) => void;
  onCreateProjectClick: () => void;
  onAddFloatingRepositoryClick?: () => void;
  onAddRepositoryToProjectClick?: (projectId: Workspace["id"]) => void;
  onReconcileProject?: (projectId: string, mode: ReconcileProjectMode) => void | Promise<void>;
  onTogglePinProject: (projectId: string) => void;
  onRenameProject: (project: Workspace) => void;
  onDeleteProject: (project: Workspace) => void;
  onOpenPromptsProject?: (project: Workspace) => void;
  onCreateProjectTask: (project: Workspace, mode: TaskMode) => void;
  onOpenWorkspaceRequirements?: (project: Workspace) => void;
  onOpenRepositoryRequirements?: (repository: Repository) => void;
  onOpenInFinder: (repository: Repository) => void;
  onOpenProjectInFinder?: (project: Workspace) => void;
  onOpenInTerminal?: (repository: Repository) => void;
  onOpenProjectInTerminal?: (project: Workspace) => void;
  onOpenRepositoryInBrowser: (repository: Repository) => void;
  openRepositoryInPreferredEditor: (repository: Repository) => void;
  openProjectInPreferredEditor?: (project: Workspace) => void;
  onOpenPromptsRepository?: (project: Workspace, repository: Repository) => void;
  onOpenRepositoryMainOwner?: (repository: Repository) => void;
  onConfigureRepositoryMainSessionRun?: (repository: Repository) => void;
  onStartRepositoryRunCommand?: (repository: Repository) => void;
  onStopRepositoryRunCommand?: (repository: Repository) => void;
  onConfigureRepositorySddMode?: (repository: Repository) => void;
  onConfigureRepositoryIconBadge?: (repository: Repository) => void;
  onConfigureProjectSddMode?: (project: Workspace) => void;
  onConfigureRepositoryOpenApp?: (repository: Repository, openAppId: string | null) => void;
  onConfigureProjectOpenApp?: (project: Workspace, openAppId: string | null) => void;
  onNewPaneSessionForRepository?: (repository: Repository) => void;
  onOpenSplitSessionForRepository?: (repository: Repository) => void;
  onNewPaneSessionForProject?: (project: Workspace) => void;
  onOpenSplitSessionForProject?: (project: Workspace) => void;
  onPromoteFloatingRepository?: (repository: StandaloneRepo) => void;
  onRemoveFloatingRepository: (repository: StandaloneRepo) => void;
  onRenameRepository?: (repositoryId: number, displayName: string | null) => void | Promise<void>;
  onRebindRepositoryPath?: (repository: Repository, newPath: string) => Promise<Repository>;
  onDetachRepositoryFromProject: (projectId: string, repositoryId: number) => void;
  onReorderRepositoriesInProject?: (projectId: string, repositoryIds: number[]) => void | Promise<void>;
  onReorderWorkspaceRepositories?: (repositoryIds: number[]) => void | Promise<void>;
  onSetWorkspaceRepositoryHidden?: (repositoryId: number, hidden: boolean) => void;
  onShowAllWorkspaceRepositories?: () => void;
  onMoveRepositoryError: (message: string, err: unknown) => void;
  onOpenScheduledTasksForRepository?: (repository: Repository) => void;
  onOpenScheduledTasksForProject?: (project: Workspace) => void;
  onOpenExecutableTasksForProject?: (project: Workspace) => void;
  onOpenExecutableTasksForRepository?: (repository: Repository) => void;
  onStopProjectMainSession?: (projectId: string) => void;
  onStopRepositoryMainSession?: (repository: Repository) => void;
  /** 合并运行面板：会话与运行项 */
  workspaceSessions?: ReadonlyArray<ClaudeSession>;
  activeSessionId?: string | null;
  showWorkspaceRunItems?: boolean;
  employeeMonitorItems?: ReadonlyArray<EmployeeMonitorItem>;
  sessionConversationTaskItems?: ReadonlyArray<SessionConversationTaskItem>;
  teamMonitorItems?: ReadonlyArray<TeamMonitorItem>;
  onSelectSession?: (sessionId: string) => void;
  onRestoreHistorySessionAsMain?: (sessionId: string) => void | Promise<void>;
  onArchiveSession?: (sessionId: string) => void;
  onHistoryDrawerSessionIdChange?: (sessionId: string | null) => void;
  onRefreshHistorySessions?: (scope: {
    repositoryPath: string;
    repositoryName: string;
  }) => void | Promise<void>;
  onStopEmployeeMonitor?: (employeeId: string) => void;
  onStopTeamMonitor?: (workflowId: string) => void;
  onOpenTeamMonitorDetail?: (workflowId: string) => void;
  onCancelSessionFromMonitor?: (sessionId: string) => void;
  onOpenOmcBatchInvocationDetail?: (input: {
    sessionId: string;
    repositoryPath: string;
    invocationKey: string;
  }) => void;
  onCancelOmcDirectBatchInvocation?: (invocationKey: string) => void;
  onStopSessionConversationTask?: (item: SessionConversationTaskItem) => void;
};

function LeftSidebarWorkspaceListSlotInner(props: LeftSidebarWorkspaceListSlotProps) {
  const projectRepositoryState = useProjectRepositorySidebarState({
    projects: props.projects,
    repositories: props.repositories,
    activeProjectId: props.activeProjectId,
    activeRepositoryId: props.activeRepositoryId,
    activeWorkspaceFocus: props.activeWorkspaceFocus,
    onMoveRepositoryToProject: props.onMoveRepositoryToProject,
  });
  const { byId: scheduledTasksByRepoId } = useSidebarScheduledTasksMap(props.repositories);
  const requirementUnsplitByProjectId: Record<string, number> = {};
  const requirementUnsplitByRepoId: Record<number, number> = {};
  const executableTasksByProjectId: Record<string, number> = {};
  const executableTasksByRepoId: Record<number, number> = {};
  const projectTrellisReadyById: Record<string, boolean> = {};
  const repositoryTrellisReadyById: Record<number, boolean> = {};
  const { runningByProjectId, runningByRepositoryId } = useSidebarRunningMainSessionIndicators({
    projects: props.projects,
    repositories: props.repositories,
    sessionsRef: props.sessionsRef,
    sessionsStructureKey: props.sessionsStructureKey,
    repositoryMainSessionBindings: props.repositoryMainSessionBindings,
    claudeProcesses: props.claudeProcesses,
    registryRunningClaudeSessionIds: props.registryRunningClaudeSessionIds,
  });

  const flatRepositories = useMemo(
    () =>
      collectFlatWorkspaceRepositories(
        props.repositories,
        props.floatingRepositories,
        props.workspaceRepositoryOrder,
      ),
    [props.repositories, props.floatingRepositories, props.workspaceRepositoryOrder],
  );
  const runningSessionRepositoryIds = useMemo(
    () =>
      collectRunningSessionRepositoryIds({
        repositories: flatRepositories,
        sessions: props.sessionsRef.current,
        runningMainSessionByRepositoryId: runningByRepositoryId,
        claudeProcesses: props.claudeProcesses,
        registryRunningClaudeSessionIds: props.registryRunningClaudeSessionIds,
      }),
    [
      flatRepositories,
      props.sessionsRef,
      props.sessionsStructureKey,
      runningByRepositoryId,
      props.claudeProcesses,
      props.claudeProcessFingerprint,
      props.registryRunningClaudeSessionIds,
      props.claudeRegistryRunningFingerprint,
    ],
  );

  const flatRepositoriesRef = useRef(flatRepositories);
  flatRepositoriesRef.current = flatRepositories;
  const runningByRepositoryIdRef = useRef(runningByRepositoryId);
  runningByRepositoryIdRef.current = runningByRepositoryId;
  const claudeProcessesRef = useRef(props.claudeProcesses);
  claudeProcessesRef.current = props.claudeProcesses;
  const registryRunningIdsRef = useRef(props.registryRunningClaudeSessionIds);
  registryRunningIdsRef.current = props.registryRunningClaudeSessionIds;
  const workspaceSessionsRef = useRef(props.workspaceSessions);
  workspaceSessionsRef.current = props.workspaceSessions;

  const resolveLiveRunningState = useCallback(() => {
    const live = getClaudeSessionsSnapshot();
    const sessions = live.length
      ? live
      : props.sessionsRef.current.length
        ? props.sessionsRef.current
        : workspaceSessionsRef.current ?? [];
    const runningRepositoryIds = collectRunningSessionRepositoryIds({
      repositories: flatRepositoriesRef.current,
      sessions,
      runningMainSessionByRepositoryId: runningByRepositoryIdRef.current,
      claudeProcesses: claudeProcessesRef.current,
      registryRunningClaudeSessionIds: registryRunningIdsRef.current,
    });
    return {
      sessions,
      runningRepositoryIds,
      claudeProcesses: claudeProcessesRef.current,
      registryRunningClaudeSessionIds: registryRunningIdsRef.current,
    };
  }, [props.sessionsRef]);

  const openScheduledTasksForProject = useCallback(
    (project: ProjectItem) => {
      if (props.onOpenScheduledTasksForProject) {
        props.onOpenScheduledTasksForProject(project);
        return;
      }
      const target = resolveScheduledTasksRepository({
        activeRepository: null,
        activeProject: project,
        activeWorkspaceFocus: "project",
        repositories: props.repositories,
        scheduledTasksByRepoId,
      });
      if (target) {
        props.onOpenScheduledTasksForRepository?.(target);
      }
    },
    [
      props.onOpenScheduledTasksForProject,
      props.onOpenScheduledTasksForRepository,
      props.repositories,
      scheduledTasksByRepoId,
    ],
  );

  return (
    <>
      {props.showLeftSidebarWorkspaceList ? (
        <ProjectRepositoryList
          workspaceSessionSummary={props.workspaceSessionSummary}
          projects={props.projects}
          repositoriesById={projectRepositoryState.repositoriesById}
          floatingRepositories={props.floatingRepositories}
          workspaceRepositoryOrder={props.workspaceRepositoryOrder}
          hiddenWorkspaceRepositoryIds={props.hiddenWorkspaceRepositoryIds}
          activeProjectId={props.activeProjectId}
          activeWorkspaceFocus={props.activeWorkspaceFocus}
          activeRepositoryId={props.activeRepositoryId}
          showRepositoryIconBadgesInWorkspaceList={props.showRepositoryIconBadgesInWorkspaceList}
          pinnedProjectIds={props.pinnedProjectIds}
          expandedProjects={projectRepositoryState.expandedProjects}
          expandedRepositoryIds={projectRepositoryState.expandedRepositoryIds}
          projectDropTargetId={projectRepositoryState.projectDropTargetId}
          repoSidebarDragRef={projectRepositoryState.repoSidebarDragRef}
          onProjectSelect={props.onProjectSelect}
          onRepositorySelect={props.onRepositorySelect}
          onSelectMultiRepoWorkspace={props.onSelectMultiRepoWorkspace}
          onNewSessionForMultiRepoWorkspace={props.onNewSessionForMultiRepoWorkspace}
          onCreateProjectClick={props.onCreateProjectClick}
          onAddFloatingRepositoryClick={props.onAddFloatingRepositoryClick}
          onAddRepositoryToProjectClick={props.onAddRepositoryToProjectClick}
          onReconcileProject={props.onReconcileProject}
          projectTrellisReadyById={projectTrellisReadyById}
          repositoryTrellisReadyById={repositoryTrellisReadyById}
          onToggleProjectExpand={projectRepositoryState.toggleProjectExpand}
          onToggleRepositoryExpand={projectRepositoryState.toggleRepositoryExpand}
          onTogglePinProject={props.onTogglePinProject}
          onRenameProject={props.onRenameProject}
          onDeleteProject={props.onDeleteProject}
          onOpenPromptsProject={props.onOpenPromptsProject}
          onCreateProjectTask={props.onCreateProjectTask}
          onOpenWorkspaceRequirements={props.onOpenWorkspaceRequirements}
          onOpenRepositoryRequirements={props.onOpenRepositoryRequirements}
          onOpenInFinder={props.onOpenInFinder}
          onOpenProjectInFinder={props.onOpenProjectInFinder}
          onOpenInTerminal={props.onOpenInTerminal}
          onOpenProjectInTerminal={props.onOpenProjectInTerminal}
          onOpenRepositoryInBrowser={props.onOpenRepositoryInBrowser}
          openRepositoryInPreferredEditor={props.openRepositoryInPreferredEditor}
          openProjectInPreferredEditor={props.openProjectInPreferredEditor}
          onOpenPromptsRepository={props.onOpenPromptsRepository}
          onOpenRepositoryMainOwner={props.onOpenRepositoryMainOwner}
          onConfigureRepositoryMainSessionRun={props.onConfigureRepositoryMainSessionRun}
          onStartRepositoryRunCommand={props.onStartRepositoryRunCommand}
          onStopRepositoryRunCommand={props.onStopRepositoryRunCommand}
          onConfigureRepositorySddMode={props.onConfigureRepositorySddMode}
          onConfigureRepositoryIconBadge={props.onConfigureRepositoryIconBadge}
          onConfigureProjectSddMode={props.onConfigureProjectSddMode}
          onConfigureRepositoryOpenApp={props.onConfigureRepositoryOpenApp}
          onConfigureProjectOpenApp={props.onConfigureProjectOpenApp}
          onNewPaneSessionForRepository={props.onNewPaneSessionForRepository}
          onOpenSplitSessionForRepository={props.onOpenSplitSessionForRepository}
          onNewPaneSessionForProject={props.onNewPaneSessionForProject}
          onOpenSplitSessionForProject={props.onOpenSplitSessionForProject}
          onPromoteFloatingRepository={props.onPromoteFloatingRepository}
          onJoinFloatingRepository={undefined}
          onRemoveFloatingRepository={props.onRemoveFloatingRepository}
          onRenameRepository={props.onRenameRepository}
          onRebindRepositoryPath={props.onRebindRepositoryPath}
          onDetachRepositoryFromProject={props.onDetachRepositoryFromProject}
          onReorderRepositoriesInProject={props.onReorderRepositoriesInProject}
          onReorderWorkspaceRepositories={props.onReorderWorkspaceRepositories}
          onSetWorkspaceRepositoryHidden={props.onSetWorkspaceRepositoryHidden}
          onShowAllWorkspaceRepositories={props.onShowAllWorkspaceRepositories}
          onMoveRepositoryToProject={undefined}
          onMoveRepositoryToProjectWithExpand={projectRepositoryState.moveRepositoryWithExpand}
          onProjectDropTargetChange={projectRepositoryState.setProjectDropTargetId}
          onClearRepoSidebarDrag={projectRepositoryState.clearRepoSidebarDrag}
          onMoveRepositoryError={props.onMoveRepositoryError}
          scheduledTasksByRepoId={scheduledTasksByRepoId}
          requirementUnsplitByProjectId={requirementUnsplitByProjectId}
          requirementUnsplitByRepoId={requirementUnsplitByRepoId}
          executableTasksByProjectId={executableTasksByProjectId}
          executableTasksByRepoId={executableTasksByRepoId}
          onOpenScheduledTasksForRepository={props.onOpenScheduledTasksForRepository}
          onOpenScheduledTasksForProject={openScheduledTasksForProject}
          onOpenExecutableTasksForProject={props.onOpenExecutableTasksForProject}
          onOpenExecutableTasksForRepository={props.onOpenExecutableTasksForRepository}
          runningMainSessionByProjectId={runningByProjectId}
          runningMainSessionByRepositoryId={runningByRepositoryId}
          runningSessionRepositoryIds={runningSessionRepositoryIds}
          onExpandOnlyRepositories={projectRepositoryState.expandOnlyRepositories}
          resolveLiveRunningState={resolveLiveRunningState}
          onStopProjectMainSession={props.onStopProjectMainSession}
          onStopRepositoryMainSession={props.onStopRepositoryMainSession}
          sectionCollapsed={props.sectionCollapsed}
          onSectionCollapsedChange={props.onSectionCollapsedChange}
          workspaceSessions={props.workspaceSessions}
          activeSessionId={props.activeSessionId}
          showWorkspaceRunItems={props.showWorkspaceRunItems}
          employeeMonitorItems={props.employeeMonitorItems}
          sessionConversationTaskItems={props.sessionConversationTaskItems}
          teamMonitorItems={props.teamMonitorItems}
          onSelectSession={props.onSelectSession}
          onRestoreHistorySessionAsMain={props.onRestoreHistorySessionAsMain}
          onArchiveSession={props.onArchiveSession}
          onHistoryDrawerSessionIdChange={props.onHistoryDrawerSessionIdChange}
          onRefreshHistorySessions={props.onRefreshHistorySessions}
          onStopEmployeeMonitor={props.onStopEmployeeMonitor}
          onStopTeamMonitor={props.onStopTeamMonitor}
          onOpenTeamMonitorDetail={props.onOpenTeamMonitorDetail}
          onCancelSessionFromMonitor={props.onCancelSessionFromMonitor}
          onOpenOmcBatchInvocationDetail={props.onOpenOmcBatchInvocationDetail}
          onCancelOmcDirectBatchInvocation={props.onCancelOmcDirectBatchInvocation}
          onStopSessionConversationTask={props.onStopSessionConversationTask}
        />
      ) : null}
    </>
  );
}

export const LeftSidebarWorkspaceListSlot = memo(
  LeftSidebarWorkspaceListSlotInner,
  (prev, next) => {
    if (
      prev.projects !== next.projects ||
      prev.repositories !== next.repositories ||
      prev.floatingRepositories !== next.floatingRepositories ||
      prev.workspaceRepositoryOrder !== next.workspaceRepositoryOrder ||
      prev.hiddenWorkspaceRepositoryIds !== next.hiddenWorkspaceRepositoryIds ||
      prev.pinnedProjectIds !== next.pinnedProjectIds ||
      prev.workspaceSessionSummary !== next.workspaceSessionSummary ||
      prev.workspaceSessions !== next.workspaceSessions ||
      prev.employeeMonitorItems !== next.employeeMonitorItems ||
      prev.sessionConversationTaskItems !== next.sessionConversationTaskItems ||
      prev.teamMonitorItems !== next.teamMonitorItems
    ) {
      return false;
    }
    return (
      prev.showLeftSidebarWorkspaceList === next.showLeftSidebarWorkspaceList &&
      prev.activeProjectId === next.activeProjectId &&
      prev.activeWorkspaceFocus === next.activeWorkspaceFocus &&
      prev.activeRepositoryId === next.activeRepositoryId &&
      prev.showRepositoryIconBadgesInWorkspaceList === next.showRepositoryIconBadgesInWorkspaceList &&
      prev.sectionCollapsed === next.sectionCollapsed &&
      prev.sessionsStructureKey === next.sessionsStructureKey &&
      prev.repositoryMainSessionBindings === next.repositoryMainSessionBindings &&
      prev.claudeProcessFingerprint === next.claudeProcessFingerprint &&
      prev.claudeRegistryRunningFingerprint === next.claudeRegistryRunningFingerprint &&
      prev.activeSessionId === next.activeSessionId &&
      prev.showWorkspaceRunItems === next.showWorkspaceRunItems
    );
  },
);
