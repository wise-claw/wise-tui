import { RepositoryGroupList, useRepositoryGroups } from "./RepositoryGroupList";
import { closeRepositoryGroup, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import { useWorkspaceRepositoryNumbers } from "../../hooks/useWorkspaceRepositoryNumbers";
import type { MutableRefObject, ReactNode } from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App as AntdApp, Dropdown, Input, Typography } from "antd";
import { CloseOutlined, SearchOutlined } from "@ant-design/icons";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import { LEFT_SIDEBAR_SCROLLING_CLASS } from "../../constants/leftSidebarScrollPerformance";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import { useRepositoryRunCommandRowPinnedMap } from "../../hooks/useRepositoryRunCommandRowPinned";
import { setWorkspacePointerActive } from "../../stores/chromePanelHoverStore";
import type { ReconcileProjectMode } from "../../constants/reconcileProjectMode";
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
import { type SidebarScheduledTasksSummary } from "./useSidebarScheduledTasksMap";
import { type WorkspaceFocus } from "../../utils/workspaceMode";
import { collectFlatWorkspaceRepositories } from "../../utils/repositoryWorkspaceTree";
import { filterVisibleWorkspaceRepositories } from "../../utils/workspaceHiddenRepositories";
import { filterWorkspaceSidebarItems } from "../../utils/workspaceSidebarFilter";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import { useSidebarSessionPreferences } from "../../stores/sidebarSessionPreferencesStore";
import { repositoryFolderBasename } from "../../utils/repositoryType";
import {
  PlusIcon,
  RunningSessionsFocusIcon,
  VisibilityConfigIcon,
} from "./SidebarIcons";
import { WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED } from "../../constants/workspaceSidebarUiEvents";
import { getClaudeSessionsSnapshot } from "../../stores/claudeSessionsLiveStore";
import {
  collectRunningMultiRepoWorkspaceIds,
  collectRunningSessionRepositoryIds,
} from "../../utils/sidebarRunningSessionRepositories";
import {
  FloatingRepositoryRow,
  buildFlatWorkspaceReorderUi,
  type RepositoryReorderUi,
} from "./repositoryRows";
import { setWorkspaceQuickActionsPanelContext } from "../../stores/workspaceQuickActionsPanelStore";
import { LeftSidebarTodosButton } from "./LeftSidebarTodosButton";
import { WorkspaceSettingsDropdown } from "./WorkspaceSettingsDropdown";
import { RepositoryWorkspaceSessionTree } from "./RepositoryWorkspaceSessionTree";
import { projectRepositoryListPropsEqual } from "./projectRepositoryListPropsEqual";
import { MultiRepoWorkspaceRows } from "./MultiRepoWorkspaceRows";
import { useSyncWorkspaceGitDirtyPaths } from "../../stores/workspaceGitDirtyStore";
import {
  openCreateMultiRepoWorkspaceModal,
  setActiveMultiRepoWorkspaceId,
  useMultiRepoWorkspaceStore,
} from "../../stores/multiRepoWorkspaceStore";
import type { MultiRepoWorkspace } from "../../types/multiRepoWorkspace";


const EMPTY_JOINABLE_PROJECTS: Workspace[] = [];
const EMPTY_SIDEBAR_AGENTS: readonly never[] = [];

