import { resolveAgentPanelContext } from "./LeftSidebar/agentRepositoryPanel";
import { useGroupNavigation } from "../stores/collabGroupNavigationStore";
import {
  openEditMultiRepoWorkspaceModal,
  setActiveMultiRepoWorkspaceId,
  useActiveMultiRepoWorkspace,
} from "../stores/multiRepoWorkspaceStore";
import { resolveMultiRepoGitPanelEntries } from "../utils/multiRepoWorkspace";
import { getCollabAgent } from "../services/collaboration";
import { WISE_GIT_PANEL_FOCUS_REQUESTED } from "../constants/gitPanelEvents";
import { useRepositoryNumberShortcuts } from "../hooks/useRepositoryNumberShortcuts";
import { collectFlatWorkspaceRepositories } from "../utils/repositoryWorkspaceTree";
import { filterVisibleWorkspaceRepositories } from "../utils/workspaceHiddenRepositories";
import { WISE_REPOSITORY_CARD_ACTION, type RepositoryCardActionDetail } from "../constants/repositoryCardEvents";
import { App as AntdApp, Layout } from "antd";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { ProjectItem, Repository } from "../types";
import { repositoryFolderBasename } from "../utils/repositoryType";
import {
  globalWorkspaceToTreeSelection,
  resolveGitPanelRepositoryEntries,
  resolveWorkspaceRepositoryTreeSelectionView,
  type WorkspaceRepositoryTreeSelection,
} from "../utils/workspaceRepositoryTreeSelect";
import { normalizeSessionRepositoryPath } from "../utils/sessionHistoryScope";
import { requestWorkspaceRepositorySync } from "../constants/workspaceRepositoryEvents";
import { resolveWorkspaceRootPath } from "../utils/projectSessionAnchor";
import { resolveRepositoryForSession } from "../utils/repositoryMainSessionBinding";
import { resolveWorkspaceMode, shouldRevealWorkspaceListOnRestore } from "../utils/workspaceMode";
import { findSessionByTabOrClaudeId } from "../utils/claudeSessionSelection";
import {
  resolveClaudeProjectSkillsScopePath,
  shouldKeepProjectFocusWhenSwitchingSession,
} from "../utils/workspaceSelectionState";
import { runWhenIdle } from "../utils/deferIdle";
import { prefetchRepositoryFiles, prefetchNeighborRepositoryWorkspaces } from "../services/repositoryWorkspacePrefetch";
import {
  WISE_EXPLORER_FOCUS_REQUESTED,
  requestExplorerCollapseToggle,
  requestExplorerFocus,
  type ExplorerFocusRequestedDetail,
} from "../constants/explorerUiEvents";
import { MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX } from "../constants/mainLayoutWidths";
import { WORKSPACE_LIST_ROW_HEIGHT_PX, isWorkspaceListVisibleRowsUnlimited } from "../constants/workspaceListLayout";
import {
  LEFT_SIDEBAR_SECTION_ORDER_DEFAULT,
  LEFT_SIDEBAR_SECTION_ORDER_WORKSPACE_BOTTOM,
  leftSidebarSectionOrderIndex,
  normalizeLeftSidebarSectionOrder,
  type LeftSidebarSectionId,
} from "../constants/leftSidebarSectionOrder";
import { DEFAULT_WORKSPACE_BOOTSTRAP_SELECTION } from "../constants/workspaceBootstrapAddons";
import { useWorkspaceListVisibleRows } from "../hooks/useWorkspaceListVisibleRows";
import {
  persistLeftSidebarSectionReorder,
} from "../hooks/useLeftSidebarSectionOrder";
import { stopClaudeMainSession } from "../services/stopClaudeMainSession";
import {
  projectMainSessionBindingKey,
  resolveBoundMainSessionId,
  resolveMainOwnerAgentNameForRepositoryPath,
  resolveRepositoryMainSessionId,
} from "../utils/repositoryMainSessionBinding";
import { pickFolder } from "../services/repository";
import {
  pathIsAccessibleDirectoryCached,
  readPathAccessibilityCache,
} from "../utils/pathAccessibilityCache";
import {
  OPEN_WORKSPACE_ERROR,
  openWorkspaceWithStoredPreference,
} from "../services/openWorkspaceWithPreference";
import { TaskCardsNav } from "./TaskCardsNav";
import { LeftSidebarTopbar } from "./LeftSidebar/LeftSidebarTopbar";
import { LeftSidebarHubQuickEntries } from "./LeftSidebar/LeftSidebarHubQuickEntries";
import type { GitPanelOpenFileOptions } from "./GitPanel/types";
import {
  readLeftWorkspaceListCollapsedFromStorage,
  writeLeftWorkspaceListCollapsedToStorage,
  readLeftMonitorPanelCollapsedFromStorage,
  writeLeftMonitorPanelCollapsedToStorage,
  readLeftRequirementsPanelCollapsedFromStorage,
  writeLeftRequirementsPanelCollapsedToStorage,
  readLeftBottomTabFromStorage,
  readLeftFilesExplorerCollapsedFromStorage,
  writeLeftBottomTabToStorage,
  writeLeftFilesExplorerCollapsedToStorage,
  type LeftBottomTab,
} from "./LeftSidebar/sidebarStorage";
import { saveRepoPanelPlacementToStore } from "../services/wiseDefaultConfigStore";
import { ProjectNameModals } from "./LeftSidebar/ProjectNameModals";
import { RepositoryAssociateModal } from "./LeftSidebar/RepositoryAssociateModal";
import { RepositorySddModeModal } from "./LeftSidebar/RepositorySddModeModal";
import { RepositoryIconBadgeModal } from "./LeftSidebar/RepositoryIconBadgeModal";
import { WorkspaceSddModeModal } from "./LeftSidebar/WorkspaceSddModeModal";
import { WorkspaceSessionSwitcher, WorkspaceSessionSummary, useSessionSwitchShortcuts, type SessionActivityGroup } from "./LeftSidebar/WorkspaceSessionSwitcher";
import { setLeftSidebarFilesActive } from "../stores/leftSidebarFilesViewStore";
import { LeftSidebarWorkspaceListSlot } from "./LeftSidebar/LeftSidebarWorkspaceListSlot";
import {
  buildClaudeProcessFingerprint,
  buildClaudeRegistryRunningFingerprint,
} from "./LeftSidebar/leftSidebarWorkspaceListSlotPropsEqual";
import { LeftSidebarRepoPanelBottomSlot } from "./LeftSidebar/LeftSidebarRepoPanelBottomSlot";
import {
  deriveRepoPanelRenderState,
} from "./LeftSidebar/repoPanelPlacement";
import type { LeftSidebarProps } from "./LeftSidebar/types";
import { useRepositoryAssociateModalController } from "./LeftSidebar/useRepositoryAssociateModalController";
import { useProjectSddModeModalController } from "./LeftSidebar/useProjectSddModeModalController";
import { useRepositorySddModeModalController } from "./LeftSidebar/useRepositorySddModeModalController";
import { useRepositoryIconBadgeModalController } from "./LeftSidebar/useRepositoryIconBadgeModalController";
import { useClaudeProcessWorkspaceLabelCache } from "../hooks/useClaudeProcessWorkspaceLabelCache";
import { useSystemResourceSessions } from "./LeftSidebar/useSystemResourceSessions";
import {
  LeftSidebarMonitorPanelSlot,
  preloadLeftSidebarMonitorPanel,
} from "./LeftSidebar/LeftSidebarMonitorPanelSlot";
import { LeftSidebarRequirementsPanelSlot } from "./LeftSidebar/LeftSidebarRequirementsPanelSlot";
import { LeftSidebarSortableSection } from "./LeftSidebar/LeftSidebarSortableSection";
import { prefetchClaudeCodeToolsSurface } from "./ClaudeSessions/prefetchClaudeCodeToolsSurface";
import { useChromePanelHoverHandlers } from "../hooks/useChromePanelHoverHandlers";
import { useRepositoryActionShortcuts } from "../hooks/useRepositoryActionShortcuts";
import { useMonitorSidebarFingerprints } from "../hooks/useMonitorSessionsForOverview";
import "./GitPanel/index.css";
import "./LeftSidebar/leftSidebarListPerformance.css";
import "./LeftSidebar/LeftSidebarVisualPolish.css";

const gitPanelChunk = import("./GitPanel");