export interface ProjectRepositoryListProps {
  workspaceSessionSummary?: ReactNode;
  projects: Workspace[];
  repositoriesById: Map<number, Repository>;
  floatingRepositories: StandaloneRepo[];
  workspaceRepositoryOrder?: readonly number[];
  hiddenWorkspaceRepositoryIds?: readonly number[];
  activeProjectId: string | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  activeRepositoryId: number | null;
  showRepositoryIconBadgesInWorkspaceList?: boolean;
  pinnedProjectIds: string[];
  expandedProjects: Set<string>;
  projectDropTargetId: string | null;
  repoSidebarDragRef: MutableRefObject<{ sourceProjectId: string; repositoryId: number } | null>;
  onProjectSelect: (projectId: Workspace["id"]) => void;
  onRepositorySelect: (id: number | null) => void;
  onSelectMultiRepoWorkspace?: (workspace: MultiRepoWorkspace) => void;
  onNewSessionForMultiRepoWorkspace?: (workspace: MultiRepoWorkspace) => void;
  onCreateProjectClick: () => void;
  onAddFloatingRepositoryClick?: () => void;
  onAddRepositoryToProjectClick?: (projectId: Workspace["id"]) => void;
  onReconcileProject?: (projectId: string, mode: ReconcileProjectMode) => void | Promise<void>;
  onToggleProjectExpand: (projectId: string) => void;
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
  onJoinFloatingRepository?: (repository: StandaloneRepo, projectId: string) => void;
  onRemoveFloatingRepository: (repository: StandaloneRepo) => void;
  onRenameRepository?: (repositoryId: number, displayName: string | null) => void | Promise<void>;
  onRebindRepositoryPath?: (repository: Repository, newPath: string) => Promise<Repository>;
  onDetachRepositoryFromProject: (projectId: string, repositoryId: number) => void;
  onReorderRepositoriesInProject?: (projectId: string, repositoryIds: number[]) => void | Promise<void>;
  /** 扁平工作区列表拖拽排序 */
  onReorderWorkspaceRepositories?: (repositoryIds: number[]) => void | Promise<void>;
  onSetWorkspaceRepositoryHidden?: (repositoryId: number, hidden: boolean) => void;
  onShowAllWorkspaceRepositories?: () => void;
  onMoveRepositoryToProject?: (targetProjectId: string, repositoryId: number) => void | Promise<void>;
  onMoveRepositoryToProjectWithExpand: (targetProjectId: string, repositoryId: number) => Promise<void>;
  onProjectDropTargetChange: (projectId: string | null | ((cur: string | null) => string | null)) => void;
  onClearRepoSidebarDrag: () => void;
  onMoveRepositoryError: (message: string, err: unknown) => void;
  projectTrellisReadyById?: Record<string, boolean>;
  repositoryTrellisReadyById?: Record<number, boolean>;
  scheduledTasksByRepoId?: Record<number, SidebarScheduledTasksSummary>;
  requirementUnsplitByProjectId?: Record<string, number>;
  requirementUnsplitByRepoId?: Record<number, number>;
  executableTasksByProjectId?: Record<string, number>;
  executableTasksByRepoId?: Record<number, number>;
  onOpenScheduledTasksForRepository?: (repository: Repository) => void;
  onOpenScheduledTasksForProject?: (project: Workspace) => void;
  onOpenExecutableTasksForProject?: (project: Workspace) => void;
  onOpenExecutableTasksForRepository?: (repository: Repository) => void;
  runningMainSessionByProjectId?: Record<string, boolean>;
  runningMainSessionByRepositoryId?: Record<number, boolean>;
  runningSessionRepositoryIds?: ReadonlySet<number>;
  onExpandOnlyRepositories?: (repositoryIds: Iterable<number>) => void;
  resolveLiveRunningState?: () => {
    sessions: readonly ClaudeSession[];
    runningRepositoryIds: Set<number>;
    claudeProcesses?: ReadonlyArray<Pick<ClaudeHostProcess, "sessionId" | "pid" | "projectPath">>;
    registryRunningClaudeSessionIds?: ReadonlySet<string>;
  };

  onStopProjectMainSession?: (projectId: string) => void;
  onStopRepositoryMainSession?: (repository: Repository) => void;
  sectionCollapsed?: boolean;
  onSectionCollapsedChange?: (collapsed: boolean) => void;
  /** 仓库即工作区：展开的仓库 id */
  expandedRepositoryIds?: Set<number>;
  onToggleRepositoryExpand?: (repositoryId: number) => void;
  /** 会话/运行子树数据 */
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
}

function ProjectRepositoryListInner({
  projects,
  repositoriesById,
  floatingRepositories,
  workspaceRepositoryOrder = [],
  hiddenWorkspaceRepositoryIds = [],
  activeProjectId,
  activeRepositoryId,
  showRepositoryIconBadgesInWorkspaceList = false,
  repoSidebarDragRef,
  onRepositorySelect,
  onSelectMultiRepoWorkspace,
  onNewSessionForMultiRepoWorkspace,
  onCreateProjectClick,
  onAddFloatingRepositoryClick,
  onOpenInFinder,
  onOpenInTerminal,
  onOpenRepositoryInBrowser,
  openRepositoryInPreferredEditor,
  onOpenRepositoryMainOwner,
  onConfigureRepositoryMainSessionRun,
  onStartRepositoryRunCommand,
  onStopRepositoryRunCommand,
  onConfigureRepositorySddMode,
  onConfigureRepositoryIconBadge,
  onConfigureRepositoryOpenApp,
  onNewPaneSessionForRepository,
  onOpenSplitSessionForRepository,
  onRemoveFloatingRepository,
  onRenameRepository,
  onRebindRepositoryPath,
  onReorderWorkspaceRepositories,
  onSetWorkspaceRepositoryHidden,
  onShowAllWorkspaceRepositories,
  onClearRepoSidebarDrag,
  repositoryTrellisReadyById = {},
  scheduledTasksByRepoId = {},
  requirementUnsplitByRepoId = {},
  executableTasksByRepoId = {},
  onOpenScheduledTasksForRepository,
  onOpenRepositoryRequirements,
  onOpenExecutableTasksForRepository,
  runningMainSessionByRepositoryId = {},
  runningSessionRepositoryIds,
  onExpandOnlyRepositories,
  resolveLiveRunningState,
  onStopRepositoryMainSession,
  sectionCollapsed = false,
  onSectionCollapsedChange,
  expandedRepositoryIds,
  onToggleRepositoryExpand,
  workspaceSessionSummary,
  workspaceSessions = [],
  activeSessionId = null,
  showWorkspaceRunItems = true,
  employeeMonitorItems,
  sessionConversationTaskItems,
  teamMonitorItems,
  onSelectSession,
  onRestoreHistorySessionAsMain,
  onArchiveSession,
  onHistoryDrawerSessionIdChange,
  onRefreshHistorySessions,
  onStopEmployeeMonitor,
  onStopTeamMonitor,
  onOpenTeamMonitorDetail,
  onCancelSessionFromMonitor,
  onOpenOmcBatchInvocationDetail,
  onCancelOmcDirectBatchInvocation,
  onStopSessionConversationTask,
}: ProjectRepositoryListProps) {
  const setSectionCollapsed = onSectionCollapsedChange;
  const repositoryListScrollRef = useRef<HTMLDivElement>(null);
  useScrollEndClass(
    repositoryListScrollRef,
    [LEFT_SIDEBAR_SCROLLING_CLASS, "app-repository-list--scrolling"],
    280,
    {
      relieveSidePanelPriority: true,
      relieveWorkspacePriority: true,
    },
  );

  const repositoryGroups = useRepositoryGroups();
  const runCommandRowPinnedMap = useRepositoryRunCommandRowPinnedMap();
  const { message } = AntdApp.useApp();
  const [workspaceDropHint, setWorkspaceDropHint] = useState<RepositoryReorderUi["dropHint"]>(null);
  const [visibilityOpen, setVisibilityOpen] = useState(false);

  const flatRepositories = useMemo(
    () =>
      collectFlatWorkspaceRepositories(
        [...repositoriesById.values()],
        floatingRepositories,
        workspaceRepositoryOrder,
      ),
    [repositoriesById, floatingRepositories, workspaceRepositoryOrder],
  );
  const visibleRepositories = useMemo(
    () => filterVisibleWorkspaceRepositories(flatRepositories, hiddenWorkspaceRepositoryIds),
    [flatRepositories, hiddenWorkspaceRepositoryIds],
  );
  const dirtyCheckPaths = useMemo(
    () => (sectionCollapsed ? [] : visibleRepositories.map((repo) => repo.path)),
    [sectionCollapsed, visibleRepositories],
  );
  useSyncWorkspaceGitDirtyPaths(dirtyCheckPaths);
  const { visible: showRepositoryNumbers } = useWorkspaceRepositoryNumbers();
  const workspaceRowReorderEnabled =
    Boolean(onReorderWorkspaceRepositories) && visibleRepositories.length > 1;
  const handleHideRepository = useCallback(
    (repository: StandaloneRepo) => {
      onSetWorkspaceRepositoryHidden?.(repository.id, true);
    },
    [onSetWorkspaceRepositoryHidden],
  );

  const { globalAgentId } = useGroupNavigation();
  const { workspaces: multiRepoWorkspaces, activeWorkspaceId: activeMultiRepoWorkspaceId } = useMultiRepoWorkspaceStore();

  const onWorkspaceListPointerEnter = useCallback(() => {
    setWorkspacePointerActive(true);
  }, []);
  const onWorkspaceListPointerLeave = useCallback(() => {
    setWorkspacePointerActive(false);
  }, []);

  useEffect(() => {
    return () => {
      setWorkspacePointerActive(false);
    };
  }, []);

  // 快捷操作入口按钮已移除，仍同步上下文供 ⌥Q 打开的中栏面板读取。
  const quickActionsAdditionalRepositoryIds = useMemo(() => {
    const ids = new Set<number>();
    for (const id of repositoriesById.keys()) {
      if (Number.isFinite(id) && id > 0) ids.add(id);
    }
    for (const repo of floatingRepositories) {
      if (Number.isFinite(repo.id) && repo.id > 0) ids.add(repo.id);
    }
    return [...ids];
  }, [repositoriesById, floatingRepositories]);
  const quickActionsCanManage =
    Boolean(activeProjectId?.trim()) ||
    activeRepositoryId != null ||
    projects.length > 0 ||
    repositoriesById.size > 0 ||
    floatingRepositories.length > 0;
  useEffect(() => {
    setWorkspaceQuickActionsPanelContext({
      projectId: activeProjectId,
      repositoryId: activeRepositoryId,
      additionalRepositoryIds: quickActionsAdditionalRepositoryIds,
      canManage: quickActionsCanManage,
    });
  }, [activeProjectId, activeRepositoryId, quickActionsAdditionalRepositoryIds, quickActionsCanManage]);

  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [multiRepoExpandSyncRequest, setMultiRepoExpandSyncRequest] = useState<{
    nonce: number;
    workspaceIds: ReadonlySet<string>;
  } | null>(null);
  const sessionPreferences = useSidebarSessionPreferences();
  const visibleRunningRepositoryIds = useMemo(() => {
    const source =
      runningSessionRepositoryIds ??
      collectRunningSessionRepositoryIds({
        repositories: visibleRepositories,
        sessions: workspaceSessions,
        runningMainSessionByRepositoryId,
      });
    const out = new Set<number>();
    for (const repo of visibleRepositories) {
      if (source.has(repo.id)) out.add(repo.id);
    }
    return out;
  }, [runningSessionRepositoryIds, visibleRepositories, workspaceSessions, runningMainSessionByRepositoryId]);
  const runningMultiRepoWorkspaceIds = useMemo(
    () =>
      collectRunningMultiRepoWorkspaceIds({
        workspaces: multiRepoWorkspaces,
        sessions: workspaceSessions,
      }),
    [multiRepoWorkspaces, workspaceSessions],
  );
  const runningTotalCount = visibleRunningRepositoryIds.size + runningMultiRepoWorkspaceIds.size;
  const isRunningOnlyExpanded =
    !sectionCollapsed &&
    runningTotalCount > 0 &&
    expandedRepositoryIds != null &&
    expandedRepositoryIds.size === visibleRunningRepositoryIds.size &&
    [...visibleRunningRepositoryIds].every((id) => expandedRepositoryIds.has(id));
  const expandRunningTitle =
    runningTotalCount > 0
      ? `展开运行中会话所在仓库并收起其他（${runningTotalCount} 个运行中 · ⌥A / Alt+A）`
      : "展开运行中会话所在仓库并收起其他（⌥A / Alt+A）";

  const handleExpandRunningRepositories = useCallback(() => {
    const liveState = resolveLiveRunningState?.();
    const latestSessions =
      liveState?.sessions ??
      (() => {
        const snapshot = getClaudeSessionsSnapshot();
        return snapshot.length ? snapshot : workspaceSessions;
      })();
    const allRunningRepoIds =
      liveState?.runningRepositoryIds ??
      collectRunningSessionRepositoryIds({
        repositories: flatRepositories,
        sessions: latestSessions,
        runningMainSessionByRepositoryId,
      });
    const targetRepoIds = visibleRepositories
      .filter((repo) => allRunningRepoIds.has(repo.id))
      .map((repo) => repo.id);
    const targetMultiRepoIds = collectRunningMultiRepoWorkspaceIds({
      workspaces: multiRepoWorkspaces,
      sessions: latestSessions,
      claudeProcesses: liveState?.claudeProcesses,
      registryRunningClaudeSessionIds: liveState?.registryRunningClaudeSessionIds,
    });
    const hadExpanded = (expandedRepositoryIds?.size ?? 0) > 0;

    if (sectionCollapsed) setSectionCollapsed?.(false);
    if (filterOpen) {
      setFilterOpen(false);
      setFilterQuery("");
    }
    onExpandOnlyRepositories?.(targetRepoIds);
    setMultiRepoExpandSyncRequest((prev) => ({
      nonce: (prev?.nonce ?? 0) + 1,
      workspaceIds: targetMultiRepoIds,
    }));

    if (targetMultiRepoIds.size > 0 || targetRepoIds.length > 0) {
      const firstMultiRepoId = [...targetMultiRepoIds][0];
      const firstRepoId = targetRepoIds[0];
      requestAnimationFrame(() => {
        const container = repositoryListScrollRef.current;
        if (!container) return;
        const targetEl = firstMultiRepoId
          ? container.querySelector<HTMLElement>(
              `[data-multi-repo-workspace-id="${firstMultiRepoId.replace(/"/g, '\\"')}"]`,
            )
          : firstRepoId != null
            ? container.querySelector<HTMLElement>(
                `.app-repository-row[data-repository-id="${firstRepoId}"]`,
              )
            : null;
        targetEl?.scrollIntoView({ block: "nearest" });
      });
      return;
    }

    if (allRunningRepoIds.size > 0) {
      message.info("正在运行的会话所在仓库当前已隐藏");
    } else if (hadExpanded) {
      message.info("当前没有正在运行的会话，已收起全部仓库");
    } else {
      message.info("当前没有正在运行的会话");
    }
  }, [
    resolveLiveRunningState,
    workspaceSessions,
    flatRepositories,
    runningMainSessionByRepositoryId,
    visibleRepositories,
    multiRepoWorkspaces,
    expandedRepositoryIds,
    sectionCollapsed,
    setSectionCollapsed,
    filterOpen,
    onExpandOnlyRepositories,
    message,
  ]);

  const handleExpandRunningRepositoriesRef = useRef(handleExpandRunningRepositories);
  handleExpandRunningRepositoriesRef.current = handleExpandRunningRepositories;

  useEffect(() => {
    const onRequest = () => {
      handleExpandRunningRepositoriesRef.current();
    };
    window.addEventListener(WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED, onRequest);
    return () =>
      window.removeEventListener(WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED, onRequest);
  }, []);
  const sidebarFilter = useMemo(
    () =>
      filterWorkspaceSidebarItems({
        query: filterOpen ? filterQuery : "",
        repositories: visibleRepositories,
        sessions: workspaceSessions,
        agents: EMPTY_SIDEBAR_AGENTS,
        sessionPreferences,
      }),
    [filterOpen, filterQuery, visibleRepositories, workspaceSessions, sessionPreferences],
  );
  const displayedRepositories = sidebarFilter.active ? sidebarFilter.repositories : visibleRepositories;
  const toggleFilter = useCallback(() => {
    setFilterOpen((prev) => {
      const next = !prev;
      if (next && sectionCollapsed) setSectionCollapsed?.(false);
      if (!next) setFilterQuery("");
      return next;
    });
  }, [sectionCollapsed, setSectionCollapsed]);

  return (
    <>
      <div
        className="app-repository-header"
        onClick={setSectionCollapsed ? () => setSectionCollapsed(!sectionCollapsed) : undefined}
        style={setSectionCollapsed ? { cursor: 'pointer' } : undefined}
      >
        <div className="app-repository-header-main">
          <Typography.Text className="app-repository-header-title">工作区</Typography.Text>
          {workspaceSessionSummary}
        </div>
        <div
          className="app-repository-header-actions"
          onClick={(e) => { e.stopPropagation(); }}
        >
          <LeftSidebarTodosButton onlyWhenHasIncomplete />
          <DeferredHoverTooltip title={expandRunningTitle}>
            <button
              type="button"
              title={expandRunningTitle}
              className={`app-repository-header-btn${isRunningOnlyExpanded ? " app-repository-header-btn--active" : ""}`}
              aria-label={expandRunningTitle}
              aria-pressed={isRunningOnlyExpanded}
              onClick={handleExpandRunningRepositories}
            >
              <RunningSessionsFocusIcon hasRunning={runningTotalCount > 0} />
            </button>
          </DeferredHoverTooltip>
          <DeferredHoverTooltip title={filterOpen ? "关闭筛选（Esc）" : "筛选仓库或会话"}>
            <button
              type="button"
              title={filterOpen ? "关闭筛选（Esc）" : "筛选仓库或会话"}
              className={`app-repository-header-btn${filterOpen ? " app-repository-header-btn--active" : ""}`}
              aria-label="筛选仓库或会话"
              aria-pressed={filterOpen}
              onClick={toggleFilter}
            >
              <SearchOutlined style={{ fontSize: 12 }} />
            </button>
          </DeferredHoverTooltip>
          <Dropdown trigger={["click"]} menu={{ items: [
            ...(onAddFloatingRepositoryClick ? [{ key: "repository", label: "添加仓库" }] : []),
            { key: "multi-repo-workspace", label: "新建多仓工作区" },
          ], onClick: ({ key }) => {
            if (key === "repository") onAddFloatingRepositoryClick?.();
            if (key === "multi-repo-workspace") {
              openCreateMultiRepoWorkspaceModal(activeRepositoryId != null ? [activeRepositoryId] : []);
            }
          } }}>
            <button type="button" title="添加" className="app-repository-header-btn" aria-label="添加">
              <PlusIcon />
            </button>
          </Dropdown>
          <WorkspaceSettingsDropdown
            open={visibilityOpen}
            onOpenChange={setVisibilityOpen}
            repositories={flatRepositories}
            hiddenIds={hiddenWorkspaceRepositoryIds}
            onSetHidden={onSetWorkspaceRepositoryHidden ? (id, hidden) => onSetWorkspaceRepositoryHidden(id, hidden) : undefined}
            onShowAll={onShowAllWorkspaceRepositories}
            sectionCollapsed={sectionCollapsed}
            onToggleSectionCollapsed={setSectionCollapsed ? () => setSectionCollapsed(!sectionCollapsed) : undefined}
          />
        </div>
      </div>

      {!sectionCollapsed && filterOpen ? (
        <div className="app-workspace-sidebar-filter">
          <Input
            size="small"
            autoFocus
            value={filterQuery}
            placeholder="筛选仓库或会话…"
            aria-label="筛选仓库或会话"
            prefix={<SearchOutlined className="app-workspace-sidebar-filter__icon" />}
            suffix={
              filterQuery ? (
                <button
                  type="button"
                  className="app-workspace-sidebar-filter__clear"
                  aria-label="清空筛选"
                  onClick={() => setFilterQuery("")}
                >
                  <CloseOutlined />
                </button>
              ) : null
            }
            onChange={(event) => setFilterQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setFilterQuery("");
                setFilterOpen(false);
              }
            }}
          />
        </div>
      ) : null}

      {!sectionCollapsed ? (
      <div
        className={
          showRepositoryIconBadgesInWorkspaceList
            ? "app-repository-list"
            : "app-repository-list app-repository-list--hide-icon-badges"
        }
        ref={repositoryListScrollRef}
        onMouseEnter={onWorkspaceListPointerEnter}
        onMouseLeave={onWorkspaceListPointerLeave}
      >
        <MultiRepoWorkspaceRows
          repositories={flatRepositories}
          sessions={workspaceSessions}
          activeSessionId={activeSessionId}
          filterQuery={filterOpen ? filterQuery : ""}
          expandOnlySyncRequest={multiRepoExpandSyncRequest}
          onSelectMultiRepoWorkspace={onSelectMultiRepoWorkspace}
          onNewSessionForMultiRepoWorkspace={onNewSessionForMultiRepoWorkspace}
          onSelectSession={onSelectSession}
          onArchiveSession={onArchiveSession}
        />
        {displayedRepositories.map((repository, index) => {
          const expanded = sidebarFilter.active
            ? sidebarFilter.autoExpandRepositoryIds.has(repository.id) ||
              (expandedRepositoryIds != null && expandedRepositoryIds.has(repository.id))
            : expandedRepositoryIds == null
              ? false
              : expandedRepositoryIds.has(repository.id);
          const repoSessionsForTree = sidebarFilter.active
            ? (sidebarFilter.matchedSessionsByRepoPath.get(normalizeRepositoryPathKey(repository.path)) ?? workspaceSessions)
            : workspaceSessions;
          const reorderUi: RepositoryReorderUi | undefined = workspaceRowReorderEnabled && !sidebarFilter.active
            ? buildFlatWorkspaceReorderUi({
                repository,
                flatRepositories: visibleRepositories,
                rowReorderEnabled: workspaceRowReorderEnabled,
                dropHint: workspaceDropHint,
                setDropHint: setWorkspaceDropHint,
                repoSidebarDragRef,
                onRepoSidebarDragEnd: onClearRepoSidebarDrag,
                onReorderWorkspaceRepositories,
                messageError: message.error,
              })
            : undefined;
          return (
            <FloatingRepositoryRow
              key={repository.id}
              repositoryNumber={showRepositoryNumbers ? index + 1 : undefined}
              repository={repository}
              isActiveRepository={!globalAgentId && !activeMultiRepoWorkspaceId && repository.id === activeRepositoryId}
              joinableProjects={EMPTY_JOINABLE_PROJECTS}
              onRepositorySelect={(id) => { closeRepositoryGroup(); setActiveMultiRepoWorkspaceId(null); onRepositorySelect(id); }}
              onOpenInFinder={onOpenInFinder}
              onOpenInTerminal={onOpenInTerminal}
              onOpenRepositoryInBrowser={onOpenRepositoryInBrowser}
              onOpenRepositoryInEditor={openRepositoryInPreferredEditor}
              onConfigureRepositoryOpenApp={onConfigureRepositoryOpenApp}
              onOpenRepositoryMainOwner={onOpenRepositoryMainOwner}
              onConfigureRepositoryMainSessionRun={onConfigureRepositoryMainSessionRun}
              onStartRepositoryRunCommand={onStartRepositoryRunCommand}
              onStopRepositoryRunCommand={onStopRepositoryRunCommand}
              onConfigureSddMode={onConfigureRepositorySddMode}
              onConfigureRepositoryIconBadge={onConfigureRepositoryIconBadge}
              showRepositoryIconBadgesInWorkspaceList={showRepositoryIconBadgesInWorkspaceList}
              onNewPaneSession={onNewPaneSessionForRepository ? (repo) => { closeRepositoryGroup(); onNewPaneSessionForRepository(repo); } : undefined}
              onOpenSplitSession={onOpenSplitSessionForRepository ? (repo) => { closeRepositoryGroup(); onOpenSplitSessionForRepository(repo); } : undefined}
              onPromoteToNewProject={undefined}
              onJoinExistingProject={undefined}
              onRemove={onRemoveFloatingRepository}
              onRename={onRenameRepository ? (repo, displayName) => onRenameRepository(repo.id, displayName) : undefined}
              onRebindPath={onRebindRepositoryPath}
              onHide={onSetWorkspaceRepositoryHidden ? handleHideRepository : undefined}
              trellisReady={repositoryTrellisReadyById[repository.id] === true}
              scheduledTasksTotalCount={scheduledTasksByRepoId[repository.id]?.total ?? 0}
              scheduledTasksEnabledCount={scheduledTasksByRepoId[repository.id]?.enabled ?? 0}
              requirementUnsplitCount={requirementUnsplitByRepoId[repository.id] ?? 0}
              executableTaskCount={executableTasksByRepoId[repository.id] ?? 0}
              onOpenScheduledTasks={onOpenScheduledTasksForRepository}
              onOpenRequirements={onOpenRepositoryRequirements}
              onOpenExecutableTasks={onOpenExecutableTasksForRepository}
              mainSessionRunning={runningMainSessionByRepositoryId[repository.id] === true}
              onStopMainSession={
                onStopRepositoryMainSession
                  ? () => onStopRepositoryMainSession(repository)
                  : undefined
              }
              pinnedRunCommandRowActions={runCommandRowPinnedMap[repository.id] === true}
              expanded={expanded}
              onToggleExpand={
                onToggleRepositoryExpand
                  ? () => onToggleRepositoryExpand(repository.id)
                  : undefined
              }
              repositoryReorder={reorderUi}
            >
              {expanded ? <RepositoryGroupList onChanged={repositoryGroups.retry} activeSessionId={activeSessionId} groups={repositoryGroups.groups} repositoryId={repository.id} onActivate={() => onRepositorySelect(repository.id)} /> : null}
              {expanded ? (
                <RepositoryWorkspaceSessionTree
                  repositoryPath={repository.path}
                  repositoryName={repositoryFolderBasename(repository)}
                  sessions={repoSessionsForTree}
                  activeSessionId={activeSessionId}
                  showRunItems={showWorkspaceRunItems}
                  employeeMonitorItems={employeeMonitorItems}
                  sessionConversationTaskItems={sessionConversationTaskItems}
                  teamMonitorItems={teamMonitorItems}
                  onSelectSession={(id) => { closeRepositoryGroup(); onSelectSession?.(id); }}
                  onRestoreHistorySessionAsMain={onRestoreHistorySessionAsMain}
                  onArchiveSession={onArchiveSession}
                  onHistoryDrawerSessionIdChange={onHistoryDrawerSessionIdChange}
                  onRefreshHistorySessions={onRefreshHistorySessions}
                  onStopEmployeeMonitor={onStopEmployeeMonitor}
                  onStopTeamMonitor={onStopTeamMonitor}
                  onOpenTeamMonitorDetail={onOpenTeamMonitorDetail}
                  onCancelSessionFromMonitor={onCancelSessionFromMonitor}
                  onOpenOmcBatchInvocationDetail={onOpenOmcBatchInvocationDetail}
                  onCancelOmcDirectBatchInvocation={onCancelOmcDirectBatchInvocation}
                  onStopSessionConversationTask={onStopSessionConversationTask}
                />
              ) : null}
            </FloatingRepositoryRow>
          );
        })}
        {repositoryGroups.error && <div className="repository-group-error" role="alert">群组加载失败：{repositoryGroups.error}<button type="button" onClick={repositoryGroups.retry}>重试</button></div>}
        {sidebarFilter.active && displayedRepositories.length === 0 ? (
          <div className="app-workspace-sidebar-filter__empty" role="status">
            <span>没有匹配的仓库或会话</span>
            <button
              type="button"
              className="app-workspace-sidebar-filter__reset"
              onClick={() => setFilterQuery("")}
            >
              清空筛选
            </button>
          </div>
        ) : null}
        {!sidebarFilter.active && visibleRepositories.length === 0 && (
          <div
            className="app-repository-item app-repository-item--add"
            onClick={
              flatRepositories.length > 0 && onSetWorkspaceRepositoryHidden
                ? () => setVisibilityOpen(true)
                : onAddFloatingRepositoryClick ?? onCreateProjectClick
            }
          >
            <span className="app-repository-add-icon">
              {flatRepositories.length > 0 ? <VisibilityConfigIcon /> : <PlusIcon />}
            </span>
            <span className="app-repository-add-text">
              {flatRepositories.length > 0 ? "已隐藏全部仓库" : "添加仓库"}
            </span>
          </div>
        )}
      </div>
      ) : null}
    </>
  );
}

export const ProjectRepositoryList = memo(
  ProjectRepositoryListInner,
  projectRepositoryListPropsEqual,
);