export function LeftSidebar({
  dark,
  collapsed,
  siderWidth = MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX,
  parked = false,
  projects,
  activeProjectId,
  activeWorkspaceFocus = "repository",
  repositories,
  activeRepositoryId,
  executionToolsEngine,
  executionToolsSessionId,
  executionToolsRepositoryPath,
  authorDisabled,
  authorDisabledTooltip,
  onOpenAuthor,
  leftSidebarHubQuickEntryIds = [],
  showLeftSidebarMonitorPanel = false,
  showLeftSidebarWorkspaceList = true,
  showLeftSidebarRequirementsPanel = false,
  leftSidebarSectionOrder: leftSidebarSectionOrderProp,
  workspaceListPlacement = "top",
  showRepositoryIconBadgesInWorkspaceList = false,
  mcpHubActive = false,
  onOpenMcpHub,
  skillsHubActive = false,
  onOpenSkillsHub,
  automationHubActive = false,
  onOpenAutomationHub,
  assistantsHubActive = false,
  onOpenAssistantsHub,
  claudePluginsHubActive = false,
  onOpenClaudePluginsHub,
  workspaceCreateRequest,
  standaloneRepoAddRequest,
  onProjectSelect,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  pinnedProjectIds,
  onTogglePinProject,
  onReconcileProject,
  onReconcileRepositoryChildren,
  repositoryChildrenByParentPath = {},
  onAddFloatingRepository,
  onAddRepositoryToProject,
  onPromoteFloatingRepositoryToProject,
  floatingRepositories = [],
  workspaceRepositoryOrder = [],
  hiddenWorkspaceRepositoryIds = [],
  onSetWorkspaceRepositoryHidden,
  onShowAllWorkspaceRepositories,
  onRemoveRepository,
  onRenameRepository,
  onRebindRepositoryPath,
  onDetachRepositoryFromProject,
  onUpdateRepositorySddMode,
  onUpdateRepositoryIconBadge,
  onUpdateProjectSddMode,
  onUpdateRepositoryOpenAppId,
  onUpdateProjectOpenAppId,
  onNewPaneSessionForRepository,
  onOpenSplitSessionForRepository,
  onNewPaneSessionForProject,
  onOpenSplitSessionForProject,
  onReorderRepositoriesInProject,
  onReorderWorkspaceRepositories,
  onMoveRepositoryToProject,
  onRepositorySelect,
  onSelectMultiRepoWorkspace,
  onNewSessionForMultiRepoWorkspace,
  onOpenInFinder,
  onOpenProjectInFinder,
  onOpenInTerminal,
  onOpenProjectInTerminal,
  onOpenRepositoryInBrowser,
  onOpenScheduledTasksForRepository: onOpenScheduledTasksForRepositoryProp,
  onOpenScheduledTasksForProject: onOpenScheduledTasksForProjectProp,
  onCreateProjectTask,
  onCreateRepositoryTask,
  onOpenWorkspaceRequirements,
  onOpenRepositoryRequirements: onOpenRepositoryRequirementsProp,
  onOpenPromptsProject,
  onOpenPromptsRepository,
  onOpenRepositoryMainOwner,
  onConfigureRepositoryMainSessionRun,
  onStartRepositoryRunCommand,
  onStopRepositoryRunCommand,
  sessions,
  sessionsStructureKey,
  sessionsLiveRef,
  monitorPanelSessions,
  repositoryMainSessionBindings,
  activeSessionId,
  onSelectSession: _onSelectSession,
  sessionConversationTaskItems,
  onStopSessionConversationTask,
  executionEnvironmentDispatchHistoryDays,
  onExecutionEnvironmentDispatchHistoryDaysChange,
  executionEnvironmentDispatchHistoryDaysSaving = false,
  employees: _employees = [],
  employeeTaskCounts: _employeeTaskCounts = [],
  workflowTemplates: _workflowTemplates = [],
  workflowGraphsByWorkflowId: _workflowGraphsByWorkflowId = {},
  onMoveEmployee: _onMoveEmployee,
  onCancelSessionFromMonitor,
  onOpenTaskDetailFromMonitor,
  onReloadFullDiskTranscript,
  onRefreshHistorySessions,
  projectId,
  employeeMonitorItems = [],
  repositoryMemberMonitorItems = [],
  teamMonitorItems = [],
  monitorActiveTarget,
  onOpenTeamMonitorDetail,
  onOpenEmployeeConfig,
  onOpenWorkflowConfig,
  onStopEmployeeMonitor,
  onStopTeamMonitor,
  hideEmployeeUi = false,
  onOpenOmcBatchInvocationDetail,
  onCancelOmcDirectBatchInvocation,
  onCompactSessionHistory,
  historyDrawerSessionId,
  onHistoryDrawerSessionIdChange,
  onRestoreHistorySessionAsMain,
  onArchiveWorkspaceSession,
  onCreateTerminalEmployeeSession,
  onResumeSession,
  onPrepareSessionForMonitorDrawer,
  onRespondToQuestion,
  onDismissQuestion,
  onRespondToPermission,
  onToggleTodo,
  onSendFollowup,
  onRestoreRevert,
  onClearFollowups,
  onClearRevertItems,
  activeRepositoryPath,
  activeRepositoryName,
  onOpenActiveRepositoryFile,
  gitPanelPlacement = "visible",
  filesPanelPlacement = "visible",
  repoPanelSplitMode = false,
  repoPanelRightRailAvailable = true,
  fileTreeRailOpen = false,
  onToggleFileTreeRail,
  onWorkspaceFileTreeRailContextChange,
  taskCardsNavProps,
}: LeftSidebarProps) {
  const { message, modal } = AntdApp.useApp();
  const chromePanelHoverHandlers = useChromePanelHoverHandlers("left");

  const leftSidebarSectionOrder = useMemo(
    () =>
      normalizeLeftSidebarSectionOrder(
        leftSidebarSectionOrderProp ??
          (workspaceListPlacement === "bottom"
            ? LEFT_SIDEBAR_SECTION_ORDER_WORKSPACE_BOTTOM
            : LEFT_SIDEBAR_SECTION_ORDER_DEFAULT),
      ),
    [leftSidebarSectionOrderProp, workspaceListPlacement],
  );

  const sectionOrderIndex = useCallback(
    (id: LeftSidebarSectionId) => leftSidebarSectionOrderIndex(leftSidebarSectionOrder, id),
    [leftSidebarSectionOrder],
  );

  const handleSectionReorder = useCallback(
    (fromId: LeftSidebarSectionId, toId: LeftSidebarSectionId, placeAfter: boolean) => {
      void persistLeftSidebarSectionReorder(leftSidebarSectionOrder, fromId, toId, placeAfter).catch(
        (err: unknown) => {
          message.error(`调整左栏分区顺序失败：${err instanceof Error ? err.message : String(err)}`);
        },
      );
    },
    [leftSidebarSectionOrder, message],
  );

  const openPathInPreferredEditor = useCallback(
    (
      path: string | null | undefined,
      emptyMessage: string,
      scopeOpenAppId?: string | null,
    ) => {
      const trimmed = path?.trim() ?? "";
      if (!trimmed) {
        message.warning(emptyMessage);
        return;
      }
      void openWorkspaceWithStoredPreference(trimmed, undefined, scopeOpenAppId).catch((err: unknown) => {
        const code = err instanceof Error ? err.message : "";
        if (code === OPEN_WORKSPACE_ERROR.NOT_CONFIGURED) {
          message.warning("未配置可用的编辑器或命令，请在中栏顶部「打开方式」中选择");
        } else if (code === OPEN_WORKSPACE_ERROR.EMPTY_PATH) {
          message.warning(emptyMessage);
        } else if (code === OPEN_WORKSPACE_ERROR.NO_TARGET) {
          message.warning("未找到可用的打开方式");
        } else {
          message.error("编辑器打开失败");
          console.error(err);
        }
      });
    },
    [message],
  );

  const openRepositoryInPreferredEditor = useCallback(
    (repository: Repository) => {
      openPathInPreferredEditor(repository.path, "仓库路径为空", repository.openAppId);
    },
    [openPathInPreferredEditor],
  );

  useRepositoryActionShortcuts({
    activeRepositoryId,
    repositories,
    onOpenInFinder,
    onOpenInTerminal,
    openRepositoryInPreferredEditor,
  });

  const openProjectInPreferredEditor = useCallback(
    (project: ProjectItem) => {
      const path = resolveWorkspaceRootPath({
        scope: "project",
        project,
        repositories,
        projects,
      });
      openPathInPreferredEditor(
        path,
        "无法解析工作区目录，请先配置工作区根目录或关联仓库",
        project.openAppId,
      );
    },
    [openPathInPreferredEditor, projects, repositories],
  );

  const handleConfigureRepositoryOpenApp = useCallback(
    (repository: Repository, openAppId: string | null) => {
      if (!onUpdateRepositoryOpenAppId) return;
      void Promise.resolve(onUpdateRepositoryOpenAppId(repository.id, openAppId)).catch(
        (err: unknown) => {
          message.error(err instanceof Error ? err.message : "打开方式配置失败");
        },
      );
    },
    [message, onUpdateRepositoryOpenAppId],
  );

  useEffect(() => {
    const handleCardAction = (event: Event) => {
      const detail = (event as CustomEvent<RepositoryCardActionDetail>).detail;
      if (!detail || detail.action === "files") return;
      const repository = repositories.find(repo => repo.id === detail.entry.repositoryId && repo.path === detail.entry.path);
      if (!repository) {
        message.warning("仓库已不可用，请刷新工作区");
        return;
      }
      switch (detail.action) {
        case "terminal": onOpenInTerminal?.(repository); break;
        case "editor": openRepositoryInPreferredEditor(repository); break;
        case "session": onNewPaneSessionForRepository?.(repository); break;
        case "configure-editor": handleConfigureRepositoryOpenApp(repository, detail.openAppId); break;
      }
    };
    window.addEventListener(WISE_REPOSITORY_CARD_ACTION, handleCardAction);
    return () => window.removeEventListener(WISE_REPOSITORY_CARD_ACTION, handleCardAction);
  }, [repositories, message, onOpenInTerminal, openRepositoryInPreferredEditor, onNewPaneSessionForRepository, handleConfigureRepositoryOpenApp]);

  const handleConfigureProjectOpenApp = useCallback(
    (project: ProjectItem, openAppId: string | null) => {
      if (!onUpdateProjectOpenAppId) return;
      void Promise.resolve(onUpdateProjectOpenAppId(project.id, openAppId)).catch((err: unknown) => {
        message.error(err instanceof Error ? err.message : "打开方式配置失败");
      });
    },
    [message, onUpdateProjectOpenAppId],
  );

  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [createProjectRootPath, setCreateProjectRootPath] = useState("");
  const [createProjectSubmitting, setCreateProjectSubmitting] = useState(false);
  const [workspaceBootstrapSelection, setWorkspaceBootstrapSelection] = useState(
    () => ({ ...DEFAULT_WORKSPACE_BOOTSTRAP_SELECTION }),
  );
  const [projectNameInput, setProjectNameInput] = useState("");
  const [editProject, setEditProject] = useState<ProjectItem | null>(null);
  /** 待升格为新项目的游离 repo（菜单触发后弹出输入项目名 modal）。 */
  const [promotingFloatingRepo, setPromotingFloatingRepo] = useState<Repository | null>(null);
  const [promotingFloatingRepoName, setPromotingFloatingRepoName] = useState("");
  const [repositoryFileTreeSearch, setRepositoryFileTreeSearch] = useState("");
  /** 左下 Git/文件 Tab 目录上下文：仅切换面板目录，不联动全局工作区/会话。 */
  const [repoPanelTreeSelection, setRepoPanelTreeSelection] =
    useState<WorkspaceRepositoryTreeSelection | null>(null);
  const lastSyncedGlobalSelectionKeyRef = useRef<string | null>(null);
  const sessionsLatestRef = sessionsLiveRef;
  const [workspaceListSectionCollapsed, setWorkspaceListSectionCollapsed] = useState(
    readLeftWorkspaceListCollapsedFromStorage,
  );
  const [monitorPanelSectionCollapsed, setMonitorPanelSectionCollapsed] = useState(
    readLeftMonitorPanelCollapsedFromStorage,
  );
  const [requirementsPanelSectionCollapsed, setRequirementsPanelSectionCollapsed] = useState(
    readLeftRequirementsPanelCollapsedFromStorage,
  );
  const [leftBottomTab, setLeftBottomTab] = useState<LeftBottomTab>(readLeftBottomTabFromStorage);
  const repoPanelRenderState = useMemo(
    () =>
      deriveRepoPanelRenderState(
        gitPanelPlacement,
        filesPanelPlacement,
        leftBottomTab,
        { rightRailAvailable: repoPanelRightRailAvailable, splitMode: repoPanelSplitMode },
      ),
    [filesPanelPlacement, gitPanelPlacement, leftBottomTab, repoPanelRightRailAvailable, repoPanelSplitMode],
  );
  const [showSessionActivity, setShowSessionActivity] = useState(() => {
    try { return localStorage.getItem("wise.leftSidebar.sessionActivity.visible") !== "false"; } catch { return true; }
  });
  const [sessionActivityGroup, setSessionActivityGroup] = useState<SessionActivityGroup>("running");
  const handleSessionActivityVisibility = useCallback((visible: boolean) => {
    setShowSessionActivity(visible);
    try { localStorage.setItem("wise.leftSidebar.sessionActivity.visible", String(visible)); } catch { /* Storage may be unavailable. */ }
  }, []);
  const openSessionActivity = useCallback((group: SessionActivityGroup) => {
    setSessionActivityGroup(group);
    handleSessionActivityVisibility(true);
  }, [handleSessionActivityVisibility]);
  const [bottomTabPanelsReady, setBottomTabPanelsReady] = useState(false);
  const [monitorPanelMounted, setMonitorPanelMounted] = useState(false);
  const { monitorSessionsFingerprint, transcriptSessionsFingerprint } = useMonitorSidebarFingerprints(
    monitorPanelSessions ?? sessions,
    sessions,
    showLeftSidebarMonitorPanel,
  );
  const workspaceListVisibleRows = useWorkspaceListVisibleRows();

  useEffect(() => {
    if (!showLeftSidebarMonitorPanel) {
      return;
    }
    preloadLeftSidebarMonitorPanel();
    const cancel = runWhenIdle(() => setMonitorPanelMounted(true), { timeoutMs: 500 });
    return cancel;
  }, [showLeftSidebarMonitorPanel]);

  useEffect(() => {
    void gitPanelChunk;
    const cancel = runWhenIdle(() => setBottomTabPanelsReady(true), { timeoutMs: 400 });
    const cancelClaudeCodeToolsPrefetch = runWhenIdle(() => prefetchClaudeCodeToolsSurface(), {
      timeoutMs: 2000,
    });
    return () => {
      cancel();
      cancelClaudeCodeToolsPrefetch();
    };
  }, []);
  const restoreWorkspaceListVisibilityRef = useRef(false);
  const claudeProcessLabelCache = useClaudeProcessWorkspaceLabelCache();
  const systemResourceSessions = useSystemResourceSessions({
    sessionsRef: sessionsLiveRef,
    sessionsStructureKey,
    onCancelSessionFromMonitor,
    onReloadFullDiskTranscript,
  });
  const claudeProcessFingerprint = useMemo(
    () => buildClaudeProcessFingerprint(systemResourceSessions.systemSummary.claudeProcesses),
    [systemResourceSessions.systemSummary.claudeProcesses],
  );
  const claudeRegistryRunningFingerprint = useMemo(
    () => buildClaudeRegistryRunningFingerprint(systemResourceSessions.claudeRegistryRunningIds),
    [systemResourceSessions.claudeRegistryRunningIds],
  );

  const claudeLabelSyncFingerprintRef = useRef("");
  useEffect(() => {
    const processPart = systemResourceSessions.systemSummary.claudeProcesses
      .map((p) => `${p.pid}:${p.sessionId ?? ""}`)
      .join("|");
    const fp = `${sessions.length}|${activeSessionId ?? ""}|${processPart}`;
    if (fp === claudeLabelSyncFingerprintRef.current) return;
    claudeLabelSyncFingerprintRef.current = fp;
    const snapshot = {
      projects,
      repositories,
      bindings: repositoryMainSessionBindings,
      sessions: sessionsLatestRef.current,
      claudeProcesses: systemResourceSessions.systemSummary.claudeProcesses,
    };
    const cancel = runWhenIdle(
      () => claudeProcessLabelCache.syncFromRuntime(snapshot),
      { timeoutMs: 120 },
    );
    return cancel;
  }, [
    activeSessionId,
    claudeProcessLabelCache,
    projects,
    repositories,
    repositoryMainSessionBindings,
    sessions.length,
    systemResourceSessions.systemSummary.claudeProcesses,
  ]);

  const handleStopBoundMainSession = useCallback(
    async (boundSessionId: string | null | undefined) => {
      const id = boundSessionId?.trim();
      if (!id) {
        message.warning("未绑定主会话");
        return;
      }
      const session = sessionsLiveRef.current.find((item) => item.id === id);
      if (!session) {
        message.warning("未找到绑定主会话");
        return;
      }
      try {
        await stopClaudeMainSession({
          session,
          claudeProcesses: systemResourceSessions.systemSummary.claudeProcesses,
          onCancelTabSession: onCancelSessionFromMonitor,
        });
      } catch (err: unknown) {
        message.error(err instanceof Error ? err.message : "结束失败");
      }
    },
    [
      message,
      onCancelSessionFromMonitor,
      sessionsLiveRef,
      systemResourceSessions.systemSummary.claudeProcesses,
    ],
  );

  const handleStopProjectMainSession = useCallback(
    (projectId: string) => {
      const boundSessionId = resolveBoundMainSessionId(
        projectMainSessionBindingKey(projectId),
        repositoryMainSessionBindings,
        sessionsLiveRef.current,
        null,
      );
      void handleStopBoundMainSession(boundSessionId);
    },
    [handleStopBoundMainSession, repositoryMainSessionBindings, sessionsLiveRef],
  );

  const handleStopRepositoryMainSession = useCallback(
    (repository: Repository) => {
      const boundSessionId = resolveRepositoryMainSessionId(
        repository.path,
        repositoryMainSessionBindings,
        sessionsLiveRef.current,
        resolveMainOwnerAgentNameForRepositoryPath(repositories, repository.path),
      );
      void handleStopBoundMainSession(boundSessionId);
    },
    [handleStopBoundMainSession, repositories, repositoryMainSessionBindings, sessionsLiveRef],
  );

  const repositoryAssociateModal = useRepositoryAssociateModalController({
    projects,
    onAddFloatingRepository,
    onAddRepositoryToProject,
  });
  const { openAddFloatingRepositoryModal, openAddRepositoryModal } = repositoryAssociateModal;
  const repositorySddModeModal = useRepositorySddModeModalController({
    onUpdateRepositorySddMode,
  });
  const repositoryIconBadgeModal = useRepositoryIconBadgeModalController({
    onUpdateRepositoryIconBadge,
  });
  const projectSddModeModal = useProjectSddModeModalController({
    projects,
    repositories,
    onUpdateProjectSddMode,
  });
  const openScheduledTasksForRepository = useCallback(
    (repository: Repository) => {
      onOpenScheduledTasksForRepositoryProp?.(repository);
    },
    [onOpenScheduledTasksForRepositoryProp],
  );

  const openExecutableTasksForProject = useCallback(
    async (project: ProjectItem) => {
      await Promise.resolve(onCreateProjectTask(project, "chat"));
    },
    [onCreateProjectTask],
  );

  const openExecutableTasksForRepository = useCallback(
    async (repository: Repository) => {
      await Promise.resolve(onCreateRepositoryTask(repository, "chat"));
    },
    [onCreateRepositoryTask],
  );

  const handleWorkspaceListSectionCollapsedChange = useCallback((next: boolean) => {
    setWorkspaceListSectionCollapsed(next);
    writeLeftWorkspaceListCollapsedToStorage(next);
  }, []);

  useEffect(() => {
    if (!showLeftSidebarWorkspaceList) return;
    if (restoreWorkspaceListVisibilityRef.current) return;
    if (projects.length === 0) return;
    const shouldReveal = shouldRevealWorkspaceListOnRestore(projects, {
      activeProjectId,
      activeRepositoryId,
      activeWorkspaceFocus,
    });
    if (!shouldReveal) return;
    restoreWorkspaceListVisibilityRef.current = true;
    if (workspaceListSectionCollapsed) {
      handleWorkspaceListSectionCollapsedChange(false);
    }
  }, [
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    handleWorkspaceListSectionCollapsedChange,
    projects,
    workspaceListSectionCollapsed,
    showLeftSidebarWorkspaceList,
  ]);

  const handleMonitorPanelSectionCollapsedChange = useCallback((next: boolean) => {
    setMonitorPanelSectionCollapsed(next);
    writeLeftMonitorPanelCollapsedToStorage(next);
  }, []);

  const handleRequirementsPanelSectionCollapsedChange = useCallback((next: boolean) => {
    setRequirementsPanelSectionCollapsed(next);
    writeLeftRequirementsPanelCollapsedToStorage(next);
  }, []);

  const handleLeftBottomTabChange = useCallback((tab: LeftBottomTab) => {
    startTransition(() => {
      setLeftBottomTab(tab);
      writeLeftBottomTabToStorage(tab);
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onFocusRequested = (event: Event) => {
      const target = (event as CustomEvent<ExplorerFocusRequestedDetail>).detail?.target;
      if (target !== "left-sidebar" && target !== "right-rail") {
        return;
      }
      startTransition(() => {
        setLeftBottomTab("files");
        writeLeftBottomTabToStorage("files");
      });
    };
    window.addEventListener(WISE_EXPLORER_FOCUS_REQUESTED, onFocusRequested);
    return () => {
      window.removeEventListener(WISE_EXPLORER_FOCUS_REQUESTED, onFocusRequested);
    };
  }, []);

  const globalWorkspaceTreeSelection = useMemo(
    () =>
      globalWorkspaceToTreeSelection({
        activeWorkspaceFocus,
        activeProjectId,
        activeRepositoryId,
      }),
    [activeWorkspaceFocus, activeProjectId, activeRepositoryId],
  );

  const activeSessionRepositoryPath = useMemo(() => {
    if (!activeSessionId) return "";
    const raw = findSessionByTabOrClaudeId(sessionsLatestRef.current, activeSessionId)?.repositoryPath?.trim();
    if (!raw) return "";
    return normalizeSessionRepositoryPath(raw);
  }, [activeSessionId, sessionsStructureKey, sessionsLatestRef]);

  const sessionDerivedTreeSelection = useMemo((): WorkspaceRepositoryTreeSelection | null => {
    if (!activeSessionRepositoryPath) return null;
    const liveSession = activeSessionId
      ? (findSessionByTabOrClaudeId(sessionsLatestRef.current, activeSessionId) ?? null)
      : null;
    if (!liveSession?.repositoryPath?.trim()) return null;
    const repo = resolveRepositoryForSession({
      session: liveSession,
      repositories,
      bindings: repositoryMainSessionBindings,
      sessions: sessionsLatestRef.current,
      preferredRepositoryId: activeRepositoryId ?? undefined,
    });
    if (repo) return { kind: "repository", repositoryId: repo.id };
    return null;
  }, [
    activeSessionId,
    activeSessionRepositoryPath,
    repositories,
    repositoryMainSessionBindings,
    activeRepositoryId,
  ]);

  const repoPanelTreeSelectionSource = useMemo((): WorkspaceRepositoryTreeSelection | null => {
    // 侧栏选中具体仓库时，Git/文件树默认对齐该仓库（含多仓工作区成员仓）。
    if (activeWorkspaceFocus === "repository" && activeRepositoryId != null) {
      const selectedRepository = repositories.find((item) => item.id === activeRepositoryId);
      const rootProject = selectedRepository
        ? projects.find((item) => {
            const rootPath = item.rootPath?.trim();
            return rootPath && normalizeSessionRepositoryPath(rootPath) ===
              normalizeSessionRepositoryPath(selectedRepository.path);
          })
        : null;
      // Workspace 根目录有时也作为一个未初始化仓库被选中；此时 Git 应展示其子仓库。
      if (rootProject) return { kind: "project", projectId: rootProject.id };
      return { kind: "repository", repositoryId: activeRepositoryId };
    }
    // A session rooted at the workspace directory must retain workspace scope;
    // resolving it as a repository hides sibling Git repositories.
    if (repoPanelRenderState.showGitOnLeft || repoPanelRenderState.showGitOnRight) {
      const sessionProject = activeSessionRepositoryPath
        ? projects.find((item) => item.rootPath?.trim() &&
            normalizeSessionRepositoryPath(item.rootPath) === activeSessionRepositoryPath)
        : null;
      if (sessionProject) return { kind: "project", projectId: sessionProject.id };
    }
    // 只有明确聚焦项目时才展示项目成员仓库；点击成员仓库应回到单仓 Git 面板。
    if (
      (repoPanelRenderState.showGitOnLeft || repoPanelRenderState.showGitOnRight) &&
      activeWorkspaceFocus === "project" &&
      activeProjectId
    ) {
      const project = projects.find((item) => item.id === activeProjectId) ?? null;
      if (project) return { kind: "project", projectId: project.id };
    }
    return globalWorkspaceTreeSelection ?? sessionDerivedTreeSelection ?? null;
  }, [
    repoPanelRenderState.showGitOnLeft,
    repoPanelRenderState.showGitOnRight,
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    activeSessionRepositoryPath,
    projects,
    repositories,
    globalWorkspaceTreeSelection,
    sessionDerivedTreeSelection,
  ]);

  useEffect(() => {
    const selection = repoPanelTreeSelectionSource;
    if (!selection || selection.kind !== "project") return;
    if (!repoPanelRenderState.showGitOnLeft && !repoPanelRenderState.showGitOnRight) return;
    if (!projects.find((item) => item.id === selection.projectId)?.rootPath?.trim()) return;
    requestWorkspaceRepositorySync(selection.projectId);
  }, [projects, repoPanelRenderState.showGitOnLeft, repoPanelRenderState.showGitOnRight, repoPanelTreeSelectionSource]);

  const globalSelectionSyncKey = useMemo(() => {
    const selection = repoPanelTreeSelectionSource;
    if (!selection) return null;
    return selection.kind === "project"
      ? `project:${selection.projectId}`
      : `repo:${selection.repositoryId}`;
  }, [repoPanelTreeSelectionSource]);

  const repoPanelTreeSelectionSourceRef = useRef(repoPanelTreeSelectionSource);
  repoPanelTreeSelectionSourceRef.current = repoPanelTreeSelectionSource;

  useEffect(() => {
    if (!globalSelectionSyncKey) return;
    if (globalSelectionSyncKey === lastSyncedGlobalSelectionKeyRef.current) return;
    lastSyncedGlobalSelectionKeyRef.current = globalSelectionSyncKey;
    const next = repoPanelTreeSelectionSourceRef.current;
    setRepoPanelTreeSelection((prev) => {
      if (!next && !prev) return prev;
      if (!next || !prev) return next;
      if (prev.kind === "project" && next.kind === "project" && prev.projectId === next.projectId) {
        return prev;
      }
      if (
        prev.kind === "repository" &&
        next.kind === "repository" &&
        prev.repositoryId === next.repositoryId
      ) {
        return prev;
      }
      return next;
    });
  }, [globalSelectionSyncKey]);

  const repoPanelTreeView = useMemo(() => {
    if (!repoPanelTreeSelection) return null;
    return resolveWorkspaceRepositoryTreeSelectionView(
      repoPanelTreeSelection,
      projects,
      repositories,
    );
  }, [repoPanelTreeSelection, projects, repositories]);

  const { globalAgentId, agentRepositoryId } = useGroupNavigation();
  const [globalDirectory, setGlobalDirectory] = useState<{ id: string; path: string; name: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!globalAgentId) { setGlobalDirectory(null); return; }
    setGlobalDirectory(null);
    void getCollabAgent(globalAgentId).then(data => {
      if (!cancelled && data.configPath) setGlobalDirectory({ id: globalAgentId, path: data.configPath, name: data.profile.name });
    }).catch(() => { if (!cancelled) setGlobalDirectory(null); });
    return () => { cancelled = true; };
  }, [globalAgentId, agentRepositoryId]);
  const agentPanel = resolveAgentPanelContext({
    agentId: globalAgentId,
    repositoryId: agentRepositoryId,
    globalDirectory,
  });
  const { workspace: activeMultiRepoWorkspace, members: activeMultiRepoMembers } =
    useActiveMultiRepoWorkspace(repositories);
  const multiRepoPrimaryPath =
    !agentPanel && activeMultiRepoWorkspace
      ? activeMultiRepoMembers[0]?.path?.trim() ?? ""
      : "";

  const repoPanelRepositoryPath = agentPanel
    ? agentPanel.path
    : activeMultiRepoWorkspace
      ? multiRepoPrimaryPath
      : repoPanelTreeView?.path.trim() ||
        activeSessionRepositoryPath ||
        (activeRepositoryPath?.trim() ? normalizeSessionRepositoryPath(activeRepositoryPath) : "");
  const activeSessionRepositoryName = useMemo(() => {
    if (!activeSessionId) return "";
    return findSessionByTabOrClaudeId(sessionsLatestRef.current, activeSessionId)?.repositoryName?.trim() ?? "";
  }, [activeSessionId, sessionsStructureKey, sessionsLatestRef]);

  const repoPanelRepositoryName = agentPanel
    ? agentPanel.name || repositoryFolderBasename({ path: agentPanel.path, name: "" })
    : activeMultiRepoWorkspace
      ? activeMultiRepoWorkspace.name
      : repoPanelTreeView?.label.trim() ||
        activeRepositoryName?.trim() ||
        activeSessionRepositoryName ||
        repositoryFolderBasename({ path: repoPanelRepositoryPath, name: activeRepositoryName ?? "" });
  const [accessibleRepoPanelPath, setAccessibleRepoPanelPath] = useState(repoPanelRepositoryPath);

  useEffect(() => {
    const candidate = repoPanelRepositoryPath.trim();
    if (!candidate) return;
    setAccessibleRepoPanelPath((prev) => (prev === candidate ? prev : candidate));
  }, [repoPanelRepositoryPath]);

  useEffect(() => {
    let cancelled = false;
    const candidate = repoPanelRepositoryPath.trim();
    if (agentPanel) { setAccessibleRepoPanelPath(agentPanel.path); return; }
    if (!candidate) {
      setAccessibleRepoPanelPath("");
      return;
    }
    const cachedAccessible = readPathAccessibilityCache(candidate);
    if (cachedAccessible === true) {
      setAccessibleRepoPanelPath(candidate);
      return;
    }
    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;
      void (async () => {
        if (cachedAccessible !== false && (await pathIsAccessibleDirectoryCached(candidate))) {
          if (!cancelled) setAccessibleRepoPanelPath(candidate);
          return;
        }
      const projectIdForFallback =
        repoPanelTreeView?.activeProjectId ?? activeProjectId ?? null;
      const project = projectIdForFallback
        ? (projects.find((item) => item.id === projectIdForFallback) ?? null)
        : null;
      if (project) {
        const repoById = new Map(repositories.map((repo) => [repo.id, repo] as const));
        for (const repoId of project.repositoryIds ?? []) {
          const memberPath = repoById.get(repoId)?.path?.trim() ?? "";
          if (memberPath && (await pathIsAccessibleDirectoryCached(memberPath))) {
            if (!cancelled) setAccessibleRepoPanelPath(memberPath);
            return;
          }
        }
      }
      if (
        activeSessionRepositoryPath &&
        activeSessionRepositoryPath !== candidate &&
        (await pathIsAccessibleDirectoryCached(activeSessionRepositoryPath))
      ) {
        if (!cancelled) setAccessibleRepoPanelPath(activeSessionRepositoryPath);
        return;
      }
      if (!cancelled) setAccessibleRepoPanelPath(candidate);
      })();
    }, { timeoutMs: 80 });
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [
    repoPanelRepositoryPath,
    globalAgentId,
    agentPanel?.kind,
    agentPanel?.path,
    repoPanelTreeView?.activeProjectId,
    activeProjectId,
    projects,
    repositories,
    activeSessionRepositoryPath,
  ]);

  const effectiveRepoPanelPath = agentPanel ? agentPanel.path : accessibleRepoPanelPath.trim() || repoPanelRepositoryPath.trim();
  const repoPanelSelectedRepository = repositories.find((item) =>
    normalizeSessionRepositoryPath(item.path) === normalizeSessionRepositoryPath(effectiveRepoPanelPath),
  );
  const standaloneRepoPanelPath =
    repoPanelSelectedRepository &&
    !projects.some((item) =>
      item.repositoryIds.includes(repoPanelSelectedRepository.id) ||
      (item.rootPath?.trim() &&
        normalizeSessionRepositoryPath(item.rootPath) === normalizeSessionRepositoryPath(effectiveRepoPanelPath)),
    )
      ? effectiveRepoPanelPath.trim()
      : "";

  useEffect(() => {
    if (!onReconcileRepositoryChildren) return;
    if (!repoPanelRenderState.showGitOnLeft && !repoPanelRenderState.showGitOnRight) return;
    const path = standaloneRepoPanelPath;
    if (!path) return;
    void onReconcileRepositoryChildren(path).catch((error: unknown) => {
      console.warn("reconcile standalone repository children", error);
    });
  }, [onReconcileRepositoryChildren, standaloneRepoPanelPath,
    repoPanelRenderState.showGitOnLeft, repoPanelRenderState.showGitOnRight]);

  const claudeToolsScopePath = useMemo(() => {
    const project = activeProjectId
      ? (projects.find((item) => item.id === activeProjectId) ?? null)
      : null;
    const repository =
      activeRepositoryId != null
        ? (repositories.find((item) => item.id === activeRepositoryId) ?? null)
        : null;
    const skillsAnchor = resolveClaudeProjectSkillsScopePath({
      activeWorkspaceFocus,
      activeProject: project,
      activeRepository: repository,
      repositories,
    });
    if (skillsAnchor) return skillsAnchor;
    return effectiveRepoPanelPath.trim() || activeRepositoryPath?.trim() || "";
  }, [
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    projects,
    repositories,
    effectiveRepoPanelPath,
    activeRepositoryPath,
  ]);

  const showLeftRepoPanel = Boolean(
    (effectiveRepoPanelPath || (!agentPanel && activeMultiRepoWorkspace)) &&
      (gitPanelPlacement === "visible" || filesPanelPlacement === "visible"),
  );
  const [filesPanelExpanded, setFilesPanelExpanded] = useState(
    () => !readLeftFilesExplorerCollapsedFromStorage(),
  );
  const leftSidebarFilesVisible =
    !collapsed &&
    !parked &&
    showLeftRepoPanel &&
    repoPanelRenderState.showFilesOnLeft &&
    filesPanelExpanded;
  useEffect(() => {
    setLeftSidebarFilesActive(leftSidebarFilesVisible);
  }, [leftSidebarFilesVisible]);
  useEffect(
    () => () => {
      setLeftSidebarFilesActive(false);
    },
    [],
  );
  const handleToggleSidebarFiles = useCallback(async () => {
    if (filesPanelPlacement !== "visible") {
      writeLeftFilesExplorerCollapsedToStorage(false);
      await saveRepoPanelPlacementToStore({ filesPanelPlacement: "visible" });
      requestExplorerFocus("left-sidebar");
      return;
    }
    requestExplorerCollapseToggle();
  }, [filesPanelPlacement]);
  const workspaceListEffectivelyCollapsed =
    !showLeftSidebarWorkspaceList || workspaceListSectionCollapsed;

  const handleOpenExplorerFile = useCallback(
    (relativePath: string, options?: GitPanelOpenFileOptions) => {
      const root = effectiveRepoPanelPath.trim();
      if (!root) {
        message.warning("请先选择工作区或仓库");
        return;
      }
      onOpenActiveRepositoryFile?.(relativePath, {
        ...options,
        fromFileTree: true,
        fileRootPath: options?.fileRootPath?.trim() || root,
      });
    },
    [effectiveRepoPanelPath, message, onOpenActiveRepositoryFile],
  );

  const gitPanelRepositoryEntries = useMemo(
    () => {
      if (agentPanel) return [];
      if (activeMultiRepoWorkspace) {
        return resolveMultiRepoGitPanelEntries(activeMultiRepoWorkspace, repositories);
      }
      const childIds = repositoryChildrenByParentPath[
        normalizeSessionRepositoryPath(effectiveRepoPanelPath)
      ] ?? [];
      if (childIds.length >= 2) {
        const childEntries = childIds.flatMap((id) => {
          const repository = repositories.find((item) => item.id === id);
          if (!repository) return [];
          return {
            repositoryId: repository.id,
            path: repository.path,
            name: repository.name,
            executionEngine: repository.executionEngine,
            openAppId: repository.openAppId,
          };
        });
        if (childEntries.length >= 2) return childEntries;
      }
      return resolveGitPanelRepositoryEntries({
        treeSelection: repoPanelTreeSelection,
        projects,
        repositories,
        fallbackPath: effectiveRepoPanelPath,
        fallbackName: repoPanelRepositoryName,
        fallbackRepositoryId: repoPanelTreeView?.activeRepositoryId ?? activeRepositoryId,
      });
    },
    [
      activeMultiRepoWorkspace,
      repositoryChildrenByParentPath,
      agentPanel?.kind,
      agentRepositoryId,
      repoPanelTreeSelection,
      projects,
      repositories,
      effectiveRepoPanelPath,
      repoPanelRepositoryName,
      repoPanelTreeView?.activeRepositoryId,
      activeRepositoryId,
    ],
  );

  /**
   * 侧栏工作区/仓库点击需要立即驱动左下 Git/文件树目录同步，
   * 不能仅依赖全局 active* 变化（同 key 点击时不会触发）。
   */
  const handleProjectSelectAndSyncRepoPanel = useCallback(
    (projectId: string) => {
      // 选中态与 Git/文件树目录需同步提交；startTransition 会推迟高亮与面板切换，体感偏慢。
      setActiveMultiRepoWorkspaceId(null);
      setRepoPanelTreeSelection({ kind: "project", projectId });
      onProjectSelect(projectId);
    },
    [onProjectSelect],
  );

  const handleRepositorySelectAndSyncRepoPanel = useCallback(
    (repositoryId: number | null) => {
      setActiveMultiRepoWorkspaceId(null);
      if (repositoryId == null) {
        setRepoPanelTreeSelection(null);
        onRepositorySelect(null);
        return;
      }
      setRepoPanelTreeSelection({ kind: "repository", repositoryId });
      onRepositorySelect(repositoryId);
    },
    [onRepositorySelect],
  );

  useEffect(() => {
    const onGitFocusRequested = (event: Event) => {
      const detail = (event as CustomEvent<{ repositoryPath?: string; multiRepoWorkspaceId?: string }>).detail;
      const multiRepoId = detail?.multiRepoWorkspaceId?.trim();
      if (multiRepoId) {
        setActiveMultiRepoWorkspaceId(multiRepoId);
        handleLeftBottomTabChange("git");
        return;
      }
      const path = detail?.repositoryPath?.trim();
      const repository = repositories.find((item) => item.path.trim() === path);
      if (repository) {
        setActiveMultiRepoWorkspaceId(null);
        setRepoPanelTreeSelection({ kind: "repository", repositoryId: repository.id });
      }
      handleLeftBottomTabChange("git");
    };
    window.addEventListener(WISE_GIT_PANEL_FOCUS_REQUESTED, onGitFocusRequested);
    return () => window.removeEventListener(WISE_GIT_PANEL_FOCUS_REQUESTED, onGitFocusRequested);
  }, [repositories, handleLeftBottomTabChange]);

  const numberedRepositories = useMemo(
    () => filterVisibleWorkspaceRepositories(
      collectFlatWorkspaceRepositories(repositories, floatingRepositories, workspaceRepositoryOrder),
      hiddenWorkspaceRepositoryIds,
    ),
    [repositories, floatingRepositories, workspaceRepositoryOrder, hiddenWorkspaceRepositoryIds],
  );
  useRepositoryNumberShortcuts(numberedRepositories, handleRepositorySelectAndSyncRepoPanel, !parked);

  const handleSessionSelectAndSyncRepoPanel = useCallback(
    (sessionId: string) => {
      const target = findSessionByTabOrClaudeId(sessionsLatestRef.current, sessionId);
      if (target?.multiRepoWorkspaceId?.trim()) {
        setActiveMultiRepoWorkspaceId(target.multiRepoWorkspaceId.trim());
        _onSelectSession(sessionId);
        return;
      }
      setActiveMultiRepoWorkspaceId(null);
      if (target?.repositoryPath?.trim()) {
        const activeProject = projects.find((item) => item.id === activeProjectId) ?? null;
        const keepProjectFocus = shouldKeepProjectFocusWhenSwitchingSession({
          session: target,
          activeWorkspaceFocus,
          activeProject,
          repositories,
          workspaceMode: resolveWorkspaceMode({ activeProjectId, projects }),
        });
        const repository = resolveRepositoryForSession({
          session: target,
          repositories,
          bindings: repositoryMainSessionBindings,
          sessions: sessionsLatestRef.current,
          preferredRepositoryId: activeRepositoryId,
        });
        // 原生 CLI 会话也走显式同步；同仓库/同会话点击不能等全局 key 改变。
        // 未注册仓库时清除旧选择，由当前会话路径驱动文件面板。
        setRepoPanelTreeSelection(keepProjectFocus && activeProject
          ? { kind: "project", projectId: activeProject.id }
          : repository ? { kind: "repository", repositoryId: repository.id } : null);
      }
      _onSelectSession(sessionId);
    },
    [_onSelectSession, sessionsLatestRef, projects, activeProjectId, activeWorkspaceFocus,
      repositories, repositoryMainSessionBindings, activeRepositoryId],
  );

  const sessionShortcutRepositoryPath =
    [...repositories, ...floatingRepositories].find(repository => repository.id === activeRepositoryId)?.path
    ?? findSessionByTabOrClaudeId(sessionsLiveRef.current, activeSessionId)?.repositoryPath
    ?? "";
  // 快捷键常驻挂载：「会话动态」面板隐藏时 Alt+↑/↓ / Alt+Shift+↑/↓ 仍可切换会话。
  useSessionSwitchShortcuts({
    sessions: sessionsLiveRef.current,
    repositorySessions: monitorPanelSessions ?? sessions,
    repositoryPath: sessionShortcutRepositoryPath,
    activeSessionId: activeSessionId ?? null,
    onSelectSession: handleSessionSelectAndSyncRepoPanel,
  });

  const workspaceSessionSummary = useMemo(
    () => showSessionActivity ? null : <WorkspaceSessionSummary sessions={sessionsLiveRef.current} activeSessionId={activeSessionId ?? null} onSelectSession={handleSessionSelectAndSyncRepoPanel} onOpenGroup={openSessionActivity} />,
    [showSessionActivity, openSessionActivity, sessionsLiveRef, sessionsStructureKey, activeSessionId, handleSessionSelectAndSyncRepoPanel],
  );

  const workspacePrefetchPathsKey = useMemo(
    () => repositories.map((item) => item.path.trim()).filter(Boolean).join("\0"),
    [repositories],
  );

  useEffect(() => {
    setRepositoryFileTreeSearch("");
    const path = effectiveRepoPanelPath.trim();
    if (!path) return;
    prefetchRepositoryFiles(path);
    return prefetchNeighborRepositoryWorkspaces(
      path,
      workspacePrefetchPathsKey ? workspacePrefetchPathsKey.split("\0") : [],
    );
  }, [effectiveRepoPanelPath, workspacePrefetchPathsKey]);

  const lastHandledWorkspaceCreateRequestRef = useRef(0);
  const lastHandledStandaloneRepoAddRequestRef = useRef(0);

  useEffect(() => {
    if (!workspaceCreateRequest) return;
    if (workspaceCreateRequest <= lastHandledWorkspaceCreateRequestRef.current) return;
    lastHandledWorkspaceCreateRequestRef.current = workspaceCreateRequest;
    setProjectNameInput("");
    setCreateProjectRootPath("");
    setWorkspaceBootstrapSelection({ ...DEFAULT_WORKSPACE_BOOTSTRAP_SELECTION });
    setCreateProjectOpen(true);
  }, [workspaceCreateRequest]);

  useEffect(() => {
    if (!standaloneRepoAddRequest || !onAddFloatingRepository) return;
    if (standaloneRepoAddRequest <= lastHandledStandaloneRepoAddRequestRef.current) return;
    lastHandledStandaloneRepoAddRequestRef.current = standaloneRepoAddRequest;
    openAddFloatingRepositoryModal();
  }, [onAddFloatingRepository, openAddFloatingRepositoryModal, standaloneRepoAddRequest]);

  async function submitCreateProject() {
    const name = projectNameInput.trim();
    if (!name) {
      message.warning("工作区名称不能为空");
      return;
    }
    if (!createProjectRootPath.trim()) {
      message.warning("请先选择工作区根目录");
      return;
    }
    if (createProjectSubmitting) return;
    setCreateProjectSubmitting(true);
    try {
      await Promise.resolve(
        onCreateProject(name, {
          bootstrap: workspaceBootstrapSelection,
          rootPath: createProjectRootPath.trim(),
        }),
      );
      setProjectNameInput("");
      setCreateProjectRootPath("");
      setCreateProjectOpen(false);
    } catch (e: unknown) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setCreateProjectSubmitting(false);
    }
  }

  function submitUpdateProject() {
    if (!editProject) return;
    const name = projectNameInput.trim();
    if (!name) {
      message.warning("工作区名称不能为空");
      return;
    }
    onUpdateProject(editProject.id, name);
    setEditProject(null);
    setProjectNameInput("");
  }

  function submitPromoteFloatingRepository() {
    if (!promotingFloatingRepo) return;
    const trimmed = promotingFloatingRepoName.trim();
    if (!trimmed) {
      message.warning("请输入工作区名称");
      return;
    }
    if (!onPromoteFloatingRepositoryToProject) {
      message.warning("当前环境未启用「升格为工作区」");
      return;
    }
    const repoId = promotingFloatingRepo.id;
    setPromotingFloatingRepo(null);
    setPromotingFloatingRepoName("");
    void Promise.resolve(onPromoteFloatingRepositoryToProject(repoId, trimmed)).catch(
      (err: unknown) => {
        message.error("升格为工作区失败");
        console.error(err);
      },
    );
  }

  useEffect(() => {
    if (!onWorkspaceFileTreeRailContextChange) return;
    if (projects.length === 0 && repositories.length === 0) {
      onWorkspaceFileTreeRailContextChange(null);
      return;
    }
    onWorkspaceFileTreeRailContextChange({
      repositoryPath: effectiveRepoPanelPath,
      repositoryName: repoPanelRepositoryName,
      repositoryEntries: gitPanelRepositoryEntries,
      onOpenFile: handleOpenExplorerFile,
    });
    return () => {
      onWorkspaceFileTreeRailContextChange(null);
    };
  }, [
    effectiveRepoPanelPath,
    gitPanelRepositoryEntries,
    handleOpenExplorerFile,
    onWorkspaceFileTreeRailContextChange,
    projects.length,
    repoPanelRepositoryName,
    repositories.length,
  ]);

  return (
    <Layout.Sider
      width={siderWidth}
      collapsedWidth={0}
      collapsed={collapsed || parked}
      className={`app-left-sidebar${parked ? " app-left-sidebar--parked" : ""}`}
      theme={dark ? "dark" : "light"}
      onMouseEnter={chromePanelHoverHandlers.onMouseEnter}
      onMouseLeave={chromePanelHoverHandlers.onMouseLeave}
    >
      <LeftSidebarTopbar
        views={{
          workspace: showLeftSidebarWorkspaceList,
          requirements: showLeftSidebarRequirementsPanel,
          monitor: showLeftSidebarMonitorPanel,
          git: gitPanelPlacement === "visible",
          files: showLeftRepoPanel && filesPanelPlacement === "visible" && filesPanelExpanded,
          sessions: showSessionActivity,
          onSessionsChange: handleSessionActivityVisibility,
          onToggleFiles: handleToggleSidebarFiles,
        }}
        executionEngine={executionToolsEngine}
        executionSessionId={executionToolsSessionId}
        executionRepositoryPath={executionToolsRepositoryPath}
        authorDisabled={authorDisabled}
        authorTooltip={authorDisabledTooltip}
        activeRepositoryPath={claudeToolsScopePath || activeRepositoryPath}
        activeRepositoryId={activeRepositoryId}
        fileTreeRailOpen={fileTreeRailOpen}
        onToggleFileTreeRail={onToggleFileTreeRail}
        onOpenAuthor={onOpenAuthor}
      />

      {taskCardsNavProps ? (
        <TaskCardsNav {...taskCardsNavProps} />
      ) : null}

      <LeftSidebarHubQuickEntries
        enabledEntryIds={leftSidebarHubQuickEntryIds}
        mcpHubActive={mcpHubActive}
        skillsHubActive={skillsHubActive}
        automationHubActive={automationHubActive}
        assistantsHubActive={assistantsHubActive}
        claudePluginsHubActive={claudePluginsHubActive}
        onOpenMcpHub={onOpenMcpHub}
        onOpenSkillsHub={onOpenSkillsHub}
        onOpenAutomationHub={onOpenAutomationHub}
        onOpenAssistantsHub={onOpenAssistantsHub}
        onOpenClaudePluginsHub={onOpenClaudePluginsHub}
      />

      <div
        className="app-left-sidebar-project-and-files"
        data-has-files-explorer={showLeftRepoPanel ? "true" : "false"}
        data-workspace-list-unlimited={
          isWorkspaceListVisibleRowsUnlimited(workspaceListVisibleRows) ? "true" : undefined
        }
        data-workspace-list-section-collapsed={
          showLeftRepoPanel && workspaceListEffectivelyCollapsed ? "true" : undefined
        }
        data-monitor-panel-section-collapsed={
          showLeftSidebarMonitorPanel && monitorPanelSectionCollapsed ? "true" : undefined
        }
        data-monitor-panel-hidden={!showLeftSidebarMonitorPanel ? "true" : undefined}
        style={
          {
            "--workspace-list-row-height": `${WORKSPACE_LIST_ROW_HEIGHT_PX}px`,
            ...(isWorkspaceListVisibleRowsUnlimited(workspaceListVisibleRows)
              ? {}
              : { "--workspace-list-max-visible-rows": workspaceListVisibleRows }),
          } as CSSProperties
        }
      >
        {showSessionActivity ? <div className="workspace-session-activity-slot" style={{ order: sectionOrderIndex("workspace") * 2 - 1 }}>
          <WorkspaceSessionSwitcher sessions={sessionsLiveRef.current} activeSessionId={activeSessionId ?? null} onSelectSession={handleSessionSelectAndSyncRepoPanel} selectedGroup={sessionActivityGroup} onSelectedGroupChange={setSessionActivityGroup} />
        </div> : null}
        {showLeftSidebarWorkspaceList ? (
          <LeftSidebarSortableSection
            sectionId="workspace"
            orderIndex={sectionOrderIndex("workspace")}
            onReorder={handleSectionReorder}
          >
            <LeftSidebarWorkspaceListSlot
              showLeftSidebarWorkspaceList={showLeftSidebarWorkspaceList}
              projects={projects}
              repositories={repositories}
              floatingRepositories={floatingRepositories}
              workspaceRepositoryOrder={workspaceRepositoryOrder}
              hiddenWorkspaceRepositoryIds={hiddenWorkspaceRepositoryIds}
              activeProjectId={activeProjectId}
              activeWorkspaceFocus={activeWorkspaceFocus}
              activeRepositoryId={activeRepositoryId}
              showRepositoryIconBadgesInWorkspaceList={showRepositoryIconBadgesInWorkspaceList}
              workspaceSessionSummary={workspaceSessionSummary}
              pinnedProjectIds={pinnedProjectIds}
              sectionCollapsed={showLeftRepoPanel ? workspaceListSectionCollapsed : false}
              onSectionCollapsedChange={
                showLeftRepoPanel ? handleWorkspaceListSectionCollapsedChange : undefined
              }
              sessionsStructureKey={sessionsStructureKey}
              sessionsRef={sessionsLiveRef}
              repositoryMainSessionBindings={repositoryMainSessionBindings}
              claudeProcesses={systemResourceSessions.systemSummary.claudeProcesses}
              claudeProcessFingerprint={claudeProcessFingerprint}
              claudeRegistryRunningFingerprint={claudeRegistryRunningFingerprint}
              registryRunningClaudeSessionIds={systemResourceSessions.claudeRegistryRunningIds}
              onMoveRepositoryToProject={onMoveRepositoryToProject}
              onProjectSelect={handleProjectSelectAndSyncRepoPanel}
              onRepositorySelect={handleRepositorySelectAndSyncRepoPanel}
              onSelectMultiRepoWorkspace={onSelectMultiRepoWorkspace}
              onNewSessionForMultiRepoWorkspace={onNewSessionForMultiRepoWorkspace}
              onCreateProjectClick={() => {
                setProjectNameInput("");
                setCreateProjectRootPath("");
                setWorkspaceBootstrapSelection({ ...DEFAULT_WORKSPACE_BOOTSTRAP_SELECTION });
                setCreateProjectOpen(true);
              }}
              onAddFloatingRepositoryClick={
                onAddFloatingRepository ? openAddFloatingRepositoryModal : undefined
              }
              onAddRepositoryToProjectClick={
                onAddRepositoryToProject ? openAddRepositoryModal : undefined
              }
              onReconcileProject={onReconcileProject}
              onTogglePinProject={onTogglePinProject}
              onRenameProject={(project) => {
                setEditProject(project);
                setProjectNameInput(project.name);
              }}
              onDeleteProject={(project) => {
                modal.confirm({
                  title: "确认删除项目？",
                  content: `工作区「${project.name}」将被删除，但仓库本身不会被移除。`,
                  okText: "删除",
                  okType: "danger",
                  cancelText: "取消",
                  onOk: async () => {
                    try {
                      await onDeleteProject(project.id);
                    } catch (err: unknown) {
                      const detail = err instanceof Error ? err.message : String(err);
                      message.error(`删除工作区失败：${detail}`);
                      throw err;
                    }
                  },
                });
              }}
              onOpenPromptsProject={onOpenPromptsProject}
              onCreateProjectTask={onCreateProjectTask}
              onOpenWorkspaceRequirements={onOpenWorkspaceRequirements}
              onOpenRepositoryRequirements={
                onOpenRepositoryRequirementsProp ?? ((repository) => onCreateRepositoryTask(repository, "split"))
              }
              onOpenInFinder={onOpenInFinder}
              onOpenProjectInFinder={onOpenProjectInFinder}
              onOpenInTerminal={onOpenInTerminal}
              onOpenProjectInTerminal={onOpenProjectInTerminal}
              onOpenRepositoryInBrowser={onOpenRepositoryInBrowser}
              openRepositoryInPreferredEditor={openRepositoryInPreferredEditor}
              openProjectInPreferredEditor={openProjectInPreferredEditor}
              onOpenPromptsRepository={onOpenPromptsRepository}
              onOpenRepositoryMainOwner={onOpenRepositoryMainOwner}
              onConfigureRepositoryMainSessionRun={onConfigureRepositoryMainSessionRun}
              onStartRepositoryRunCommand={onStartRepositoryRunCommand}
              onStopRepositoryRunCommand={onStopRepositoryRunCommand}
              onConfigureRepositorySddMode={onUpdateRepositorySddMode ? repositorySddModeModal.open : undefined}
              onConfigureRepositoryIconBadge={
                onUpdateRepositoryIconBadge ? repositoryIconBadgeModal.open : undefined
              }
              onConfigureProjectSddMode={onUpdateProjectSddMode ? projectSddModeModal.open : undefined}
              onConfigureRepositoryOpenApp={
                onUpdateRepositoryOpenAppId ? handleConfigureRepositoryOpenApp : undefined
              }
              onConfigureProjectOpenApp={
                onUpdateProjectOpenAppId ? handleConfigureProjectOpenApp : undefined
              }
              onNewPaneSessionForRepository={onNewPaneSessionForRepository}
              onOpenSplitSessionForRepository={onOpenSplitSessionForRepository}
              onNewPaneSessionForProject={onNewPaneSessionForProject}
              onOpenSplitSessionForProject={onOpenSplitSessionForProject}
              onPromoteFloatingRepository={
                onPromoteFloatingRepositoryToProject
                  ? (repo) => {
                      setPromotingFloatingRepo(repo);
                      setPromotingFloatingRepoName(repositoryFolderBasename(repo));
                    }
                  : undefined
              }
              onRemoveFloatingRepository={(repo) => {
                onRemoveRepository?.(repo);
              }}
              onRenameRepository={onRenameRepository}
              onRebindRepositoryPath={onRebindRepositoryPath}
              onDetachRepositoryFromProject={onDetachRepositoryFromProject}
              onReorderRepositoriesInProject={onReorderRepositoriesInProject}
              onReorderWorkspaceRepositories={onReorderWorkspaceRepositories}
              onSetWorkspaceRepositoryHidden={onSetWorkspaceRepositoryHidden}
              onShowAllWorkspaceRepositories={onShowAllWorkspaceRepositories}
              onMoveRepositoryError={(text, err) => {
                message.error(text);
                console.error(err);
              }}
              onOpenScheduledTasksForRepository={openScheduledTasksForRepository}
              onOpenScheduledTasksForProject={onOpenScheduledTasksForProjectProp}
              onOpenExecutableTasksForProject={openExecutableTasksForProject}
              onOpenExecutableTasksForRepository={openExecutableTasksForRepository}
              onStopProjectMainSession={handleStopProjectMainSession}
              onStopRepositoryMainSession={handleStopRepositoryMainSession}
              workspaceSessions={monitorPanelSessions ?? sessions}
              activeSessionId={activeSessionId}
              showWorkspaceRunItems={false}
              employeeMonitorItems={employeeMonitorItems}
              sessionConversationTaskItems={sessionConversationTaskItems}
              teamMonitorItems={teamMonitorItems}
              onSelectSession={handleSessionSelectAndSyncRepoPanel}
              onRestoreHistorySessionAsMain={onRestoreHistorySessionAsMain}
              onArchiveSession={onArchiveWorkspaceSession}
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
          </LeftSidebarSortableSection>
        ) : null}

        {showLeftSidebarRequirementsPanel ? (
          <LeftSidebarSortableSection
            sectionId="requirements"
            orderIndex={sectionOrderIndex("requirements")}
            onReorder={handleSectionReorder}
          >
            <LeftSidebarRequirementsPanelSlot
              visible={showLeftSidebarRequirementsPanel}
              sectionCollapsed={requirementsPanelSectionCollapsed}
              onSectionCollapsedChange={handleRequirementsPanelSectionCollapsedChange}
              repositories={repositories}
              activeRepositoryId={activeRepositoryId}
            />
          </LeftSidebarSortableSection>
        ) : null}

        {/* 独立运行面板：显示开关打开时始终展示（不再仅在关闭工作区树时出现） */}
        {monitorPanelMounted ? (
          <LeftSidebarSortableSection
            sectionId="monitor"
            orderIndex={sectionOrderIndex("monitor")}
            onReorder={handleSectionReorder}
          >
            <LeftSidebarMonitorPanelSlot
              visible={showLeftSidebarMonitorPanel}
              monitorPanelSectionCollapsed={monitorPanelSectionCollapsed}
              onMonitorPanelSectionCollapsedChange={handleMonitorPanelSectionCollapsedChange}
              monitorPanelSessions={monitorPanelSessions ?? sessions}
              transcriptSourceSessions={sessions}
              employeeMonitorItems={employeeMonitorItems}
              repositoryMemberMonitorItems={repositoryMemberMonitorItems}
              sessionConversationTaskItems={sessionConversationTaskItems}
              showSessionConversationTasks
              executionEnvironmentDispatchHistoryDays={executionEnvironmentDispatchHistoryDays}
              onExecutionEnvironmentDispatchHistoryDaysChange={
                onExecutionEnvironmentDispatchHistoryDaysChange
              }
              executionEnvironmentDispatchHistoryDaysSaving={executionEnvironmentDispatchHistoryDaysSaving}
              teamMonitorItems={teamMonitorItems}
              activeSessionId={activeSessionId}
              monitorActiveTarget={monitorActiveTarget}
              onOpenTeamMonitorDetail={onOpenTeamMonitorDetail}
              onOpenEmployeeConfig={onOpenEmployeeConfig}
              onOpenWorkflowConfig={onOpenWorkflowConfig}
              onStopEmployeeMonitor={onStopEmployeeMonitor}
              onStopTeamMonitor={onStopTeamMonitor}
              hideEmployeeUi={hideEmployeeUi}
              onCancelSessionFromMonitor={onCancelSessionFromMonitor}
              onOpenTaskDetailFromMonitor={onOpenTaskDetailFromMonitor}
              onOpenOmcBatchInvocationDetail={onOpenOmcBatchInvocationDetail}
              onCancelOmcDirectBatchInvocation={onCancelOmcDirectBatchInvocation}
              onStopSessionConversationTask={onStopSessionConversationTask}
              onReloadFullDiskTranscript={onReloadFullDiskTranscript}
              onRefreshHistorySessions={onRefreshHistorySessions}
              onCompactSessionHistory={onCompactSessionHistory}
              projectId={projectId}
              historyDrawerSessionId={historyDrawerSessionId}
              onHistoryDrawerSessionIdChange={onHistoryDrawerSessionIdChange}
              onRestoreHistorySessionAsMain={onRestoreHistorySessionAsMain}
              onCreateTerminalEmployeeSession={onCreateTerminalEmployeeSession}
              onResumeSession={onResumeSession}
              onPrepareSessionForMonitorDrawer={onPrepareSessionForMonitorDrawer}
              onRespondToQuestion={onRespondToQuestion}
              onDismissQuestion={onDismissQuestion}
              onRespondToPermission={onRespondToPermission}
              onToggleTodo={onToggleTodo}
              onSendFollowup={onSendFollowup}
              onRestoreRevert={onRestoreRevert}
              onClearFollowups={onClearFollowups}
              onClearRevertItems={onClearRevertItems}
              repositoryMainSessionBindings={repositoryMainSessionBindings}
              repositories={repositories}
              monitorSessionsFingerprint={monitorSessionsFingerprint}
              transcriptSessionsFingerprint={transcriptSessionsFingerprint}
            />
          </LeftSidebarSortableSection>
        ) : null}

        {showLeftRepoPanel ? (
          <LeftSidebarSortableSection
            sectionId="repoPanel"
            orderIndex={sectionOrderIndex("repoPanel")}
            onReorder={handleSectionReorder}
          >
            <LeftSidebarRepoPanelBottomSlot
              sidebarVisible={!collapsed && !parked}
              showLeftRepoPanel={showLeftRepoPanel}
              showLeftSidebarWorkspaceList={showLeftSidebarWorkspaceList}
              repoPanelRenderState={repoPanelRenderState}
              workspaceListEffectivelyCollapsed={workspaceListEffectivelyCollapsed}
              leftBottomTab={leftBottomTab}
              onLeftBottomTabChange={handleLeftBottomTabChange}
              bottomTabPanelsReady={bottomTabPanelsReady}
              effectiveRepoPanelPath={effectiveRepoPanelPath}
              repoPanelRepositoryName={repoPanelRepositoryName}
              gitPanelRepositoryEntries={gitPanelRepositoryEntries}
              multiRepoWorkspaceId={!agentPanel && activeMultiRepoWorkspace ? activeMultiRepoWorkspace.id : null}
              multiRepoWorkspaceName={!agentPanel && activeMultiRepoWorkspace ? activeMultiRepoWorkspace.name : null}
              onManageMultiRepoRepositories={
                !agentPanel && activeMultiRepoWorkspace
                  ? () => openEditMultiRepoWorkspaceModal(activeMultiRepoWorkspace.id)
                  : undefined
              }
              handleOpenExplorerFile={handleOpenExplorerFile}
              repositoryFileTreeSearch={repositoryFileTreeSearch}
              onRepositoryFileTreeSearchChange={setRepositoryFileTreeSearch}
              onFilesPanelExpandedChange={setFilesPanelExpanded}
            />
          </LeftSidebarSortableSection>
        ) : null}
      </div>


      <ProjectNameModals
        createOpen={createProjectOpen}
        createProjectRootPath={createProjectRootPath}
        createSubmitLoading={createProjectSubmitting}
        onPickCreateProjectRoot={async () => {
          const picked = await pickFolder();
          if (!picked) return;
          const previousBasename = repositoryFolderBasename(createProjectRootPath);
          const currentName = projectNameInput.trim();
          setCreateProjectRootPath(picked);
          if (!currentName || currentName === previousBasename) {
            setProjectNameInput(repositoryFolderBasename(picked));
          }
        }}
        workspaceBootstrapSelection={workspaceBootstrapSelection}
        onWorkspaceBootstrapSelectionChange={setWorkspaceBootstrapSelection}
        editProject={editProject}
        projectNameInput={projectNameInput}
        onProjectNameInputChange={setProjectNameInput}
        onCancelCreate={() => {
          if (createProjectSubmitting) return;
          setCreateProjectOpen(false);
          setProjectNameInput("");
          setCreateProjectRootPath("");
        }}
        onCancelEdit={() => {
          setEditProject(null);
          setProjectNameInput("");
        }}
        onSubmitCreate={submitCreateProject}
        onSubmitEdit={submitUpdateProject}
        promotingRepository={promotingFloatingRepo}
        promotingRepositoryName={promotingFloatingRepoName}
        onPromotingRepositoryNameChange={setPromotingFloatingRepoName}
        onCancelPromote={() => {
          setPromotingFloatingRepo(null);
          setPromotingFloatingRepoName("");
        }}
        onSubmitPromote={submitPromoteFloatingRepository}
      />
      <RepositoryAssociateModal
        open={repositoryAssociateModal.open}
        floatingMode={repositoryAssociateModal.floatingMode}
        acquireMode={repositoryAssociateModal.acquireMode}
        onAcquireModeChange={repositoryAssociateModal.setAcquireMode}
        parentPath={repositoryAssociateModal.parentPath}
        onParentPathChange={repositoryAssociateModal.setParentPath}
        onPickParentPath={repositoryAssociateModal.pickParentPath}
        folderName={repositoryAssociateModal.folderName}
        onFolderNameChange={repositoryAssociateModal.setFolderName}
        gitUrl={repositoryAssociateModal.gitUrl}
        onGitUrlChange={repositoryAssociateModal.setGitUrl}
        submitOkText={repositoryAssociateModal.submitOkText}
        onCancel={repositoryAssociateModal.close}
        onSubmit={repositoryAssociateModal.submit}
      />
      <RepositorySddModeModal
        repository={repositorySddModeModal.repository}
        value={repositorySddModeModal.value}
        signals={repositorySddModeModal.signals}
        saving={repositorySddModeModal.saving}
        canSave={repositorySddModeModal.canSave}
        onValueChange={repositorySddModeModal.setValue}
        onCancel={repositorySddModeModal.cancel}
        onSubmit={() => void repositorySddModeModal.submit()}
      />
      <RepositoryIconBadgeModal
        repository={repositoryIconBadgeModal.repository}
        saving={repositoryIconBadgeModal.saving}
        canSave={repositoryIconBadgeModal.canSave}
        onCancel={repositoryIconBadgeModal.cancel}
        onSubmit={(patch) => void repositoryIconBadgeModal.submit(patch)}
      />
      <WorkspaceSddModeModal
        project={projectSddModeModal.project}
        value={projectSddModeModal.value}
        signals={projectSddModeModal.signals}
        saving={projectSddModeModal.saving}
        canSave={projectSddModeModal.canSave}
        onValueChange={projectSddModeModal.setValue}
        onCancel={projectSddModeModal.cancel}
        onSubmit={() => void projectSddModeModal.submit()}
      />
    </Layout.Sider>
  );
}
