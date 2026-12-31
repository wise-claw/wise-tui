import { OPEN_SELECTION_IN_SPLIT } from "./services/messageSelectionActions";
import { startSessionAutoTitleSidecar } from "./services/sessionAutoTitleSidecar";
import {
  migrateFloatingSessionId,
  toggleFloatingSession,
  useFloatingSessionId,
} from "./stores/floatingSessionStore";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { safeUnlisten } from "./utils/safeTauriUnlisten";
import { App as AntdApp, message, notification } from "antd";
import type {
  ClaudeSession,
  EmployeeItem,
  EmployeeTaskCountItem,
  MonitorDrawerTarget,
  ProjectItem,
  Repository,
  SessionConversationTaskItem,
  TaskMode,
  WorkflowGraph,
  WorkflowRuntimeStepSnapshot,
  WorkflowTaskEventItem,
  WorkflowTaskItem,
  WorkflowTemplateItem,
} from "./types";
import {
  repositoryFolderBasename,
  repositorySessionTabDisplayName,
  repositoryTypeChineseLabel,
} from "./utils/repositoryType";
import { runAfterWorkspaceSwitch, runWhenIdle } from "./utils/deferIdle";
import {
  DISK_SESSION_INDEX_BACKGROUND_DEFER_MS,
  DISK_SESSION_INDEX_BACKGROUND_STAGGER_MS,
  DISK_SESSION_INDEX_SWITCH_DEFER_MS,
  scheduleDeferredTask,
  wasDiskSessionIndexListedRecently,
} from "./services/diskSessionIndexSchedule";
import {
  resolveClaudeProxyBypassForSessionSpawn,
  resolveEngineForSessionSpawn,
  resolveRepositoryPathForSessionSpawn,
  type SessionPaneSpawnContext,
} from "./utils/sessionExecutionEngine";
import { mergePaneRuntimeOverride, type PaneRuntimeOverride } from "./types/paneRuntimeOverride";
import { isSessionExecutionEngine, type SessionExecutionEngine } from "./constants/sessionExecutionEngine";
import type { PaneClaudeProxyRoute } from "./types/paneRuntimeOverride";
import { resolveChatContextRepository } from "./utils/workspaceSelectionState";
import {
  capWorkflowTaskEvents,
  collectLiveWorkflowTaskIds,
  mergeWorkflowTasksForSession,
  pruneRecordByTaskIds,
  removeWorkflowTasksForSessionCreators,
} from "./utils/pruneWorkflowTaskAuxMaps";
import { useAgentRegistryCodexAvailable } from "./hooks/useAgentRegistryCodexAvailable";
import { useAgentRegistryCursorAvailable } from "./hooks/useAgentRegistryCursorAvailable";
import { useAgentRegistryDeepseekAvailable } from "./hooks/useAgentRegistryDeepseekAvailable";
import { useAgentRegistryCodebuddyAvailable } from "./hooks/useAgentRegistryCodebuddyAvailable";
import { useAgentRegistryOpencodeAvailable } from "./hooks/useAgentRegistryOpencodeAvailable";
import { useAgentRegistryQoderAvailable } from "./hooks/useAgentRegistryQoderAvailable";
import { useAgentRegistryAntigravityAvailable } from "./hooks/useAgentRegistryAntigravityAvailable";
import {
  agentsView,
  authorView,
  botView,
  channelsView,
  cockpitView,
  mcpHubInspectTool,
  skillsHubInspectTool,
  inspectView,
  scheduledTasksView,
  workflowsView,
  useViewMode,
} from "./hooks/useViewMode";
import type { AuthorPane } from "./types/viewMode";
import { useRepoPanelPlacementDefault } from "./hooks/useRepoPanelPlacementDefault";
import type { PaneCount, PaneSlot } from "./constants/mainLayoutWidths";
import { useClaudeSessions, type ClaudeTurnCompletePayload } from "./hooks/useClaudeSessions";
import { useWiseHudBridge } from "./hooks/useWiseHudBridge";
import { useWiseMascotBridge } from "./hooks/useWiseMascotBridge";
import { useRepositoryList } from "./hooks/useRepositoryList";
import { openRepositoryRemoteInBrowser } from "./services/openRepositoryRemote";
import { openInFinder } from "./services/repository";
import { tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand } from "./services/openWorkspaceWithTerminalPreference";
import type { CommandPaletteSearchMode } from "./components/CommandPalette";
import { LazyAppWorkspaceLayout } from "./components/AppWorkspaceLayout.lazy";
import { AppWorkspaceLayoutShell } from "./components/AppWorkspaceLayoutShell";
import { RepositoryRunCommandModalHost } from "./components/RunCommand/RepositoryRunCommandModalHost";
import {
  dismissStuckOperations,
  getStuckOperationsSnapshot,
} from "./stores/operationWatchdogStore";
import { openRepositoryRunCommandModal } from "./stores/repositoryRunCommandModalStore";
import { useAppTheme } from "./stores/appThemeStore";
import {
  pruneRepositoryRunCommandRuntime,
  setRepositoryRunCommandConfigureHandler,
  startRepositoryRunCommand,
  stopRepositoryRunCommand,
} from "./stores/repositoryRunCommandRuntimeStore";
import { pruneCodeReviewFindingsSnapshots } from "./stores/codeReviewFindingsStore";
import { pruneSearchHistoryStore } from "./stores/searchHistoryStore";
import { pruneComposerCommonPhrasesStore } from "./stores/composerCommonPhrasesStore";
import {
  markExecutionEnvironmentDispatchItemExited,
} from "./stores/executionEnvironmentDispatchStore";
import { useMacTerminalDetectionBootstrap } from "./hooks/useMacTerminalDetectionBootstrap";
import { useBackgroundScriptRuntimeSync } from "./hooks/useBackgroundScriptRuntimeSync";
import { useWorkspaceTodoCountsBootstrap } from "./hooks/useWorkspaceTodoCountsBootstrap";
import {
  attachWorkspaceTodosOpenListener,
  requestWorkspaceTodoCreate,
} from "./stores/workspaceTodosPanelStore";
import type { ScheduledTasksOverlayTarget } from "./components/RepositoryScheduledTasksModal";
import { activateAssistantTemplate } from "./services/assistantTemplateActivation";
import { dispatchCockpitAssistantBrief } from "./services/cockpitBriefDispatch";
import type { AssistantEntry } from "./types/assistant";
import {
  readAuthorPaneFromSettings,
  readAuthorPaneFromStorage,
  resolveAuthorNavPane,
} from "./components/AuthorPanel/authorPaneStorage";
import {
  WISE_UI_EVENT_NAVIGATE,
  WISE_UI_EVENT_OPEN_CAPABILITY_HUB,
  type WiseUiCapabilityHubOpenDetail,
  type WiseUiNavigationDetail,
} from "./constants/wiseUiNavigationEvents";
import { setWorkbenchNavigationIntent } from "./stores/workbenchNavigationIntentStore";
import { updateWiseWorkbenchPulse } from "./stores/wiseWorkbenchPulseStore";
import { requestClaudePluginHubTab } from "./stores/claudePluginHubNavStore";
import { getActivePaneIndex, subscribeActivePaneIndex } from "./stores/activePaneIndexStore";
import { useGitActionShortcuts } from "./hooks/useGitActionShortcuts";
import { resolveExecutionToolsContext } from "./utils/executionToolsContext";
import { useDefaultExecutionEngineSetting } from "./components/DefaultConfigPanel/useDefaultExecutionEngineSetting";
import { cyclePaneCenterView, requestPaneCenterView } from "./stores/paneCenterViewControlStore";
import {
  requestWorkspaceRequirementCreate,
  toggleWorkspaceMemoPanel,
  WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION,
  WISE_UI_EVENT_RESUME_WORKSPACE_REQUIREMENT_SESSION,
  type ResumeWorkspaceRequirementSessionDetail,
} from "./stores/workspaceMemoPanelStore";
import { bindWorkspaceRequirementExecutionSession } from "./services/workspaceRequirementsStore";
import { toggleWorkspaceQuickActionsPanel } from "./stores/workspaceQuickActionsPanelStore";
import { reloadAppWindow } from "./services/window";
import {
  enterMainWindowSmallScreenSize,
  exitMainWindowSmallScreenSize,
  restoreMainWindowDefaultSize,
  toggleMainWindowFullscreen,
  type MainWindowLogicalSizeSnapshot,
} from "./services/mainWindowLayout";
import {
  isSmallScreenLogicalWidth,
  resolveInitialSmallScreenMode,
} from "./constants/mainLayoutWidths";
import { arrangeSmallScreenWindows, getCurrentMainWorkspaceWindowLabel, isPrimaryMainWorkspaceWindowLabel, PRIMARY_MAIN_WINDOW_LABEL } from "./services/mainWindow";
import {
  LEGACY_MULTI_PANE_LAYOUT_STATE_STORAGE_KEY,
  resolveCurrentMultiPaneLayoutStorageKey,
} from "./utils/multiPaneLayoutStorage";
import { isWiseAppFocused, isWiseWindowFocusedAsync } from "./utils/isWiseAppFocused";
import { wiseMascotShow } from "./services/wiseMascot";
import { startWindowMemoryReclaimer } from "./services/windowMemoryReclaimer";
import { closeTerminalSession } from "./services/terminal";
import { initGlobalAtMentionShortcutRouting } from "./services/globalScreenshotHotkey";
import {
  loadAtMentionShortcutByTargetFromStore,
  registerAtMentionGlobalShortcuts,
  saveDefaultExecutionEngineToStore,
  WISE_AT_MENTION_SHORTCUTS_CHANGED,
} from "./services/wiseDefaultConfigStore";
import { getTaskTemplate, setTaskTemplate } from "./services/projectState";
import {
  WORKFLOW_UI_EVENT_OPEN_ASSISTANT,
  WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE,
  WORKFLOW_UI_EVENT_OPEN_WORKFLOW_CONFIG,
  WORKFLOW_UI_EVENT_RUN_ASSISTANT_BRIEF,
  WORKFLOW_UI_EVENT_WORKFLOW_GRAPH_CHANGED,
  type OpenAssistantDetail,
  type OpenRepositoryFileDetail,
  type OpenWorkflowConfigDetail,
  type RunAssistantBriefDetail,
  type WorkflowGraphChangedDetail,
} from "./constants/workflowUiEvents";
import { listEmployeeTaskCounts, listEmployees, createEmployee, updateEmployee, deleteEmployee, moveEmployeeDisplayOrder } from "./services/employees";
import { deleteWorkflowTemplate, listWorkflowTemplates, saveWorkflowTemplate } from "./services/workflowTemplates";
import { getWorkflowGraph, saveWorkflowGraph, validateWorkflowGraph } from "./services/workflowGraphs";
import {
  endWorkflowTask,
  listTaskEvents,
  listTaskPendingEmployees,
  loadSessionWorkflowSnapshot,
  migrateWorkflowSessionTabReferences,
} from "./services/workflowTasks";
import { cancelClaudeInvocation, listClaudeSubagents } from "./services/claude";
import {
  dispatchAtMentionPromptToRepos,
  planAtMentionDispatch,
} from "./services/atMentionDispatch";
import { resolveProjectMainSessionAnchor } from "./utils/projectSessionAnchor";
import { normalizeSessionRepositoryPath } from "./utils/sessionHistoryScope";
import { WISE_WORKSPACE_REPOSITORY_SYNC_REQUESTED } from "./constants/workspaceRepositoryEvents";
import { requestExplorerCollapseToggle } from "./constants/explorerUiEvents";
import {
  matchWorkspaceExpandRunningRepositoriesShortcut,
  requestWorkspaceExpandRunningRepositories,
} from "./constants/workspaceSidebarUiEvents";
import { isKeyShortcutCaptureListening } from "./utils/keyShortcutCaptureLock";
import {
  matchGitPopoverToggleShortcut,
  requestTopbarGitPopoverToggle,
} from "./constants/gitUiEvents";
import { resolveChatTopbarContext, resolveProjectExplorerOpenPath, resolveScheduledTasksRepository } from "./utils/workspaceSelectionState";
import { resolveWorkspaceRootPath } from "./utils/projectSessionAnchor";
import {
  findOwnerProjectForRepositoryId,
  isMultiRepoProject,
} from "./utils/workspaceMode";
import { employeeInProjectScope, shouldHideEmployeeUi } from "./utils/projectRepositoryRoles";
import {
  buildProjectRoleTagOptions,
  buildRepositoryMentionOptions,
} from "./utils/projectRoleTagOptions";
import {
  resolveTeamPanelEmployeeMonitorItems,
  filterRepositoryMemberMonitorItemsBySelection,
  useMonitorOverview,
} from "./hooks/useMonitorOverview";
import { useExecutionEnvironmentDispatchHistoryDays } from "./hooks/useExecutionEnvironmentDispatchHistoryDays";
import { useExecutionEnvironmentDispatchWorkerTranscriptPreload } from "./hooks/useExecutionEnvironmentDispatchWorkerTranscriptPreload";
import { useSessionConversationTasks } from "./hooks/useSessionConversationTasks";
import { dispatchExecutionEnvironmentFromMainSession } from "./services/executionEnvironmentDispatch";
import { dispatchSessionFeedbackLoopAnalysis } from "./services/sessionFeedbackLoopDispatch";
import { dispatchRuntimeAutoFix } from "./services/runtimeAutoFixDispatch";
import { usePageMonitorAutoFixReload } from "./hooks/usePageMonitorAutoFixReload";
import { useChromeSelectionRequirementIngest } from "./hooks/useChromeSelectionRequirementIngest";
import type { FeedbackLoopDispatchKind } from "./utils/sessionFeedbackLoopDispatch";
import { createFreshTerminalWorkerTab, isTerminalWorkerWiseTab } from "./services/terminalDispatch";
import {
  clampTerminalCenterPanelHost,
  closeTerminalCenterPanel,
  closeTerminalCenterPanelOnPane,
  collapseTerminalCenterPanel,
  collapseTerminalCenterPanelOnPane,
  toggleTerminalCenterPanel,
  useTerminalCenterPanelState,
} from "./stores/terminalCenterPanelStore";
import { resolveExecutionEnvironmentDispatchAnchorSessionId } from "./utils/executionEnvironmentDispatchAnchor";
import { parseExecutionEnvironmentDispatch } from "./utils/executionEnvironmentDispatch";
import {
  subscribeClaudeSessionsStructure,
  getClaudeSessionsStructureKey,
  getClaudeSessionSnapshot,
  getClaudeSessionsSnapshot,
} from "./stores/claudeSessionsLiveStore";
import { useMonitorSessionsForOverview } from "./hooks/useMonitorSessionsForOverview";
import { useLeftSidebarHubQuickEntries } from "./hooks/useLeftSidebarHubQuickEntries";
import { useMonitorPanelDefault } from "./hooks/useMonitorPanelDefault";
import { useLeftSidebarWorkspaceListDefault } from "./hooks/useLeftSidebarWorkspaceListDefault";
import { useLeftSidebarRequirementsPanelDefault } from "./hooks/useLeftSidebarRequirementsPanelDefault";
import { useWorkspaceListPlacementDefault } from "./hooks/useWorkspaceListPlacementDefault";
import { useLeftSidebarSectionOrder } from "./hooks/useLeftSidebarSectionOrder";
import { useLeftSidebarRepositoryIconBadgesDefault } from "./hooks/useLeftSidebarRepositoryIconBadgesDefault";
import { runDirectoryScheduledTaskNow, useScheduledClaudeTaskRunner } from "./hooks/useScheduledClaudeTaskRunner";
import { useCollaborationExecutionBridge } from "./hooks/useCollaborationExecutionBridge";
import { useCollaborationChannelPump } from "./hooks/useCollaborationChannelPump";
import { getCollabSessionSpawnExtras, migrateCollabSessionBindings } from "./stores/collabSessionSpawnStore";
import { useWorkspaceRequirementAutoDispatchEngine } from "./hooks/useWorkspaceRequirementAutoDispatch";
import { invalidateWorkflowRunCacheForRepository } from "./hooks/useWorkflowRun";
import { deleteAppSetting, getAppSetting, setAppSetting } from "./services/appSettingsStore";
import { persistMultiPaneLayoutState } from "./services/multiPaneLayoutPersist";
import { loadWiseDefaultConfig } from "./services/wiseDefaultConfigStore";
import { loadExecutionEngineModelDefaults } from "./services/executionEngineModelDefaults";
import { loadExecutionEngineReasoningDefaults } from "./services/executionEngineReasoningDefaults";
import { migratePromptContextSessionKey } from "./components/ClaudeChatInput/prompt-context";
import {
  loadClaudeConcurrencyLimits,
  type ClaudeConcurrencyLimitsMap,
} from "./services/claudeConcurrencyLimits";
import { resolveClaudeSpawnExtrasForSession } from "./services/claudeSpawnExtras";
import { ensureSessionDisplayLanguageLoaded } from "./services/sessionDisplayLanguage";
import {
  evaluateBeforeSpawnClaudeCode,
  resolveClaudeConcurrencyInvokeContext,
} from "./utils/claudeConcurrencyGate";
import {
  clearPersistedOmcBatchHistory,
} from "./utils/omcEmployeeBatchHistory";
import { isOmcMonitorEmployeeRecord } from "./utils/omcMonitorEmployeeSession";
import {
  normalizeRepositoryPathKey,
  isProjectRootSessionDisplayName,
} from "./utils/repositoryMainSessionBinding";
import type { WorkflowGraphRuntimeState } from "./services/workflowGraphRuntime";
import { useMultiRepoWorkspaceController, type MultiRepoExecutionScope } from "./hooks/useMultiRepoWorkspaceController";
import { MultiRepoWorkspaceModal } from "./components/LeftSidebar/MultiRepoWorkspaceModal";
import "./App.css";
import { toUiErrorMessage } from "./utils/appErrorMessage";
import { applyTemplate } from "./utils/templateString";
import {
  DEFAULT_PROJECT_SPLIT_TEMPLATE,
  DEFAULT_REPOSITORY_SPLIT_TEMPLATE,
  LEGACY_APP_SETTING_KEY_PROJECT_SPLIT_TEMPLATE,
  LEGACY_APP_SETTING_KEY_REPOSITORY_SPLIT_TEMPLATE,
} from "./constants/taskTemplates";
import {
  DEFAULT_WORKFLOW_VERDICT_MODE,
  WORKFLOW_VERDICT_MODE_STORAGE_KEY,
  type WorkflowVerdictMode,
} from "./constants/workflowVerdictMode";
import {
  capWorkflowRuntimeSnapshots,
  extractRuntimeSnapshotsFromEvents,
} from "./services/workflowGraphHelpers";
import { useMainLayoutModes } from "./hooks/useMainLayoutModes";
import { useAppSessionRouting } from "./hooks/useAppSessionRouting";
import { useAppSidebarSelection } from "./hooks/useAppSidebarSelection";
import type { ReconcileProjectMode } from "./constants/reconcileProjectMode";
import { useDingTalkAutomationInbound } from "./hooks/useDingTalkAutomationInbound";
import { useCodeReviewFixDispatch } from "./hooks/useCodeReviewFixDispatch";
import { CodeReviewHost } from "./components/CodeReviewPanel/CodeReviewHost";
import { CodexApprovalOverlay } from "./components/CodexApprovalOverlay";
import { CollabUiHost } from "./components/Collaboration/CollabUiHost";
import { HarnessEvolutionDrawerHost } from "./components/HarnessEvolution/HarnessEvolutionDrawerHost";
import { useOmcPluginInstalled } from "./hooks/useOmcPluginInstalled";
import { useOmcRuntime } from "./hooks/useOmcRuntime";
import { useWorkflowTeamAutomation } from "./hooks/useWorkflowTeamAutomation";
import { useWorkspaceMode } from "./hooks/useWorkspaceMode";
import {
  addProjectPrdWorkflow,
  listWorkflowProjectIds,
} from "./services/projectPrdScope";
import { startSessionExecutionErrorLogCapture } from "./stores/sessionExecutionErrorLogStore";


interface PersistedMultiPaneSlotV1 {
  slotId?: string;
  sessionId?: string | null;
  repositoryId?: number | null;
  executionEngine?: string;
  claudeProxyRoute?: PaneClaudeProxyRoute;
}

interface PersistedMultiPaneStateV1 {
  version: 1;
  paneCount: PaneCount;
  extraPanes: PersistedMultiPaneSlotV1[];
  primaryPaneRuntime?: PaneRuntimeOverride;
}

function normalizePersistedPaneCount(raw: unknown): PaneCount {
  return raw === 1 || raw === 2 || raw === 4 || raw === 6 || raw === 8 ? raw : 1;
}

function normalizePersistedExtraPanes(raw: unknown, paneCount: PaneCount): PaneSlot[] {
  const needed = Math.max(0, paneCount - 1);
  const rows = Array.isArray(raw) ? raw : [];
  const out: PaneSlot[] = [];
  for (let i = 0; i < needed; i += 1) {
    const row = (rows[i] ?? {}) as PersistedMultiPaneSlotV1;
    const slotIdRaw = typeof row.slotId === "string" ? row.slotId.trim() : "";
    out.push({
      slotId: slotIdRaw || `pane-restored-${Date.now()}-${i}`,
      sessionId: typeof row.sessionId === "string" && row.sessionId.trim() ? row.sessionId : null,
      repositoryId:
        typeof row.repositoryId === "number" && Number.isFinite(row.repositoryId)
          ? row.repositoryId
          : null,
      executionEngine:
        typeof row.executionEngine === "string" && isSessionExecutionEngine(row.executionEngine)
          ? row.executionEngine
          : undefined,
      claudeProxyRoute:
        row.claudeProxyRoute === "auto" || row.claudeProxyRoute === "bypass"
          ? row.claudeProxyRoute
          : undefined,
    });
  }
  return out;
}

// ── App ──

// 在首个会话挂载前同步订阅，避免启动壳为自动标题提前解析整套会话与消息模块。
startSessionAutoTitleSidecar();

export default function App() {
  /**
   * 顶层 View 状态机（参见 .trellis/spec/guides/agent-harness-architecture.md §3）。
   *
   * 取代历史上的 6 个互斥布尔（promptsMode / mcpHubMode / skillsHubMode /
   * missionControlMode）。
   * P0 通过 `viewMode.legacy.*` 提供过渡期兼容；P1 后 AppWorkspaceLayout 自身
   * 从 `viewMode` 派生这些布尔，AppImpl 不再依赖 legacy 别名。
   */
  const viewMode = useViewMode();
  // 顶层拿 antd App context：run_script 失败时通过 modal 弹出可滚动的完整 stderr/stdout，
  // 比 message.error 顶部 toast（一行）更适合排查长输出脚本（如 bun test）。
  const { modal: appModal } = AntdApp.useApp();
  useMacTerminalDetectionBootstrap();
  useBackgroundScriptRuntimeSync();
  useWorkspaceTodoCountsBootstrap();
  useEffect(() => attachWorkspaceTodosOpenListener(), []);
  const [lastAuthorPane, setLastAuthorPane] = useState(() => readAuthorPaneFromStorage());
  const [assistantInitialTarget, setAssistantInitialTarget] = useState<OpenAssistantDetail | null>(null);
  const [assistantOpenRequestKey, setAssistantOpenRequestKey] = useState(0);
  const [cockpitSurfaceInitialAssistantId, setCockpitSurfaceInitialAssistantId] = useState<string | null>(null);
  const [cockpitActiveAssistantId, setCockpitActiveAssistantId] = useState<string | null>(null);
  const [cockpitResumeAssistantId, setCockpitResumeAssistantId] = useState<string | null>(null);
  const [scheduledTasksOverlay, setScheduledTasksOverlay] = useState<ScheduledTasksOverlayTarget | null>(null);
  const [workspaceCreateRequest, setWorkspaceCreateRequest] = useState(0);
  const [standaloneRepoAddRequest, setStandaloneRepoAddRequest] = useState(0);
  const [repositorySplitTemplate, setRepositorySplitTemplate] = useState("");
  const [projectSplitTemplate, setProjectSplitTemplate] = useState("");
  const { dark } = useAppTheme();
  const [smallScreenMode, setSmallScreenMode] = useState(() =>
    typeof window !== "undefined"
      ? resolveInitialSmallScreenMode({
          innerWidth: window.innerWidth,
          search: window.location.search,
        })
      : false,
  );
  const [collapsed, setCollapsed] = useState(() => smallScreenMode);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const autoCollapsedBySmallScreenRef = useRef(smallScreenMode);
  const prevSmallScreenRef = useRef(smallScreenMode);
  const preSmallScreenWindowSizeRef = useRef<MainWindowLogicalSizeSnapshot | null>(null);

  const toggleLeftSidebarManually = useCallback(() => {
    autoCollapsedBySmallScreenRef.current = false;
    setCollapsed((prev) => !prev);
  }, []);

  const handleToggleSmallScreenMode = useCallback(async () => {
    if (!prevSmallScreenRef.current) {
      prevSmallScreenRef.current = true;
      setSmallScreenMode(true);
      if (!collapsedRef.current) {
        autoCollapsedBySmallScreenRef.current = true;
        setCollapsed(true);
      }
      const snapshot = await enterMainWindowSmallScreenSize();
      if (snapshot) {
        preSmallScreenWindowSizeRef.current = snapshot;
      }
      return;
    }
    const shouldRestoreSidebar = autoCollapsedBySmallScreenRef.current;
    autoCollapsedBySmallScreenRef.current = false;
    const snapshot = preSmallScreenWindowSizeRef.current;
    preSmallScreenWindowSizeRef.current = null;
    prevSmallScreenRef.current = false;
    setSmallScreenMode(false);
    await exitMainWindowSmallScreenSize(snapshot);
    if (shouldRestoreSidebar) {
      setCollapsed(false);
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has("smallScreen")) return;
    params.delete("smallScreen");
    const next = params.toString();
    const newUrl = `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", newUrl);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => {
      const nextSmall = isSmallScreenLogicalWidth(window.innerWidth);
      if (nextSmall === prevSmallScreenRef.current) return;
      prevSmallScreenRef.current = nextSmall;
      setSmallScreenMode(nextSmall);
      if (nextSmall) {
        if (!collapsedRef.current) {
          autoCollapsedBySmallScreenRef.current = true;
          setCollapsed(true);
        }
      } else if (autoCollapsedBySmallScreenRef.current) {
        autoCollapsedBySmallScreenRef.current = false;
        setCollapsed(false);
      }
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  const {
    mounted: terminalPanelMounted,
    collapsed: terminalCollapsed,
  } = useTerminalCenterPanelState();

  const handleToggleTerminal = useCallback(() => {
    toggleTerminalCenterPanel(getActivePaneIndex() ?? 0);
  }, []);

  const handleCloseTerminalPanel = useCallback(() => {
    // 快捷键 / 全局关闭：只关当前活动屏；无活动屏时关全部。
    const active = getActivePaneIndex();
    if (active == null) {
      closeTerminalCenterPanel();
      return;
    }
    closeTerminalCenterPanelOnPane(active);
  }, []);

  const handleCollapseTerminal = useCallback(() => {
    const active = getActivePaneIndex();
    if (active == null) {
      collapseTerminalCenterPanel();
      return;
    }
    collapseTerminalCenterPanelOnPane(active);
  }, []);
  /** 中栏多屏模式屏数：1=单屏（关闭），2/4/6/8=多屏。 */
  const [paneCount, setPaneCount] = useState<PaneCount>(1);

  useEffect(() => {
    clampTerminalCenterPanelHost(paneCount);
  }, [paneCount]);

  useEffect(() => {
    let disposed = false;
    const stops: Array<() => void> = [];
    void import("./services/cursorAcpControlBridge").then(async ({ startCursorAcpControlBridge }) => {
      const disposer = await startCursorAcpControlBridge();
      if (disposed) {
        disposer();
        return;
      }
      stops.push(disposer);
    });
    void import("./services/opencodeAcpControlBridge").then(
      async ({ startOpencodeAcpControlBridge }) => {
        const disposer = await startOpencodeAcpControlBridge();
        if (disposed) {
          disposer();
          return;
        }
        stops.push(disposer);
      },
    );
    void import("./services/deepseekAcpControlBridge").then(
      async ({ startDeepseekAcpControlBridge }) => {
        const disposer = await startDeepseekAcpControlBridge();
        if (disposed) {
          disposer();
          return;
        }
        stops.push(disposer);
      },
    );
    void import("./services/codebuddyAcpControlBridge").then(
      async ({ startCodebuddyAcpControlBridge }) => {
        const disposer = await startCodebuddyAcpControlBridge();
        if (disposed) {
          disposer();
          return;
        }
        stops.push(disposer);
      },
    );
    return () => {
      disposed = true;
      for (const s of stops) s();
    };
  }, []);
  /** paneCount 的 ref：供 openRepositoryFileByEvent 等回调在多屏下避免污染全局 active。 */
  const paneCountRef = useRef(paneCount);
  paneCountRef.current = paneCount;
  /** 多屏模式下额外窗格槽位（Pane 0 始终是 activeSession）。 */
  const [extraPanes, setExtraPanes] = useState<PaneSlot[]>([]);
  /** 主窗格（Pane 0）运行时覆盖：执行引擎 / Claude 代理路由。 */
  const [primaryPaneRuntimeOverride, setPrimaryPaneRuntimeOverride] =
    useState<PaneRuntimeOverride | null>(null);
  const multiPaneStorageKeyRef = useRef(
    resolveCurrentMultiPaneLayoutStorageKey(getCurrentMainWorkspaceWindowLabel()),
  );
  const paneLayoutHydratedRef = useRef(false);
  const [paneLayoutHydrated, setPaneLayoutHydrated] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  /**
   * 搜索面板打开时预置的目录范围（仓库相对路径）。
   * 文件树右键"在此搜索"通过事件携带 scopeDir 写入此 state；快捷键打开时为 undefined（整个仓库）。
   */
  const [searchInitialScopeDir, setSearchInitialScopeDir] = useState<string | undefined>(undefined);
  const [searchMode, setSearchMode] = useState<CommandPaletteSearchMode>("filename");
  /**
   * 搜索面板的仓库路径 override：多屏下 per-pane 搜索按钮作用于该 pane 仓库，
   * 而非全局 activeRepository。undefined 时回退到 activeRepository?.path（单屏行为不变）。
   * 注：UI 侧状态，onClose 时清空；多屏文件路由不依赖它（改信任 repositoryFileOpenRequest）。
   */
  const [searchRepositoryPathOverride, setSearchRepositoryPathOverride] = useState<
    string | undefined
  >(undefined);
  const searchRepositoryPathOverrideRef = useRef<string | undefined>(undefined);
  searchRepositoryPathOverrideRef.current = searchRepositoryPathOverride;
  /** 右侧 Inspector 历史会话消息抽屉（由中栏「历史会话」列表打开；默认收起右栏时不强制展开） */
  const [inspectorHistorySessionId, setInspectorHistorySessionId] = useState<string | null>(null);

  useEffect(() => {
    return startSessionExecutionErrorLogCapture();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void readAuthorPaneFromSettings(lastAuthorPane).then((pane) => {
      if (cancelled) return;
      setLastAuthorPane(pane);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const windowLabel = getCurrentMainWorkspaceWindowLabel() ?? PRIMARY_MAIN_WINDOW_LABEL;
      const storageKey = resolveCurrentMultiPaneLayoutStorageKey(windowLabel);
      multiPaneStorageKeyRef.current = storageKey;
      try {
        let raw = (await getAppSetting(storageKey))?.trim();
        if (!raw && isPrimaryMainWorkspaceWindowLabel(windowLabel)) {
          const legacyRaw = (await getAppSetting(LEGACY_MULTI_PANE_LAYOUT_STATE_STORAGE_KEY))?.trim();
          if (legacyRaw) {
            raw = legacyRaw;
            void setAppSetting(storageKey, legacyRaw);
            void deleteAppSetting(LEGACY_MULTI_PANE_LAYOUT_STATE_STORAGE_KEY);
          }
        }
        if (!raw || cancelled) return;
        const parsed = JSON.parse(raw) as Partial<PersistedMultiPaneStateV1>;
        const restoredPaneCount = normalizePersistedPaneCount(parsed.paneCount);
        const restoredExtraPanes = normalizePersistedExtraPanes(parsed.extraPanes, restoredPaneCount);
        if (cancelled) return;
        setPaneCount(restoredPaneCount);
        setExtraPanes(restoredExtraPanes);
        if (restoredPaneCount > 1 && parsed.primaryPaneRuntime && typeof parsed.primaryPaneRuntime === "object") {
          setPrimaryPaneRuntimeOverride(
            mergePaneRuntimeOverride(null, parsed.primaryPaneRuntime as PaneRuntimeOverride),
          );
        } else {
          setPrimaryPaneRuntimeOverride(null);
        }
      } catch {
        void deleteAppSetting(storageKey);
      } finally {
        paneLayoutHydratedRef.current = true;
        setPaneLayoutHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!paneLayoutHydratedRef.current) return;
    const payload: PersistedMultiPaneStateV1 = {
      version: 1,
      paneCount,
      extraPanes: extraPanes.map((slot) => ({
        slotId: slot.slotId,
        sessionId: slot.sessionId,
        repositoryId: slot.repositoryId,
        executionEngine: slot.executionEngine,
        claudeProxyRoute: slot.claudeProxyRoute,
      })),
      primaryPaneRuntime: primaryPaneRuntimeOverride ?? undefined,
    };
    void persistMultiPaneLayoutState(multiPaneStorageKeyRef.current, JSON.stringify(payload));
  }, [paneCount, extraPanes, primaryPaneRuntimeOverride]);

  useEffect(() => {
    void loadWiseDefaultConfig().catch(() => {
      /* 启动时确保默认配置已迁入 app_settings */
    });
    // 回复语言供每轮对话同步读取，启动即 hydrate 内存缓存。
    void ensureSessionDisplayLanguageLoaded().catch(() => undefined);
    // 执行环境的模型 / 推理默认值供 Composer 与新建会话同步读取，启动即 hydrate。
    void loadExecutionEngineModelDefaults().catch(() => undefined);
    void loadExecutionEngineReasoningDefaults().catch(() => undefined);
  }, []);

  const enterAuthorPane = useCallback(
    (pane: AuthorPane) => {
      const resolved = resolveAuthorNavPane(pane);
      setSearchOpen(false);
      setLastAuthorPane(resolved);
      viewMode.enter(authorView(resolved));
    },
    [viewMode],
  );

  const handleAuthorPaneChange = useCallback(
    (pane: AuthorPane) => {
      const resolved = resolveAuthorNavPane(pane);
      setLastAuthorPane(resolved);
      viewMode.enter(authorView(resolved));
    },
    [viewMode],
  );
  const authorPane: AuthorPane = resolveAuthorNavPane(
    viewMode.view.kind === "author" ? viewMode.view.pane : lastAuthorPane,
  );
  const authorWorkflowPaneActive =
    (viewMode.view.kind === "author" && viewMode.view.pane === "workflows") ||
    viewMode.view.kind === "workflows";
  const [employeeConfigDefaultRepositoryIds, setEmployeeConfigDefaultRepositoryIds] = useState<number[]>([]);
  /** 非空：从需求面板打开员工配置，新建成功后自动关联到该 Workspace。 */
  const [employeeConfigPrdProjectId, setEmployeeConfigPrdProjectId] = useState<string | null>(null);
  /** 从需求面板打开员工配置时拉取，用于表格「始终显示」Workspace 显式关联的员工 id。 */
  const [employeeConfigPrdVisibleEmployeeIds, setEmployeeConfigPrdVisibleEmployeeIds] = useState<string[]>([]);
  const [employeeAgentTypeOptions, setEmployeeAgentTypeOptions] = useState<string[]>(["executor"]);
  /** 非空：从需求面板打开团队配置，保存模板后自动关联到该 Workspace。 */
  const [workflowConfigPrdProjectId, setWorkflowConfigPrdProjectId] = useState<string | null>(null);
  const [workflowConfigInitialWorkflowId, setWorkflowConfigInitialWorkflowId] = useState<string | null>(null);
  /** workflowId -> [projectId, ...] map，用于 WorkflowConfigModal 中展示已关联 Workspace。 */
  const [workflowProjectIdsMap, setWorkflowProjectIdsMap] = useState<Record<string, string[]>>({});
  const [employeeLoading, setEmployeeLoading] = useState(false);
  const [workflowLoading, setWorkflowLoading] = useState(false);
  const [monitorDrawerTarget, setMonitorDrawerTarget] = useState<MonitorDrawerTarget | null>(null);
  const [employees, setEmployees] = useState<EmployeeItem[]>([]);
  const [employeeTaskCounts, setEmployeeTaskCounts] = useState<EmployeeTaskCountItem[]>([]);
  const [workflowTemplates, setWorkflowTemplates] = useState<WorkflowTemplateItem[]>([]);
  const [workflowTasks, setWorkflowTasks] = useState<WorkflowTaskItem[]>([]);
  const [workflowTaskEventsByTaskId, setWorkflowTaskEventsByTaskId] = useState<Record<string, WorkflowTaskEventItem[]>>({});
  const commitWorkflowTaskEventsByTaskId = useCallback(
    (action: React.SetStateAction<Record<string, WorkflowTaskEventItem[]>>) => {
      setWorkflowTaskEventsByTaskId((prev) => {
        const raw = typeof action === "function" ? action(prev) : action;
        let changed = raw !== prev;
        const next: Record<string, WorkflowTaskEventItem[]> = {};
        for (const [taskId, events] of Object.entries(raw)) {
          const capped = capWorkflowTaskEvents(events);
          next[taskId] = capped;
          if (prev[taskId] !== capped || capped.length !== events.length) {
            changed = true;
          }
        }
        if (Object.keys(prev).length !== Object.keys(next).length) {
          changed = true;
        }
        return changed ? next : prev;
      });
    },
    [],
  );
  const [taskPendingEmployeesByTaskId, setTaskPendingEmployeesByTaskId] = useState<Record<string, Array<{ employeeId: string; name: string }>>>({});
  const [workflowRuntimeStateByTaskId, setWorkflowRuntimeStateByTaskId] = useState<Record<string, WorkflowGraphRuntimeState>>({});
  const [workflowRuntimeSnapshotsByTaskId, setWorkflowRuntimeSnapshotsByTaskId] = useState<Record<string, WorkflowRuntimeStepSnapshot[]>>({});
  const commitWorkflowRuntimeSnapshotsByTaskId = useCallback(
    (action: React.SetStateAction<Record<string, WorkflowRuntimeStepSnapshot[]>>) => {
      setWorkflowRuntimeSnapshotsByTaskId((prev) => {
        const raw = typeof action === "function" ? action(prev) : action;
        let changed = raw !== prev;
        const next: Record<string, WorkflowRuntimeStepSnapshot[]> = {};
        for (const [taskId, snapshots] of Object.entries(raw)) {
          const capped = capWorkflowRuntimeSnapshots(snapshots);
          next[taskId] = capped;
          if (prev[taskId] !== capped) {
            changed = true;
          }
        }
        if (Object.keys(prev).length !== Object.keys(next).length) {
          changed = true;
        }
        return changed ? next : prev;
      });
    },
    [],
  );
  /** 供团队自动推进异步回调读取最新状态，避免驳回回退后闭包内 task 阶段索引滞后误判「未推进」而提前 return。 */
  const workflowTasksRef = useRef(workflowTasks);
  workflowTasksRef.current = workflowTasks;
  const taskPendingEmployeesByTaskIdRef = useRef(taskPendingEmployeesByTaskId);
  taskPendingEmployeesByTaskIdRef.current = taskPendingEmployeesByTaskId;
  const workflowRuntimeStateByTaskIdRef = useRef(workflowRuntimeStateByTaskId);
  workflowRuntimeStateByTaskIdRef.current = workflowRuntimeStateByTaskId;
  const workflowTaskEventsByTaskIdRef = useRef(workflowTaskEventsByTaskId);
  workflowTaskEventsByTaskIdRef.current = workflowTaskEventsByTaskId;
  const workflowRuntimeSnapshotsByTaskIdRef = useRef(workflowRuntimeSnapshotsByTaskId);
  workflowRuntimeSnapshotsByTaskIdRef.current = workflowRuntimeSnapshotsByTaskId;
  const applyWorkflowTasksForSession = useCallback(
    (
      sessionId: string,
      tasks: WorkflowTaskItem[],
      eventEntries: ReadonlyArray<readonly [string, WorkflowTaskEventItem[]]>,
      pendingEntries: ReadonlyArray<readonly [string, Array<{ employeeId: string; name: string }>]>,
      options?: { dropCreatorIds?: ReadonlySet<string> },
    ) => {
      let baseTasks = workflowTasksRef.current;
      if (options?.dropCreatorIds?.size) {
        baseTasks = removeWorkflowTasksForSessionCreators(baseTasks, options.dropCreatorIds);
      }
      const merged = mergeWorkflowTasksForSession(baseTasks, sessionId, tasks);
      const liveTaskIds = collectLiveWorkflowTaskIds(merged);
      const snapshotEntries = eventEntries.map(
        ([taskId, events]) => [taskId, extractRuntimeSnapshotsFromEvents(events)] as const,
      );
      setWorkflowTasks(merged);
      commitWorkflowTaskEventsByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds, eventEntries));
      commitWorkflowRuntimeSnapshotsByTaskId((prev) =>
        pruneRecordByTaskIds(prev, liveTaskIds, snapshotEntries),
      );
      setTaskPendingEmployeesByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds, pendingEntries));
      setWorkflowRuntimeStateByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds));
    },
    [commitWorkflowTaskEventsByTaskId, commitWorkflowRuntimeSnapshotsByTaskId],
  );
  const [workflowGraphsByWorkflowId, setWorkflowGraphsByWorkflowId] = useState<Record<string, WorkflowGraph>>({});
  const [workflowGraphStatusByWorkflowId, setWorkflowGraphStatusByWorkflowId] = useState<Record<string, string>>({});
  const moveOmcRuntimeSessionIdRef = useRef<(fromTabId: string, toClaudeSessionId: string) => void>(() => {});
  /** 与侧栏「结束」共用同一份实现，供监控抽屉内结束 OMC 复用。 */
  const handleStopEmployeeMonitorRef = useRef<(employeeId: string) => void>(() => {});
  const [workflowVerdictMode, setWorkflowVerdictMode] = useState<WorkflowVerdictMode>(DEFAULT_WORKFLOW_VERDICT_MODE);
  useEffect(() => {
    let cancelled = false;
    // 判定模式仅在工作流执行时使用，推迟到空闲期加载，避免与首屏渲染争抢主线程。
    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;
      void (async () => {
        try {
          const raw = (await getAppSetting(WORKFLOW_VERDICT_MODE_STORAGE_KEY))?.trim();
          if (cancelled || !raw) return;
          if (raw === "heuristic" || raw === "structured_only" || raw === "structured_plus_extractor") {
            setWorkflowVerdictMode(raw);
          }
        } catch {
          // ignore setting read errors, keep default mode
        }
      })();
    }, { timeoutMs: 2000 });
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, []);

  const {
    repositories,
    repositoryChildrenByParentPath,
    projects,
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    loading: repositoryListLoading,
    setActiveRepositoryId,
    setActiveProjectId,
    setActiveRepositoryWithOwner,
    handleCreateProject,
    handleUpdateProject,
    handleUpdateProjectSddMode,
    handleDeleteProject,
    handleAddRepositoryToProject,
    handleAddFloatingRepository,
    handlePromoteFloatingRepositoryToProject,
    handleDetachRepositoryFromProject,
    handleRemoveRepository,
    handleUpdateRepositorySddMode,
    handleUpdateRepositoryIconBadge,
    handleRenameRepository,
    handleRebindRepositoryPath,
    handleReorderRepositoriesInProject,
    handleReorderWorkspaceRepositories,
    handleSetWorkspaceRepositoryHidden,
    handleShowAllWorkspaceRepositories,
    handleReconcileProjectWorkspace,
    handleReconcileRepositoryChildren,
    handleUpdateRepositoryMainOwnerAgent,
    handleUpdateRepositoryExecutionEngine,
    handleUpdateRepositoryOpenAppId,
    handleUpdateProjectOpenAppId,
    pinnedProjectIds,
    togglePinProject,
    floatingRepositories,
    workspaceRepositoryOrder,
    hiddenWorkspaceRepositoryIds,
    standaloneRepos,
  } = useRepositoryList();

  const workspaceRepositorySyncInFlightRef = useRef(new Map<string, Promise<unknown>>());
  const workspaceRepositorySyncedAtRef = useRef(new Map<string, number>());
  const reconcileWorkspaceRepositories = useCallback((projectId: string) => {
    const inFlight = workspaceRepositorySyncInFlightRef.current.get(projectId);
    if (inFlight) return inFlight;
    const lastSyncedAt = workspaceRepositorySyncedAtRef.current.get(projectId) ?? 0;
    if (Date.now() - lastSyncedAt < 15_000) return Promise.resolve();
    const sync = handleReconcileProjectWorkspace(projectId, "repos_only")
      .then((result) => {
        workspaceRepositorySyncedAtRef.current.set(projectId, Date.now());
        return result;
      })
      .finally(() => workspaceRepositorySyncInFlightRef.current.delete(projectId));
    workspaceRepositorySyncInFlightRef.current.set(projectId, sync);
    return sync;
  }, [handleReconcileProjectWorkspace]);

  useEffect(() => {
    const onWorkspaceRepositorySyncRequested = (event: Event) => {
      const projectId = (event as CustomEvent<{ projectId?: string }>).detail?.projectId;
      if (!projectId || !projects.some((item) => item.id === projectId && item.rootPath?.trim())) return;
      void reconcileWorkspaceRepositories(projectId).catch((error: unknown) => {
        console.warn("reconcile workspace repositories requested by Git panel", error);
      });
    };
    window.addEventListener(WISE_WORKSPACE_REPOSITORY_SYNC_REQUESTED, onWorkspaceRepositorySyncRequested);
    return () => window.removeEventListener(WISE_WORKSPACE_REPOSITORY_SYNC_REQUESTED, onWorkspaceRepositorySyncRequested);
  }, [projects, reconcileWorkspaceRepositories]);

  const pendingWorkspaceSync = useRef<(() => void) | undefined>(undefined);
  const scheduleWorkspaceSync = useCallback((projectId?: string) => {
    pendingWorkspaceSync.current?.();
    pendingWorkspaceSync.current = projectId ? runAfterWorkspaceSwitch(() => {
      void reconcileWorkspaceRepositories(projectId).catch((error: unknown) => {
        console.warn("reconcile workspace repositories", error);
      });
    }) : undefined;
  }, [reconcileWorkspaceRepositories]);

  useEffect(() => () => pendingWorkspaceSync.current?.(), []);
  useEffect(() => {
    if (repositoryListLoading || !activeProjectId) return;
    const project = projects.find((item) => item.id === activeProjectId);
    if (project?.rootPath?.trim()) scheduleWorkspaceSync(activeProjectId);
  }, [activeProjectId, projects, scheduleWorkspaceSync, repositoryListLoading]);

  const [capabilityHubOpen, setCapabilityHubOpen] = useState(false);
  const [capabilityHubInitialQuery, setCapabilityHubInitialQuery] = useState("");

  useEffect(() => {
    const onOpenCapabilityHub = (event: Event) => {
      const detail = (event as CustomEvent<WiseUiCapabilityHubOpenDetail>).detail;
      setCapabilityHubInitialQuery(detail?.initialQuery ?? "");
      setCapabilityHubOpen(true);
    };
    window.addEventListener(WISE_UI_EVENT_OPEN_CAPABILITY_HUB, onOpenCapabilityHub);
    return () => window.removeEventListener(WISE_UI_EVENT_OPEN_CAPABILITY_HUB, onOpenCapabilityHub);
  }, []);

  useEffect(() => {
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<WiseUiNavigationDetail>).detail;
      if (!detail) return;
      if (detail.kind === "author") {
        if (detail.pane === "claude-plugins") {
          const tab = detail.query?.tab;
          if (tab === "installed" || tab === "catalog") {
            requestClaudePluginHubTab(tab);
          }
        }
        enterAuthorPane(detail.pane);
        return;
      }
      if (detail.kind === "workbench") {
        setSearchOpen(false);
        if (detail.tab || detail.workflowId || detail.agentId || detail.action || detail.query) {
          setWorkbenchNavigationIntent({
            workbench: detail.workbench,
            tab: detail.tab,
            workflowId: detail.workflowId,
            agentId: detail.agentId,
            action: detail.action,
            query: detail.query,
          });
        }
        if (detail.workbench === "chat") viewMode.enter({ kind: "chat" });
        else if (detail.workbench === "bot") viewMode.enter(botView(detail.agentId));
        else if (detail.workbench === "agents") viewMode.enter(agentsView());
        else if (detail.workbench === "workflows") viewMode.enter(workflowsView());
        else if (detail.workbench === "scheduled-tasks") viewMode.enter(scheduledTasksView());
        else if (detail.workbench === "channels") viewMode.enter(channelsView());
      }
    };
    window.addEventListener(WISE_UI_EVENT_NAVIGATE, onNavigate);
    return () => window.removeEventListener(WISE_UI_EVENT_NAVIGATE, onNavigate);
  }, [enterAuthorPane, viewMode]);

  const dockQueryAppliedRef = useRef(false);

  useEffect(() => {
    const liveRepoIds = new Set(repositories.map((repo) => repo.id));
    const liveRepoPaths = new Set(repositories.map((repo) => repo.path));
    pruneRepositoryRunCommandRuntime(liveRepoIds);
    pruneSearchHistoryStore(liveRepoIds);
    pruneComposerCommonPhrasesStore(liveRepoIds);
    pruneCodeReviewFindingsSnapshots(liveRepoPaths);
  }, [repositories]);

  useEffect(() => {
    if (dockQueryAppliedRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("dockRepoId");
    if (!raw) return;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      dockQueryAppliedRef.current = true;
      params.delete("dockRepoId");
      const next = params.toString();
      const newUrl = `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`;
      window.history.replaceState(null, "", newUrl);
      return;
    }
    const hasRepo = repositories.some((repo) => repo.id === parsed);
    if (!hasRepo) return;
    dockQueryAppliedRef.current = true;
    setActiveRepositoryWithOwner(parsed);
    params.delete("dockRepoId");
    const next = params.toString();
    const newUrl = `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", newUrl);
  }, [repositories, setActiveRepositoryWithOwner]);

  const auxWindowTitleRef = useRef("");
  useEffect(() => {
    try {
      const label = getCurrentMainWorkspaceWindowLabel();
      if (!label || isPrimaryMainWorkspaceWindowLabel(label)) return;
      const repo =
        activeRepositoryId != null
          ? repositories.find((item) => item.id === activeRepositoryId) ?? null
          : null;
      const suffix = repo?.name?.trim() || repo?.path?.split(/[/\\]/).filter(Boolean).pop();
      const nextTitle = suffix ? `Wise — ${suffix}` : "Wise";
      if (auxWindowTitleRef.current === nextTitle) return;
      auxWindowTitleRef.current = nextTitle;
      void getCurrentWindow().setTitle(nextTitle);
    } catch {
      /* 浏览器预览 / 非 Tauri */
    }
  }, [activeRepositoryId, repositories]);

  const handleOpenExecutionEnvironment = useCallback(() => {
    enterAuthorPane("engine-registry");
  }, [enterAuthorPane]);

  const openRepositoryRunCommandConfigure = useCallback((repository: Pick<Repository, "id" | "path">) => {
    openRepositoryRunCommandModal({
      repositoryId: repository.id,
      repositoryPath: repository.path,
    });
  }, []);

  useEffect(() => {
    setRepositoryRunCommandConfigureHandler(openRepositoryRunCommandConfigure);
    return () => setRepositoryRunCommandConfigureHandler(undefined);
  }, [openRepositoryRunCommandConfigure]);

  const handleStartRepositoryRunCommand = useCallback(
    (repository: Repository) => {
      void startRepositoryRunCommand({
        repository,
        onRequestConfigure: () => openRepositoryRunCommandConfigure(repository),
      });
    },
    [openRepositoryRunCommandConfigure],
  );

  const handleStopRepositoryRunCommand = useCallback(
    (repository: Repository) => {
      void stopRepositoryRunCommand(repository);
    },
    [],
  );

  const migrateRepositoryMainSessionBindingTabIdsRef = useRef<
    (fromTabId: string, toClaudeSessionId: string) => void
  >(() => {});

  /** 从侧栏仓库打开员工配置：与需求面板相同的 Owner 表格式，但不写 project_prd。 */
  const [employeeConfigRepositoryOwnerScopeOnly, setEmployeeConfigRepositoryOwnerScopeOnly] = useState(false);
  const [employeeConfigInitialCreateEmployeeName, setEmployeeConfigInitialCreateEmployeeName] = useState<string | null>(null);

  const [claudeConcurrencyLimitsMap, setClaudeConcurrencyLimitsMap] = useState<ClaudeConcurrencyLimitsMap>({});

  useEffect(() => {
    let cancelled = false;
    // 并发上限仅在 spawn Claude 时使用，推迟到空闲期加载，避免与首屏渲染争抢主线程。
    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;
      void (async () => {
        try {
          const loaded = await loadClaudeConcurrencyLimits();
          if (!cancelled) {
            setClaudeConcurrencyLimitsMap(loaded);
          }
        } catch {
          if (!cancelled) {
            setClaudeConcurrencyLimitsMap({});
          }
        }
      })();
    }, { timeoutMs: 2000 });
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, []);

  const beforeSpawnClaudeRef = useRef<
    ((session: ClaudeSession) => { ok: true } | { ok: false; message: string }) | null
  >(null);

  const claudeConcurrencyInvokeContextRef = useRef<
    ((session: ClaudeSession) => { concurrencyScopeKey: string; concurrencyLimit: number } | null) | null
  >(null);

  const claudeSpawnExtrasContextRef = useRef<
    ((session: ClaudeSession, nativeSlashCommand: boolean) => Promise<import("./services/claudeSpawnExtras").ClaudeSpawnCliExtras | null>) | null
  >(null);

  const resolveExecutionEngineRef = useRef<
    ((session: ClaudeSession) => import("./types").SessionExecutionEngine) | null
  >(null);

  const resolveExecutionRepositoryPathRef = useRef<
    ((session: ClaudeSession) => string) | null
  >(null);

  const resolveMultiRepoScopeRef = useRef<
    ((session: ClaudeSession) => MultiRepoExecutionScope | null) | null
  >(null);

  const resolveClaudeProxyBypassRef = useRef<
    ((session: ClaudeSession) => boolean) | null
  >(null);

  const codexAvailable = useAgentRegistryCodexAvailable();
  const cursorAvailable = useAgentRegistryCursorAvailable();
  const opencodeAvailable = useAgentRegistryOpencodeAvailable();
  const qoderAvailable = useAgentRegistryQoderAvailable();
  const antigravityAvailable = useAgentRegistryAntigravityAvailable();
  const deepseekAvailable = useAgentRegistryDeepseekAvailable();
  const codebuddyAvailable = useAgentRegistryCodebuddyAvailable();

  const handleUpdateEmployeeExecutionEngine = useCallback(
    async (employeeId: string, engine: import("./types").SessionExecutionEngine) => {
      const row = employees.find((e) => e.id === employeeId);
      if (!row) return;
      setEmployees((prev) =>
        prev.map((e) => (e.id === employeeId ? { ...e, executionEngine: engine } : e)),
      );
      await updateEmployee({
        employeeId,
        name: row.name,
        agentType: row.agentType,
        enabled: row.enabled,
        repositoryIds: row.repositoryIds,
        projectIds: row.projectIds,
        executionEngine: engine,
      });
    },
    [employees],
  );

  const syncPaneSessionExecutionEngineRef = useRef<
    (paneIndex: number, nextEngine: SessionExecutionEngine) => void
  >(() => {});

  const handleUpdatePaneRuntimeOverride = useCallback(
    (paneIndex: number, patch: Partial<PaneRuntimeOverride>) => {
      if (paneCount <= 1) return;
      if (patch.executionEngine) {
        syncPaneSessionExecutionEngineRef.current(paneIndex, patch.executionEngine);
      }
      if (paneIndex === 0) {
        setPrimaryPaneRuntimeOverride((prev) => mergePaneRuntimeOverride(prev, patch));
        return;
      }
      const slotIndex = paneIndex - 1;
      setExtraPanes((prev) => {
        if (slotIndex < 0 || slotIndex >= prev.length) return prev;
        const slot = prev[slotIndex];
        if (!slot) return prev;
        const merged = mergePaneRuntimeOverride(
          {
            executionEngine: slot.executionEngine,
            claudeProxyRoute: slot.claudeProxyRoute,
          },
          patch,
        );
        const next = [...prev];
        next[slotIndex] = {
          ...slot,
          executionEngine: merged.executionEngine,
          claudeProxyRoute: merged.claudeProxyRoute,
        };
        return next;
      });
    },
    [paneCount],
  );

  const advanceTeamAfterTurnRef = useRef<(p: ClaudeTurnCompletePayload) => void>(() => {});

  const moveDingTalkAutomationPendingSessionIdRef = useRef<(fromTabId: string, toClaudeSessionId: string) => void>(() => {});
  const moveWorkflowAutomationSessionIdRef = useRef<(fromTabId: string, toClaudeSessionId: string) => void>(() => {});
  const purgeWorkflowWorkerSessionBindingsRef = useRef<(sessionIds: ReadonlySet<string>) => void>(() => {});
  /** 在 `sessionsLatestRef` 就绪后每帧赋值：DB 迁移 workflow 会话引用 + 刷新任务列表（见 `handleSessionTabIdMigrated`）。 */
  const postSessionTabMigrationRef = useRef<(fromTabId: string, toClaudeSessionId: string) => void>(() => {});
  /**
   * 同步更新 extraPanesLatestRef 的 session.id 迁移函数（由 useMainLayoutModes 提供，在下方解构）。
   * 用 ref 桥接，使 handleSessionTabIdMigrated 可以在 useMainLayoutModes 之前定义而无 TDZ。
   */
  const markSessionTabMigratedRef = useRef<(fromTabId: string, toClaudeSessionId: string) => void>(() => {});

  const handleSessionTabIdMigrated = useCallback(
    (fromTabId: string, toClaudeSessionId: string) => {
      // 走 markSessionTabMigrated：同步写 extraPanesLatestRef，避免 effect 727
      // （清理已不存在的 session 引用）在迁移瞬态误清 companion slot。
      migrateCollabSessionBindings(fromTabId, toClaudeSessionId);
      migrateFloatingSessionId(fromTabId, toClaudeSessionId);
      markSessionTabMigratedRef.current(fromTabId, toClaudeSessionId);
      migrateRepositoryMainSessionBindingTabIdsRef.current(fromTabId, toClaudeSessionId);
      void migratePromptContextSessionKey(fromTabId, toClaudeSessionId);
      moveWorkflowAutomationSessionIdRef.current(fromTabId, toClaudeSessionId);
      moveDingTalkAutomationPendingSessionIdRef.current(fromTabId, toClaudeSessionId);
      moveOmcRuntimeSessionIdRef.current(fromTabId, toClaudeSessionId);
      postSessionTabMigrationRef.current(fromTabId, toClaudeSessionId);
    },
    [],
  );

  const floatingSessionId = useFloatingSessionId();

  const companionSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (paneCount > 1) {
      for (const pane of extraPanes) {
        if (pane.sessionId) ids.add(pane.sessionId);
      }
    }
    if (floatingSessionId) {
      ids.add(floatingSessionId);
    }
    return [...ids];
  }, [paneCount, extraPanes, floatingSessionId]);

  const {
    sessions,
    sessionsLiveRef,
    activeSessionId,
    createSession,
    updateSessionModel,
    updateSessionConnectionKind,
    updateSessionUltracodeOverride,
    updateSessionCodexReasoningEffort,
    updateSessionClaudeReasoningEffort,
    updateSessionExecutionEngine,
    executeSession,
    executeTerminalSession,
    appendSystemMessage,
    appendUserMessage,
    sendMessageToSession,
    closeSession,
    deleteSession,
    switchSession,
    cancelSession,
    stopSessionConversationTask,
    respondToQuestion,
    dismissQuestion,
    respondToPermission,
    toggleTodo,
    restoreTodosFromTranscript,
    restorePendingPermissionFromTranscript,
    clearFollowups,
    clearRevertItems,
    sendFollowup,
    restoreRevert,
    refreshDiskSessionsForRepository,
    tabsHydrated,
    reloadFullDiskTranscript,
    loadMoreTranscriptFromDisk,
    compactSessionHistory,
    clearSessionHistory,
    releaseSessionHostProcess,
    resumeSessionFromMonitorDrawer,
    ensureSessionForMonitorDrawer,
  } = useClaudeSessions({
    subscribeLive: false,
    onClaudeTurnComplete: (p) => {
      advanceTeamAfterTurnRef.current(p);
    },
    beforeSpawnClaudeRef,
    claudeConcurrencyInvokeContextRef,
    claudeSpawnExtrasContextRef,
    resolveExecutionEngineRef,
    resolveExecutionRepositoryPathRef,
    resolveMultiRepoScopeRef,
    resolveClaudeProxyBypassRef,
    onClaudeSpawnBlocked: (blockedMessage) => {
      message.warning(blockedMessage);
    },
    companionSessionIds,
    onSessionTabIdMigrated: handleSessionTabIdMigrated,
  });

  const sessionsStructureKey = useSyncExternalStore(
    subscribeClaudeSessionsStructure,
    getClaudeSessionsStructureKey,
    getClaudeSessionsStructureKey,
  );

  const onCloseSessionWorkflowCleanup = useCallback((creatorIds: Set<string>) => {
    const nextTasks = removeWorkflowTasksForSessionCreators(workflowTasksRef.current, creatorIds);
    const liveTaskIds = collectLiveWorkflowTaskIds(nextTasks);
    setWorkflowTasks(nextTasks);
    commitWorkflowTaskEventsByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds));
    commitWorkflowRuntimeSnapshotsByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds));
    setTaskPendingEmployeesByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds));
    setWorkflowRuntimeStateByTaskId((prev) => pruneRecordByTaskIds(prev, liveTaskIds));
    purgeWorkflowWorkerSessionBindingsRef.current(creatorIds);
  }, []);

  const {
    repositoryMainSessionBindings,
    repositoryMainBindingsLatestRef,
    repositoriesLatestRef,
    sessionsLatestRef,
    activeSessionIdLatestRef,
    releaseSessionHostProcessRef,
    migrateRepositoryMainSessionBindingTabIds,
    handlePersistRepositoryMainOwnerAgent,
    bindRepositoryMainSession,
    bindRepositoryMainSessionRef,
    jumpToSessionWithRepository,
    jumpToSessionWithRepositoryRef,
    handleArchiveWorkspaceSession,
    handleCloseSession,
    handleDeleteHistorySession,
    handleRemoveRepositoryWithSessionCleanup,
    handleRebindRepositoryPathWithSessionCleanup,
    handleDetachRepositoryFromProjectWithSessionCleanup,
  } = useAppSessionRouting({
    repositories,
    projects,
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    activeSessionId,
    sessions,
    sessionsLiveRef,
    setActiveRepositoryWithOwner,
    handleUpdateRepositoryMainOwnerAgent,
    handleRemoveRepository,
    handleRebindRepositoryPath,
    handleDetachRepositoryFromProject,
    closeSession,
    deleteSession,
    switchSession,
    releaseSessionHostProcess,
    onCloseSessionWorkflowCleanup,
  });

  migrateRepositoryMainSessionBindingTabIdsRef.current = migrateRepositoryMainSessionBindingTabIds;

  const employeesLatestRef = useRef(employees);
  employeesLatestRef.current = employees;
  const workflowTemplatesLatestRef = useRef(workflowTemplates);
  workflowTemplatesLatestRef.current = workflowTemplates;

  const monitorPanelDefault = useMonitorPanelDefault();
  const monitorOverviewActive =
    (monitorPanelDefault.visible &&
      (monitorPanelDefault.placement === "left" || monitorPanelDefault.placement === "right")) ||
    monitorDrawerTarget != null ||
    viewMode.view.kind === "inspect";

  /** 监控侧栏 / Drawer 用：指纹节流，避免流式时每帧跑巨型 useMonitorOverview */
  const sessionsSyncedForMonitorUi = useMonitorSessionsForOverview(sessionsLiveRef, monitorOverviewActive);

  const monitorPanelSessionsMerged = sessionsSyncedForMonitorUi;

  useEffect(() => {
    clearPersistedOmcBatchHistory();
  }, []);

  postSessionTabMigrationRef.current = (fromTabId, toClaudeSessionId) => {
    const repoPath =
      sessionsLatestRef.current.find((s) => s.id === toClaudeSessionId)?.repositoryPath?.trim() ?? "";
    void (async () => {
      try {
        await migrateWorkflowSessionTabReferences({ fromTabId, toSessionId: toClaudeSessionId });
      } catch (error) {
        console.error("migrate_workflow_session_tab_references failed:", error);
      }
      if (repoPath) {
        invalidateWorkflowRunCacheForRepository(repoPath);
      }
      try {
        const { tasks, eventEntries, pendingEntries } = await loadSessionWorkflowSnapshot(toClaudeSessionId);
        applyWorkflowTasksForSession(toClaudeSessionId, tasks, eventEntries, pendingEntries, {
          dropCreatorIds: new Set([fromTabId]),
        });
      } catch (error) {
        console.error("Reload workflow tasks after session tab id migration failed:", error);
      }
    })();
  };

  const extraPanesLatestRef = useRef(extraPanes);
  extraPanesLatestRef.current = extraPanes;
  const primaryPaneRuntimeOverrideLatestRef = useRef(primaryPaneRuntimeOverride);
  primaryPaneRuntimeOverrideLatestRef.current = primaryPaneRuntimeOverride;
  syncPaneSessionExecutionEngineRef.current = (paneIndex, nextEngine) => {
    const targetSessionId =
      paneIndex === 0
        ? activeSessionIdLatestRef.current
        : extraPanesLatestRef.current[paneIndex - 1]?.sessionId;
    if (!targetSessionId) return;
    const targetSession = sessionsLatestRef.current.find((item) => item.id === targetSessionId);
    const previousEngine =
      (paneIndex === 0
        ? primaryPaneRuntimeOverrideLatestRef.current?.executionEngine
        : extraPanesLatestRef.current[paneIndex - 1]?.executionEngine) ??
      (targetSession ? resolveExecutionEngineRef.current?.(targetSession) : undefined);
    void updateSessionExecutionEngine(targetSessionId, nextEngine, { previousEngine });
  };
  const paneCountLatestRef = useRef(paneCount);
  paneCountLatestRef.current = paneCount;
  const activeRepositoryIdLatestRef = useRef(activeRepositoryId);
  activeRepositoryIdLatestRef.current = activeRepositoryId;
  const activeProjectIdLatestRef = useRef(activeProjectId);
  activeProjectIdLatestRef.current = activeProjectId;
  const activeWorkspaceFocusLatestRef = useRef(activeWorkspaceFocus);
  activeWorkspaceFocusLatestRef.current = activeWorkspaceFocus;
  const projectsLatestRef = useRef(projects);
  projectsLatestRef.current = projects;

  useGitActionShortcuts((event) => {
    const gitPath = event.target instanceof Element
      ? event.target.closest("[data-git-repository-path]")?.getAttribute("data-git-repository-path") : null;
    if (gitPath) {
      const repository = repositoriesLatestRef.current.find(item => item.path === gitPath);
      return { repositoryPath: gitPath, repositoryName: repository?.name, executionEngine: repository?.executionEngine };
    }
    const focusedSessionId = event.target instanceof Element
      ? event.target.closest("[data-session-id]")?.getAttribute("data-session-id") : null;
    const paneIndex = getActivePaneIndex() ?? 0;
    const sessionId = focusedSessionId || (paneCountLatestRef.current > 1 && paneIndex > 0
      ? extraPanesLatestRef.current[paneIndex - 1]?.sessionId : activeSessionIdLatestRef.current);
    const session = sessionId ? sessionsLatestRef.current.find(item => item.id === sessionId) : undefined;
    if (session) return {
      repositoryPath: resolveExecutionRepositoryPathRef.current?.(session) || session.repositoryPath,
      repositoryName: session.repositoryName,
      executionEngine: resolveExecutionEngineRef.current?.(session) ?? session.executionEngine,
      model: session.model?.trim() || undefined,
    };
    const repository = repositoriesLatestRef.current.find(item => item.id === activeRepositoryIdLatestRef.current);
    return repository ? { repositoryPath: repository.path, repositoryName: repository.name, executionEngine: repository.executionEngine } : null;
  });

  useEffect(() => startWindowMemoryReclaimer(), []);

  useEffect(() => {
    const buildSessionPaneSpawnContext = (): SessionPaneSpawnContext => {
      const activeId = activeSessionIdLatestRef.current?.trim() ?? "";
      const activeSession = activeId
        ? sessionsLatestRef.current.find((item) => item.id === activeId) ?? null
        : null;
      const activeRepository =
        activeRepositoryIdLatestRef.current != null
          ? repositoriesLatestRef.current.find((item) => item.id === activeRepositoryIdLatestRef.current) ??
            null
          : null;
      const activeProject =
        activeProjectIdLatestRef.current != null
          ? projectsLatestRef.current.find((item) => item.id === activeProjectIdLatestRef.current) ?? null
          : null;
      const chatContextRepository = activeSession
        ? resolveChatContextRepository({
            activeRepository,
            activeProject,
            activeWorkspaceFocus: activeWorkspaceFocusLatestRef.current,
            repositories: repositoriesLatestRef.current,
            sessionRepositoryPath: activeSession.repositoryPath,
            sessionRepositoryName: activeSession.repositoryName,
          })
        : null;
      // 单屏时 Composer 改的是仓库/员工 executionEngine；多屏 override 不得覆盖，
      // 否则残留的 primaryPaneRuntime（含从多屏收起后未清除的持久化值）会导致 UI 已切换但 spawn 仍走旧引擎。
      const multiPane = paneCountLatestRef.current > 1;
      return {
        activeSessionId: activeId || null,
        chatContextRepository,
        primaryPaneRuntime: multiPane ? primaryPaneRuntimeOverrideLatestRef.current : null,
        extraPanes: multiPane ? extraPanesLatestRef.current : [],
      };
    };

    resolveExecutionEngineRef.current = (session) =>
      resolveEngineForSessionSpawn(
        session,
        repositoriesLatestRef.current,
        employeesLatestRef.current,
        buildSessionPaneSpawnContext(),
      );
    resolveExecutionRepositoryPathRef.current = (session) => {
      const multiRepoCwd = resolveMultiRepoScopeRef.current?.(session)?.cwd?.trim();
      if (multiRepoCwd) return multiRepoCwd;
      return resolveRepositoryPathForSessionSpawn(
        session,
        repositoriesLatestRef.current,
        employeesLatestRef.current,
        buildSessionPaneSpawnContext(),
      );
    };
    resolveClaudeProxyBypassRef.current = (session) =>
      resolveClaudeProxyBypassForSessionSpawn(
        session,
        repositoriesLatestRef.current,
        employeesLatestRef.current,
        buildSessionPaneSpawnContext(),
      );
    // 闭包仅捕获稳定的 ref 与模块级函数，resolve 被调用时才读取最新 ref.current，
    // 故只需在挂载时赋值一次；避免流式期间每帧重新创建并赋值闭包。
  }, []);

  const {
    flushDingTalkAutomationReplyForTurn,
    moveDingTalkAutomationPendingSessionId,
  } = useDingTalkAutomationInbound({
    activeProjectId,
    activeRepositoryId,
    bindRepositoryMainSession,
    createSession,
    executeSession,
    jumpToSessionWithRepository,
    projects,
    repositories,
    repositoryMainSessionBindings,
    sessions,
  });
  moveDingTalkAutomationPendingSessionIdRef.current = moveDingTalkAutomationPendingSessionId;

  useCodeReviewFixDispatch({ createSession, executeSession });

  const {
    getOmcMonitorStopSnapshot,
    handleCancelOmcDirectBatchInvocation,
    handleOpenOmcBatchInvocationDetail,
    markOmcBatchRuntimeAborted,
    moveOmcRuntimeSessionId,
    omcBatchRuntime,
  } = useOmcRuntime({
    employees,
    jumpToSessionWithRepository,
    repositoryMainSessionBindings,
    repositories,
    sessions,
  });
  moveOmcRuntimeSessionIdRef.current = moveOmcRuntimeSessionId;

  const handleStopSessionConversationTask = useCallback(
    (item: SessionConversationTaskItem) => {
      if (item.cancelMode === "invocation") {
        const key = item.invocationKey?.trim();
        if (!key) return;
        handleCancelOmcDirectBatchInvocation(key);
        void message.info("已请求结束后台任务");
        return;
      }
      // 后台 PTY 脚本：直接调 closeTerminalSession 让后端 killer.kill，
      // 并标 store exited。不走 stopSessionConversationTask/cancelSession
      // （那是 Claude host session，对 PTY 子进程无效）。
      if (item.source === "background_script") {
        const wid = item.workspaceId?.trim();
        const tid = item.terminalId?.trim();
        if (!wid || !tid) {
          void message.warning("后台脚本终端信息缺失，无法结束");
          return;
        }
        markExecutionEnvironmentDispatchItemExited({
          workerSessionId: tid,
          killedByUser: true,
          exitMessage: "已手动结束",
        });
        void closeTerminalSession(wid, tid).catch(() => undefined);
        void message.info("已请求结束后台脚本");
        return;
      }
      if (stopSessionConversationTask(item)) {
        void message.info("已请求结束执行");
        return;
      }
      const sid = item.sessionId?.trim();
      if (sid) {
        cancelSession(sid);
        void message.info("已请求结束执行");
      }
    },
    [cancelSession, handleCancelOmcDirectBatchInvocation, stopSessionConversationTask],
  );

  const {
    handleClaudeTurnComplete,
    handleComposerExecute,
    handleDecideWorkflowTask,
    handleSendMessageWithTask,
    moveWorkflowAutomationSessionId,
    notifyOmcEmployeeDirectBatchTaskDone,
    prepareFreshOmcEmployeeWorkerForDirectBatch,
    purgeWorkflowWorkerSessionBindings,
    refreshEmployeeData,
  } = useWorkflowTeamAutomation({
    activeSessionId,
    appendSystemMessage,
    closeSession: handleCloseSession,
    createSession,
    employees,
    executeSession,
    executeTerminalSession,
    flushDingTalkAutomationReplyForTurn,
    repositoryMainSessionBindings,
    repositories,
    sessions,
    sessionsLiveRef,
    setEmployeeTaskCounts,
    setEmployees,
    setTaskPendingEmployeesByTaskId,
    setWorkflowRuntimeSnapshotsByTaskId: commitWorkflowRuntimeSnapshotsByTaskId,
    setWorkflowRuntimeStateByTaskId,
    setWorkflowTaskEventsByTaskId: commitWorkflowTaskEventsByTaskId,
    setWorkflowTasks,
    taskPendingEmployeesByTaskId,
    workflowGraphStatusByWorkflowId,
    workflowGraphsByWorkflowId,
    workflowRuntimeSnapshotsByTaskId,
    workflowRuntimeStateByTaskId,
    workflowTaskEventsByTaskId,
    workflowTasks,
    workflowTemplates,
    workflowVerdictMode,
  });
  moveWorkflowAutomationSessionIdRef.current = moveWorkflowAutomationSessionId;
  purgeWorkflowWorkerSessionBindingsRef.current = purgeWorkflowWorkerSessionBindings;
  advanceTeamAfterTurnRef.current = handleClaudeTurnComplete;

  const createSessionRef = useRef(createSession);
  createSessionRef.current = createSession;
  const executeSessionRef = useRef(executeSession);
  executeSessionRef.current = executeSession;
  const closeSessionRef = useRef(closeSession);
  closeSessionRef.current = closeSession;
  const cancelSessionRef = useRef(cancelSession);
  cancelSessionRef.current = cancelSession;
  const handleComposerExecuteRef = useRef(handleComposerExecute);
  handleComposerExecuteRef.current = handleComposerExecute;
  const sendMessageToSessionRef = useRef(sendMessageToSession);
  sendMessageToSessionRef.current = sendMessageToSession;

  /** 需求派发按归属仓库锚定主会话时使用；在 useAppSidebarSelection 之后赋值（渲染期完成，事件触发前已就绪）。 */
  const ensureRepositoryMainSessionRef = useRef<
    ((repository: Repository) => Promise<string | null>) | null
  >(null);

  const handleDispatchExecutionEnvironment = useCallback(
    async (input: {
      prompt: string;
      userBubblePrompt?: string;
      defaultInstructionApplied?: string;
      requirementId?: string;
      requirementRepositoryId?: string | null;
    }) => {
      const requirementId = input.requirementId?.trim();
      // 需求派发优先发给需求归属仓库：有设置则锚定该仓库主会话，否则回退到当前选中仓库。
      let mainSessionId: string | null = null;
      const requirementRepositoryId =
        typeof input.requirementRepositoryId === "string" ? input.requirementRepositoryId.trim() : "";
      if (requirementRepositoryId) {
        const targetRepository = repositoriesLatestRef.current.find(
          (repo) => String(repo.id) === requirementRepositoryId,
        );
        if (targetRepository) {
          try {
            mainSessionId =
              (await ensureRepositoryMainSessionRef.current?.(targetRepository)) ?? null;
          } catch (err) {
            // 需求归属仓库主会话创建失败时回退到当前选中仓库，不中断派发。
            console.error("[DispatchExecutionEnvironment] ensure requirement repo session failed", err);
          }
        }
      }
      if (!mainSessionId) {
        mainSessionId =
          resolveExecutionEnvironmentDispatchAnchorSessionId({
            activeSessionId,
            sessions: sessionsLatestRef.current,
            repositoryMainSessionBindings: repositoryMainBindingsLatestRef.current,
            repositories: repositoriesLatestRef.current,
          }) ?? activeSessionId;
      }
      if (!mainSessionId) return;
      await dispatchExecutionEnvironmentFromMainSession(
        {
          getSessions: () => sessionsLatestRef.current,
          codexAvailable,
          cursorAvailable,
          opencodeAvailable,
          qoderAvailable,
          antigravityAvailable,
          deepseekAvailable,
          codebuddyAvailable,
          createSession,
          executeSession: (workerTabId, prompt, opts) => executeSession(workerTabId, prompt, opts),
          appendSystemMessage,
          activateWorkerSession: (workerSessionId) => {
            viewMode.enter({ kind: "chat" });
            requestPaneCenterView(0, "messages");
            jumpToSessionWithRepository(workerSessionId);
          },
          onWorkerSessionsStarted: requirementId
            ? (sessionIds) => {
                for (const sessionId of sessionIds) {
                  void bindWorkspaceRequirementExecutionSession(requirementId, sessionId);
                }
              }
            : undefined,
          closeSession,
        },
        {
          mainSessionId,
          prompt: input.prompt,
          userBubblePrompt: input.userBubblePrompt,
          defaultInstructionApplied: input.defaultInstructionApplied,
          requirementId: input.requirementId,
        },
      );
    },
    [
      activeSessionId,
      codexAvailable,
      cursorAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
      createSession,
      executeSession,
      appendSystemMessage,
      closeSession,
      jumpToSessionWithRepository,
      viewMode,
    ],
  );

  const handleDispatchSessionFeedbackLoop = useCallback(
    async (input: {
      anchorSessionId: string;
      prompt: string;
      kind: FeedbackLoopDispatchKind;
      cycleIndex?: number;
    }) => {
      const workerId = await dispatchSessionFeedbackLoopAnalysis(
        {
          getSessions: () => sessionsLatestRef.current,
          createSession,
          executeSession: (workerTabId, prompt, opts) => executeSession(workerTabId, prompt, opts),
        },
        input,
      );
      if (!workerId) throw new Error("反馈神经网任务未能启动");
    },
    [createSession, executeSession],
  );

  const handleDispatchRuntimeAutoFix = useCallback(
    async (input: {
      anchorSessionId: string;
      prompt: string;
      source: "page-monitor" | "run-command";
      pageMonitorSessionId?: string;
    }) => {
      return dispatchRuntimeAutoFix(
        {
          getSessions: () => sessionsLatestRef.current,
          createSession,
          executeSession: (workerTabId, prompt) => executeSession(workerTabId, prompt),
        },
        input,
      );
    },
    [createSession, executeSession],
  );

  useScheduledClaudeTaskRunner({
    repositoriesRef: repositoriesLatestRef,
    workflowTemplatesRef: workflowTemplatesLatestRef,
    createSessionRef,
    executeSessionRef,
    executeWithDispatchRef: handleComposerExecuteRef,
    closeSessionRef,
  });

  useCollaborationExecutionBridge({
    tabsHydrated,
    createSessionRef,
    executeSessionRef,
    cancelSessionRef,
    closeSessionRef,
  });
  useCollaborationChannelPump();

  // 自动派发并发控制：实时统计当前运行/连接中的会话数，动态决定每轮可派发条数。
  const countRunningSessionsRef = useRef<() => number>(() => 0);
  countRunningSessionsRef.current = () => {
    const sessions = getClaudeSessionsSnapshot();
    let running = 0;
    for (const session of sessions) {
      if (session.status === "running" || session.status === "connecting") {
        running += 1;
      }
    }
    return running;
  };

  // 自动派发补派兜底：收集当前运行/连接中会话关联的需求 id，
  // 用于判断「已派发但无对应运行会话」的需求是否需要按原逻辑补派。
  const getRunningRequirementIdsRef = useRef<() => ReadonlySet<string>>(() => new Set());
  getRunningRequirementIdsRef.current = () => {
    const ids = new Set<string>();
    for (const session of getClaudeSessionsSnapshot()) {
      if (
        (session.status === "running" || session.status === "connecting") &&
        session.requirementId
      ) {
        ids.add(session.requirementId);
      }
    }
    return ids;
  };

  useWorkspaceRequirementAutoDispatchEngine({
    countRunningSessionsRef,
    getRunningRequirementIdsRef,
  });

  usePageMonitorAutoFixReload({
    getSessions: () => sessionsLatestRef.current,
  });

  useChromeSelectionRequirementIngest({
    repositories,
    activeRepositoryId,
  });

  beforeSpawnClaudeRef.current = (session) =>
    evaluateBeforeSpawnClaudeCode({
      spawningSession: session,
      // 必须用 live snapshot：App 层 subscribeLive:false，React `sessions` 等结构
      // rAF 刷 status；刚结束的 running 若仍被当成占用，@引擎派发会误判并发已满而失败。
      sessions: getClaudeSessionsSnapshot(),
      projects,
      repositories,
      limitsMap: claudeConcurrencyLimitsMap,
      preferredProjectId: activeProjectId,
    });

  claudeConcurrencyInvokeContextRef.current = (session) =>
    resolveClaudeConcurrencyInvokeContext({
      session,
      projects,
      repositories,
      limitsMap: claudeConcurrencyLimitsMap,
      preferredProjectId: activeProjectId,
    });

  const multiRepoController = useMultiRepoWorkspaceController({
    repositories,
    repositoriesLoading: repositoryListLoading,
    repositoriesLatestRef,
    sessionsLatestRef,
    createSession,
    switchSession,
    releaseSessionHostProcess,
    enterChatView: useCallback(() => {
      viewMode.enter({ kind: "chat" });
    }, [viewMode]),
    registerFolderAsRepository: useCallback(
      (folderPath: string) => handleAddFloatingRepository("frontend", undefined, undefined, folderPath),
      [handleAddFloatingRepository],
    ),
  });
  resolveMultiRepoScopeRef.current = multiRepoController.resolveMultiRepoScope;

  claudeSpawnExtrasContextRef.current = async (session, nativeSlashCommand) =>
    getCollabSessionSpawnExtras(session.id) ??
    resolveClaudeSpawnExtrasForSession({
      session,
      projects,
      repositories,
      preferredProjectId: activeProjectId,
      activeAssistantId: viewMode.view.kind === "cockpit" ? cockpitActiveAssistantId : null,
      nativeSlashCommand,
    });

  const handleDispatchRepositoryMention = useCallback(
    (input: {
      prompt: string;
      userBubblePrompt?: string;
      defaultInstructionApplied?: string;
    }): boolean => {
      const activeProject = activeProjectId
        ? projects.find((item) => item.id === activeProjectId) ?? null
        : null;
      const plan = planAtMentionDispatch({
        activeProject,
        repositories: repositoriesLatestRef.current,
        prompt: input.prompt,
      });
      if (plan.kind !== "dispatch") {
        return false;
      }
      void dispatchAtMentionPromptToRepos({
        matchedRepos: plan.matchedRepos,
        mentionedTags: plan.mentionedTags,
        body: plan.body,
        prompt: input.prompt,
        userBubblePrompt: input.userBubblePrompt,
        defaultInstructionApplied: input.defaultInstructionApplied,
        createSession,
        executeSession: (sessionId, prompt, opts) => executeSession(sessionId, prompt, opts),
        closeSession,
      })
        .then((results) => {
          const succeeded = results.filter((item) => item.status === "succeeded").length;
          const failed = results.length - succeeded;
          if (succeeded === 0 && results.length > 0) {
            message.warning("在目标仓库新建会话未启动：可能已达并发上限，请稍后重试。");
            return;
          }
          if (failed > 0) {
            message.warning(`已在 ${succeeded} 个仓库新建会话，${failed} 个仓库未能启动。`);
          }
        })
        .catch((err) => {
          const text = err instanceof Error ? err.message : String(err);
          message.error(`@仓库 派发失败: ${text}`);
        });
      return true;
    },
    [
      activeProjectId,
      closeSession,
      createSession,
      executeSession,
      projects,
    ],
  );

  const handleComposerExecuteWithRepositoryMention = useCallback(
    async (
      sessionId: string,
      prompt: string,
      dispatchTarget?: Parameters<typeof handleComposerExecute>[2],
      executeOptions?: Parameters<typeof handleComposerExecute>[3],
    ) => {
      if (parseExecutionEnvironmentDispatch(prompt)) {
        await handleDispatchExecutionEnvironment({
          prompt,
          userBubblePrompt: executeOptions?.userBubblePrompt,
          defaultInstructionApplied: executeOptions?.defaultInstructionApplied,
        });
        return true;
      }
      if (
        handleDispatchRepositoryMention({
          prompt,
          userBubblePrompt: executeOptions?.userBubblePrompt,
          defaultInstructionApplied: executeOptions?.defaultInstructionApplied,
        })
      ) {
        return true;
      }
      return handleComposerExecute(sessionId, prompt, dispatchTarget, executeOptions);
    },
    [handleComposerExecute, handleDispatchExecutionEnvironment, handleDispatchRepositoryMention],
  );
  handleComposerExecuteRef.current = handleComposerExecuteWithRepositoryMention;

  /** @-mention 仓库派发：命中工作区成员或已接入仓库时，在对应仓库下新建会话执行。 */
  const handleSendMessageWithAtMention = useCallback(
    (prompt: string) => {
      if (handleDispatchRepositoryMention({ prompt })) {
        return;
      }
      handleSendMessageWithTask(prompt);
    },
    [handleDispatchRepositoryMention, handleSendMessageWithTask],
  );

  const { omcInstalled } = useOmcPluginInstalled(true);
  const {
    employeeMonitorItems,
    repositoryMemberMonitorItems,
    teamMonitorItems,
  } = useMonitorOverview({
    employees,
    repositories,
    projects,
    workflowTemplates,
    workflowTasks,
    workflowTaskEventsByTaskId,
    workflowRuntimeSnapshotsByTaskId,
    taskPendingEmployeesByTaskId,
    sessions: sessionsSyncedForMonitorUi,
    workflowGraphsByWorkflowId,
    omcBatchRuntime,
    omcInstalled: omcInstalled === true,
    monitorDrawerOpen: monitorDrawerTarget != null,
    monitorOverviewActive,
  });
  const scopedRepositoryMemberMonitorItems = useMemo(
    () =>
      filterRepositoryMemberMonitorItemsBySelection(repositoryMemberMonitorItems, {
        activeProjectId,
        activeRepositoryId,
        projects,
      }),
    [activeProjectId, activeRepositoryId, projects, repositoryMemberMonitorItems],
  );
  const executionEnvironmentDispatchHistory = useExecutionEnvironmentDispatchHistoryDays();
  const sessionConversationTaskItems = useSessionConversationTasks(activeSessionId, sessions, {
    repositoryMainSessionBindings,
    repositories,
  });
  const dispatchAnchorSessionId = useMemo(
    () =>
      resolveExecutionEnvironmentDispatchAnchorSessionId({
        activeSessionId,
        sessions: sessionsLatestRef.current,
        repositoryMainSessionBindings,
        repositories,
      }),
    [activeSessionId, repositoryMainSessionBindings, repositories, sessionsStructureKey],
  );
  useExecutionEnvironmentDispatchWorkerTranscriptPreload(
    dispatchAnchorSessionId,
    sessions,
    reloadFullDiskTranscript,
  );
  const activeProject = useMemo(
    () => (activeProjectId ? projects.find((p) => p.id === activeProjectId) ?? null : null),
    [activeProjectId, projects],
  );
  const mentionEmployees = useMemo(() => {
    const trellisScoped = shouldHideEmployeeUi(activeProject) && activeProject != null;
    return employees.filter((item) => {
      if (!item.enabled || !item.name.trim() || isOmcMonitorEmployeeRecord(item)) {
        return false;
      }
      if (trellisScoped) {
        return employeeInProjectScope(item, activeProject);
      }
      const monitoredEmployeeIds = new Set(employeeMonitorItems.map((entry) => entry.employeeId));
      return monitoredEmployeeIds.has(item.id);
    });
  }, [activeProject, employeeMonitorItems, employees]);
  const teamPanelEmployeeMonitorItems = useMemo(
    () =>
      resolveTeamPanelEmployeeMonitorItems(employeeMonitorItems, employees, {
        activeProjectId,
        projects,
        restrictToProjectScope: shouldHideEmployeeUi(activeProject),
        omcInstalled: omcInstalled === true,
      }),
    [activeProject, activeProjectId, employeeMonitorItems, employees, omcInstalled, projects],
  );
  const [repositoryFileOpenRequest, setRepositoryFileOpenRequest] = useState<OpenRepositoryFileDetail | null>(null);
  const openRepositoryFileByEvent = useCallback((detail: OpenRepositoryFileDetail) => {
    const relativePath = detail.relativePath.trim();
    if (!relativePath) return;
    const repoPath = detail.repositoryPath?.trim() ?? "";
    if (detail.externalReadOnly && repoPath) {
      setRepositoryFileOpenRequest({
        repositoryId: null,
        repositoryPath: repoPath,
        relativePath,
        line: detail.line ?? null,
        endLine: detail.endLine ?? null,
        focusNonce: detail.focusNonce,
        externalReadOnly: true,
        isDirectory: false,
      });
      viewMode.enter({ kind: "chat" });
      return;
    }
    const repo = detail.repositoryId != null
      ? repositories.find((item) => item.id === detail.repositoryId) ?? null
      : repoPath
        ? repositories.find((item) => item.path === repoPath) ?? null
        : null;
    if (!repo) {
      message.warning("未找到代码锚点对应的仓库");
      return;
    }
    // 多屏下不切全局 active：各 pane 自管仓库，避免第二屏打开文件污染 primary pane / 左栏 / 文件树。
    // 单屏仍保留"打开文件时切到该仓库"语义。文件路由由 repositoryFileOpenRequest + fileRootPath 处理。
    if (paneCountRef.current === 1) {
      setActiveRepositoryWithOwner(repo.id);
    }
    setRepositoryFileOpenRequest({
      repositoryId: repo.id,
      repositoryPath: repo.path,
      relativePath,
      line: detail.line ?? null,
      endLine: detail.endLine ?? null,
      focusNonce: detail.focusNonce,
      fromGitChanges: detail.fromGitChanges,
      isDirectory: detail.isDirectory,
    });
    // 打开文件 → 进入 chat 子模式（文件编辑器在 chat 主区下方）
    viewMode.enter({ kind: "chat" });
  }, [repositories, setActiveRepositoryWithOwner, viewMode]);
  const workspaceMode = useWorkspaceMode({ activeProjectId, projects });
  const enterCockpit = useCallback((view = cockpitView()) => {
    viewMode.enter(view);
  }, [viewMode]);
  /** 侧栏点「工作区/仓库需求」后短暂屏蔽「选工作区 → 回聊天」，避免菜单点击落到行上把 Cockpit 顶掉。 */
  const suppressProjectSelectToChatRef = useRef(false);
  const openRequirementAssistant = useCallback((detail: OpenAssistantDetail) => {
    suppressProjectSelectToChatRef.current = true;
    flushSync(() => {
      setSearchOpen(false);
      setAssistantInitialTarget(detail);
      const assistantId = typeof detail.assistantId === "string" ? detail.assistantId.trim() : "";
      setCockpitSurfaceInitialAssistantId(assistantId || null);
      if (assistantId) setCockpitResumeAssistantId(assistantId);
      setAssistantOpenRequestKey((value) => value + 1);
    });
    viewMode.enter(cockpitView());
    requestAnimationFrame(() => {
      suppressProjectSelectToChatRef.current = false;
    });
  }, [viewMode]);
  const openMcpHubFromSidebar = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(inspectView(mcpHubInspectTool()));
  }, [viewMode]);
  const openSkillsHubFromSidebar = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(inspectView(skillsHubInspectTool()));
  }, [viewMode]);
  const openAutomationHubFromSidebar = useCallback(() => {
    setSearchOpen(false);
    enterCockpit(cockpitView("automation"));
  }, [enterCockpit]);
  const openAssistantsFromSidebar = useCallback(() => {
    enterAuthorPane("agents-explorer");
  }, [enterAuthorPane]);
  const openAssistantTemplates = useCallback(() => {
    enterAuthorPane("assistants");
  }, [enterAuthorPane]);
  const openClaudePluginsFromSidebar = useCallback(() => {
    enterAuthorPane("claude-plugins");
  }, [enterAuthorPane]);
  const leftSidebarHubQuickEntries = useLeftSidebarHubQuickEntries();
  const showLeftSidebarWorkspaceList = useLeftSidebarWorkspaceListDefault();
  const showLeftSidebarRequirementsPanel = useLeftSidebarRequirementsPanelDefault();
  const workspaceListPlacement = useWorkspaceListPlacementDefault();
  const leftSidebarSectionOrder = useLeftSidebarSectionOrder();
  const showRepositoryIconBadgesInWorkspaceList = useLeftSidebarRepositoryIconBadgesDefault();
  // 左栏独立运行面板：显示开关打开且栏位=左时展示。
  const showLeftSidebarMonitorPanelMerged =
    monitorPanelDefault.visible && monitorPanelDefault.placement === "left";
  const openBuiltinAssistant = useCallback((assistantId: string) => {
    const trimmed = assistantId.trim();
    if (!trimmed) return;
    setSearchOpen(false);
    setAssistantInitialTarget(null);
    setCockpitSurfaceInitialAssistantId(trimmed);
    setCockpitResumeAssistantId(trimmed);
    setAssistantOpenRequestKey((value) => value + 1);
    enterCockpit();
  }, [enterCockpit]);
  const activateAssistant = useCallback(
    async (assistant: AssistantEntry) => {
      const repositoryPath =
        activeRepositoryId != null
          ? repositories.find((item) => item.id === activeRepositoryId)?.path ?? null
          : null;
      await activateAssistantTemplate({
        assistant,
        repositoryPath,
        preferredSessionId: activeSessionId ?? undefined,
        workflowTemplates,
        repositories,
        sessions,
        repositoryMainBindings: repositoryMainSessionBindings,
        executeSession: handleComposerExecute,
        directExecuteSession: (sessionId, prompt) => executeSession(sessionId, prompt),
        createSession,
        message,
        modal: appModal,
        notification,
      });
    },
    [
      activeRepositoryId,
      activeSessionId,
      appModal,
      executeSession,
      handleComposerExecute,
      message,
      repositories,
      repositoryMainSessionBindings,
      sessions,
      workflowTemplates,
    ],
  );
  const exitCockpit = useCallback(() => {
    flushSync(() => {
      setCockpitActiveAssistantId(null);
      viewMode.enter({ kind: "chat" });
    });
  }, [viewMode]);

  const openScheduledTasksForRepository = useCallback((repository: Repository) => {
    const path = repository.path?.trim();
    if (!path) return;
    setScheduledTasksOverlay({
      path,
      name: repository.name?.trim() || repositoryFolderBasename(repository),
    });
  }, []);

  const closeScheduledTasksOverlay = useCallback(() => {
    setScheduledTasksOverlay(null);
  }, []);

  const composerProjectRoleTagOptions = useMemo(() => {
    if (!shouldHideEmployeeUi(activeProject)) {
      return [];
    }
    return buildProjectRoleTagOptions(activeProject, repositories);
  }, [activeProject, repositories]);
  const composerProjectRepositoryMentionOptions = useMemo(() => {
    return buildRepositoryMentionOptions(repositories);
  }, [repositories]);
  const composerHideEmployeesInAtMode = false;
  const selectableWorkflowEmployeeIds = useMemo(
    () => employeeMonitorItems.map((item) => item.employeeId),
    [employeeMonitorItems],
  );
  useEffect(() => {
    const workflowIds = workflowTemplates.map((item) => item.id);
    const missingIds = workflowIds.filter((workflowId) => !workflowGraphsByWorkflowId[workflowId]);
    if (missingIds.length === 0) {
      return;
    }
    let cancelled = false;
    const cancelIdle = runWhenIdle(
      () => {
        void (async () => {
          const entries = await Promise.all(
            missingIds.map(async (workflowId) => {
              try {
                const item = await getWorkflowGraph({ workflowId });
                return [workflowId, item] as const;
              } catch {
                return [workflowId, null] as const;
              }
            }),
          );
          if (cancelled) return;
          setWorkflowGraphsByWorkflowId((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [workflowId, graphItem] of entries) {
              if (graphItem?.graph && next[workflowId] !== graphItem.graph) {
                next[workflowId] = graphItem.graph;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setWorkflowGraphStatusByWorkflowId((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [workflowId, graphItem] of entries) {
              if (typeof graphItem?.status === "string" && next[workflowId] !== graphItem.status) {
                next[workflowId] = graphItem.status;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        })();
      },
      { timeoutMs: 2500 },
    );
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [workflowTemplates, workflowGraphsByWorkflowId]);

  const openSessionRepositoryPathsKey = useMemo(() => {
    const paths = new Set<string>();
    for (const session of sessionsLatestRef.current) {
      const path = session.repositoryPath?.trim();
      if (path) paths.add(path);
    }
    return [...paths].sort().join("|");
  }, [sessionsStructureKey]);

  useEffect(() => {
    if (!tabsHydrated || !openSessionRepositoryPathsKey) return;
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    const paths = openSessionRepositoryPathsKey.split("|").filter(Boolean);
    const repoByPathKey = new Map<string, Repository>();
    let activePath = "";
    for (const item of repositories) {
      const key = normalizeRepositoryPathKey(item.path);
      if (key && !repoByPathKey.has(key)) repoByPathKey.set(key, item);
      if (activeRepositoryId != null && item.id === activeRepositoryId) {
        activePath = item.path?.trim() ?? "";
      }
    }
    const activePathKey = activePath ? normalizeRepositoryPathKey(activePath) : "";
    const projectRootPathKeys = new Set<string>();
    for (const session of sessionsLatestRef.current) {
      if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) {
        const key = normalizeRepositoryPathKey(session.repositoryPath);
        if (key) projectRootPathKeys.add(key);
      }
    }
    for (let index = 0; index < paths.length; index += 1) {
      const path = paths[index]!;
      const pathKey = normalizeRepositoryPathKey(path);
      // 当前仓由下面的切仓延迟 effect 负责，避免 idle 时立刻扫盘堵住首屏 IPC。
      if (activePathKey && pathKey === activePathKey) continue;
      const repo = pathKey ? repoByPathKey.get(pathKey) : undefined;
      const keepPath = Boolean(repo) || (Boolean(pathKey) && projectRootPathKeys.has(pathKey));
      if (!keepPath) continue;
      const name = repo?.name?.trim() || repositoryFolderBasename(path);
      cleanups.push(
        scheduleDeferredTask(() => {
          if (cancelled) return;
          if (wasDiskSessionIndexListedRecently(path)) return;
          void refreshDiskSessionsForRepository(path, name);
        }, DISK_SESSION_INDEX_BACKGROUND_DEFER_MS + index * DISK_SESSION_INDEX_BACKGROUND_STAGGER_MS),
      );
    }
    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    openSessionRepositoryPathsKey,
    repositories,
    refreshDiskSessionsForRepository,
    tabsHydrated,
    activeRepositoryId,
  ]);

  useEffect(() => {
    void (async () => {
      let [repoTpl, projectTpl] = await Promise.all([
        getTaskTemplate("repositorySplit"),
        getTaskTemplate("projectSplit"),
      ]);
      if (!repoTpl) {
        const legacyRepoTpl = (await getAppSetting(LEGACY_APP_SETTING_KEY_REPOSITORY_SPLIT_TEMPLATE))?.trim();
        if (legacyRepoTpl) {
          await setTaskTemplate("repositorySplit", legacyRepoTpl);
          await deleteAppSetting(LEGACY_APP_SETTING_KEY_REPOSITORY_SPLIT_TEMPLATE);
          repoTpl = legacyRepoTpl;
        }
      }
      if (!projectTpl) {
        const legacyProjectTpl = (await getAppSetting(LEGACY_APP_SETTING_KEY_PROJECT_SPLIT_TEMPLATE))?.trim();
        if (legacyProjectTpl) {
          await setTaskTemplate("projectSplit", legacyProjectTpl);
          await deleteAppSetting(LEGACY_APP_SETTING_KEY_PROJECT_SPLIT_TEMPLATE);
          projectTpl = legacyProjectTpl;
        }
      }
      setRepositorySplitTemplate(repoTpl?.trim() || DEFAULT_REPOSITORY_SPLIT_TEMPLATE);
      setProjectSplitTemplate(projectTpl?.trim() || DEFAULT_PROJECT_SPLIT_TEMPLATE);
    })();
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [employeeList, counts, templates] = await Promise.all([
          listEmployees(),
          listEmployeeTaskCounts(),
          listWorkflowTemplates(),
        ]);
        setEmployees(employeeList);
        setEmployeeTaskCounts(counts);
        setWorkflowTemplates(templates);
      } catch (error) {
        console.error("Failed to load employee/workflow data:", error);
      }
    })();
  }, []);

  useEffect(() => {
    if (!activeSessionId) return;
    let cancelled = false;
    const load = async () => {
      try {
        const { tasks, eventEntries, pendingEntries } = await loadSessionWorkflowSnapshot(activeSessionId);
        if (!cancelled) applyWorkflowTasksForSession(activeSessionId, tasks, eventEntries, pendingEntries);
      } catch (error) {
        if (!cancelled) console.error("Failed to load workflow tasks:", error);
      }
    };
    const cancelLoad = runAfterWorkspaceSwitch(() => { void load(); });
    return () => {
      cancelled = true;
      cancelLoad();
    };
  }, [activeSessionId, applyWorkflowTasksForSession]);

  const activeRepository = useMemo(
    () => repositories.find((p) => p.id === activeRepositoryId) ?? null,
    [repositories, activeRepositoryId],
  );

  const hudSelectRepositoryRef = useRef<(repositoryId: number) => void>(() => {});
  const hudCreateNewSessionRef = useRef<(repository: Repository) => void | Promise<void>>(() => {});
  const hudSetEngineRef = useRef<(sessionId: string, engine: SessionExecutionEngine) => void>(() => {});
  const hudSetModelRef = useRef<(sessionId: string, model: string) => void>(() => {});
  const hudSelectSessionRef = useRef<(sessionId: string) => void>(() => {});

  useWiseHudBridge({
    sessions,
    activeSessionId,
    repositories,
    employees,
    activeRepository,
    executeSession: handleComposerExecuteWithRepositoryMention,
    cancelSession,
    selectRepository: (repositoryId) => {
      hudSelectRepositoryRef.current(repositoryId);
    },
    selectSession: (sessionId) => {
      hudSelectSessionRef.current(sessionId);
    },
    createNewSession: (repository) => {
      void hudCreateNewSessionRef.current(repository);
    },
    setExecutionEngine: (sessionId, engine) => {
      hudSetEngineRef.current(sessionId, engine);
    },
    setModel: (sessionId, model) => {
      hudSetModelRef.current(sessionId, model);
    },
    activateAssistant,
    openBuiltinAssistant,
    addFloatingRepositoryFromPath: async (folderPath) => {
      await handleAddFloatingRepository("frontend", undefined, undefined, folderPath);
    },
  });

  useWiseMascotBridge({
    sessions,
    activeSessionId,
    activeRepository,
    selectSession: (sessionId) => {
      hudSelectSessionRef.current(sessionId);
    },
    cancelSession,
    executeSession: handleComposerExecuteWithRepositoryMention,
    createNewSession: (repository) => {
      void hudCreateNewSessionRef.current(repository);
    },
    respondToPermission,
    respondToQuestion,
  });

  const fileEditorRootPath = useMemo(() => {
    const path = resolveChatTopbarContext({
      activeRepository,
      activeProject,
      activeWorkspaceFocus,
      repositories,
    }).openPath.trim();
    return path || activeRepository?.path?.trim() || null;
  }, [activeRepository, activeProject, activeWorkspaceFocus, repositories]);

  const authorPanelRepositoryPath = useMemo(() => {
    if (activeWorkspaceFocus === "project" && activeProject) {
      const projectPath = resolveProjectExplorerOpenPath(activeProject, repositories);
      if (projectPath) return projectPath;
    }
    return activeRepository?.path ?? null;
  }, [activeRepository, activeProject, activeWorkspaceFocus, repositories]);

  const scheduledTasksRepository = useMemo(
    () =>
      resolveScheduledTasksRepository({
        activeRepository,
        activeProject,
        activeWorkspaceFocus,
        repositories,
      }),
    [activeRepository, activeProject, activeWorkspaceFocus, repositories],
  );

  const openActiveScheduledTasksOverlay = useCallback(() => {
    if (!scheduledTasksRepository) return;
    openScheduledTasksForRepository(scheduledTasksRepository);
  }, [openScheduledTasksForRepository, scheduledTasksRepository]);

  // 仅依赖路径/名称字符串：避免 repositories 列表内任一字段（比如 metadata 流式更新）
  // 触发 activeRepository 引用变化，从而无谓重启磁盘会话刷新。
  const activeRepoPathForDiskRefresh = activeRepository?.path?.trim() ?? "";
  const activeRepoNameForDiskRefresh =
    activeRepository?.name?.trim() || (activeRepository ? repositoryFolderBasename(activeRepository) : "");
  useEffect(() => {
    if (!tabsHydrated || !activeRepoPathForDiskRefresh) return;
    const repoPath = activeRepoPathForDiskRefresh;
    const repoName = activeRepoNameForDiskRefresh || repoPath;
    // 必须用真实延迟：requestIdleCallback 在空闲时会立刻执行，同步扫 jsonl 会堵住 git_status。
    return scheduleDeferredTask(() => {
      if (wasDiskSessionIndexListedRecently(repoPath)) return;
      void refreshDiskSessionsForRepository(repoPath, repoName);
    }, DISK_SESSION_INDEX_SWITCH_DEFER_MS);
  }, [activeRepoPathForDiskRefresh, activeRepoNameForDiskRefresh, refreshDiskSessionsForRepository, tabsHydrated]);

  const workflowModalRepositoryPath = useMemo(() => {
    const fromProject = workflowConfigPrdProjectId?.trim();
    if (fromProject) {
      const proj = projects.find((p) => p.id === fromProject);
      const rid = proj?.repositoryIds?.[0];
      if (rid != null) {
        return repositories.find((r) => r.id === rid)?.path ?? null;
      }
      return null;
    }
    return activeRepository?.path ?? null;
  }, [workflowConfigPrdProjectId, projects, repositories, activeRepository?.path]);

  const enterAuthorAgents = useCallback(() => {
    enterAuthorPane("agents");
  }, [enterAuthorPane]);

  const enterAuthorWorkflows = useCallback(() => {
    enterAuthorPane("workflows");
  }, [enterAuthorPane]);

  const loadEmployeeAgentTypeOptionsFromRepositoryPath = useCallback(async (repositoryPath: string | null) => {
    try {
      const subagents = await listClaudeSubagents(repositoryPath);
      const sorted = [...subagents].sort((a, b) => {
        if (a.isCollaborationMode !== b.isCollaborationMode) {
          return a.isCollaborationMode ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
      const merged = Array.from(new Set(["executor", ...sorted.map((item) => item.name)]));
      setEmployeeAgentTypeOptions(merged);
    } catch (error) {
      console.error("Failed to load claude subagents:", error);
      setEmployeeAgentTypeOptions(["executor"]);
    }
  }, []);

  const openEmployeeConfigWithContext = useCallback(async () => {
    setEmployeeConfigPrdProjectId(null);
    setEmployeeConfigPrdVisibleEmployeeIds([]);
    setEmployeeConfigRepositoryOwnerScopeOnly(false);
    setEmployeeConfigInitialCreateEmployeeName(null);
    setEmployeeConfigDefaultRepositoryIds(activeRepositoryId ? [activeRepositoryId] : []);
    await loadEmployeeAgentTypeOptionsFromRepositoryPath(activeRepository?.path ?? null);
    enterAuthorAgents();
  }, [activeRepositoryId, activeRepository?.path, enterAuthorAgents, loadEmployeeAgentTypeOptionsFromRepositoryPath]);

  /** Author / Workflows 打开且 templates 就绪时，加载所有 workflow -> projectIds 映射 */
  useEffect(() => {
    if (!authorWorkflowPaneActive || workflowTemplates.length === 0) {
      setWorkflowProjectIdsMap({});
      return;
    }
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        workflowTemplates.map(async (tpl) => {
          try {
            const ids = await listWorkflowProjectIds(tpl.id);
            return [tpl.id, ids] as const;
          } catch {
            return [tpl.id, []] as const;
          }
        }),
      );
      if (!cancelled) {
        setWorkflowProjectIdsMap(Object.fromEntries(entries));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authorWorkflowPaneActive, workflowTemplates]);

  const openEmployeeConfigForRepositoryOwner = useCallback(
    async (repository: Repository) => {
      setEmployeeConfigRepositoryOwnerScopeOnly(true);
      setEmployeeConfigInitialCreateEmployeeName(repositoryFolderBasename(repository));
      setEmployeeConfigPrdProjectId(null);
      setEmployeeConfigPrdVisibleEmployeeIds([]);
      setEmployeeConfigDefaultRepositoryIds([repository.id]);
      await loadEmployeeAgentTypeOptionsFromRepositoryPath(repository.path);
      enterAuthorAgents();
    },
    [enterAuthorAgents, loadEmployeeAgentTypeOptionsFromRepositoryPath],
  );

  const openWorkflowConfigFromSidebar = useCallback(() => {
    setWorkflowConfigPrdProjectId(null);
    setWorkflowConfigInitialWorkflowId(null);
    enterAuthorWorkflows();
  }, [enterAuthorWorkflows]);

  const {
    effectiveRightCollapsed,
    handlePaneRepositorySelect,
    handlePaneSessionSelect,
    handlePaneProjectNewSession,
    handleNewPaneSession,
    handleNewPaneSessionInNextSlot,
    handleNewPaneProjectSessionInNextSlot,
    handleChangePaneCount,
    handleClosePaneSlot,
    mainLayoutContentRef,
    mainLayoutLeftWidthPx,
    mainLayoutRightWidthPx,
    setMainLayoutLeftWidthPx,
    setMainLayoutRightWidthPx,
    paneChangeInFlight,
    markSessionTabMigrated,
  } = useMainLayoutModes({
    activeRepository: activeRepository ?? undefined,
    activeProject,
    activeWorkspaceFocus,
    activeSessionId,
    activeSessionRepositoryPath:
      sessions.find((item) => item.id === activeSessionId)?.repositoryPath ?? null,
    collapsed,
    createSession,
    paneCount,
    extraPanes,
    projects,
    repositories,
    repositoryMainSessionBindings,
    sessions,
    setActiveRepositoryId,
    setPaneCount,
    setExtraPanes,
    paneLayoutHydrated,
    tabsHydrated,
    primaryPaneRuntimeOverride,
    setPrimaryPaneRuntimeOverride,
    updateSessionModel,
  });

  useEffect(() => {
    const openSelection = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; text: string }>).detail;
      const source = sessions.find((item) => item.id === detail?.sessionId);
      const repository = repositories.find((item) => item.path === source?.repositoryPath);
      if (!source || !repository || !detail.text) {
        message.warning("无法为当前会话创建分屏，请先选择仓库");
        return;
      }
      void handleNewPaneSessionInNextSlot(repository, source.repositoryPath, detail.text);
    };
    window.addEventListener(OPEN_SELECTION_IN_SPLIT, openSelection);
    return () => window.removeEventListener(OPEN_SELECTION_IN_SPLIT, openSelection);
  }, [sessions, repositories, handleNewPaneSessionInNextSlot]);

  // 桥接 handleSessionTabIdMigrated（定义在上方）到 useMainLayoutModes 的 markSessionTabMigrated。
  markSessionTabMigratedRef.current = markSessionTabMigrated;

  // 恢复：清除多屏槽位指向已不存在会话的 orphaned sessionId
  const paneSessionRecoveryDoneRef = useRef(false);
  useEffect(() => {
    if (!paneLayoutHydrated || !tabsHydrated) return;
    if (paneSessionRecoveryDoneRef.current) return;
    paneSessionRecoveryDoneRef.current = true;
    const sessionIds = new Set(sessions.map((s) => s.id));
    let changed = false;
    const updated = extraPanes.map((slot) => {
      if (slot.sessionId && !sessionIds.has(slot.sessionId)) {
        // 伴生会话可能已在 live store、尚未并入 React sessions：保留槽位，避免第二屏被清空。
        if (getClaudeSessionSnapshot(slot.sessionId)) {
          return slot;
        }
        changed = true;
        return { ...slot, sessionId: null };
      }
      return slot;
    });
    if (changed) {
      setExtraPanes(updated);
    }
  }, [paneLayoutHydrated, tabsHydrated, sessions, extraPanes, setExtraPanes]);

  const repoPanelPlacementDefault = useRepoPanelPlacementDefault();

  const handleOpenHistorySessionInInspector = useCallback(
    (sessionId: string) => {
      const sid = sessionId.trim();
      if (!sid) return;
      setInspectorHistorySessionId(sid);
    },
    [],
  );

  const handleCreateTerminalEmployeeSession = useCallback(
    async (employeeId: string): Promise<string | null> => {
      const employee = employeesLatestRef.current.find((item) => item.id === employeeId);
      if (!employee || isOmcMonitorEmployeeRecord(employee)) {
        return null;
      }

      const monitorItem = employeeMonitorItems.find((item) => item.employeeId === employeeId);
      let repoPath = monitorItem?.repositoryPath?.trim();
      let repoName = monitorItem?.repositoryName?.trim();

      if (!repoPath) {
        const activeId = activeSessionIdLatestRef.current?.trim() ?? "";
        const activeSession = sessionsLatestRef.current.find((item) => item.id === activeId);
        if (activeSession && !isTerminalWorkerWiseTab(activeSession)) {
          repoPath = activeSession.repositoryPath;
          repoName = activeSession.repositoryName;
        }
      }
      if (!repoPath) {
        const repo = repositoriesLatestRef.current.find((item) => item.id === activeRepositoryId);
        if (repo) {
          repoPath = repo.path;
          repoName = repositorySessionTabDisplayName(repo);
        }
      }
      if (!repoPath?.trim()) {
        message.warning("请先选择仓库或打开主会话后再新建终端会话");
        return null;
      }

      try {
        const { workerTabId } = await createFreshTerminalWorkerTab(
          {
            getSessions: () => sessionsLatestRef.current,
            createSession,
            closeWorkerTab: closeSession,
          },
          repoPath,
          repoName ?? repoPath,
          employee,
        );
        message.success("新建会话成功");
        return workerTabId;
      } catch (err) {
        message.error(err instanceof Error ? err.message : "新建终端会话失败");
        return null;
      }
    },
    [activeRepositoryId, createSession, closeSession, employeeMonitorItems],
  );

  const resolveTaskListOmcInvokeConcurrency = useCallback(
    (sess: ClaudeSession) =>
      resolveClaudeConcurrencyInvokeContext({
        session: sess,
        projects,
        repositories,
        limitsMap: claudeConcurrencyLimitsMap,
        preferredProjectId: activeProjectId,
      }),
    [projects, repositories, claudeConcurrencyLimitsMap, activeProjectId],
  );

  const handleRefreshHistorySessions = useCallback(
    (scope: { repositoryPath: string; repositoryName: string }) => {
      const path = scope.repositoryPath.trim();
      if (!path) {
        return Promise.resolve();
      }
      const name = scope.repositoryName.trim() || activeRepository?.name || path;
      return refreshDiskSessionsForRepository(path, name);
    },
    [activeRepository?.name, refreshDiskSessionsForRepository],
  );

  const {
    ensureRepositoryMainSession,
    ensureProjectMainSession,
    openRepositoryMainSession,
    openProjectMainSession,
    handleManualNewRepositorySession,
    handleManualNewProjectSession,
    handleSidebarRepositorySelectLeavingMcpHub,
    handleProjectSelectLeavingMcpHub,
    handlePickedActiveRepositoryForCurrentPane,
    jumpToSessionLeavingMcpHub,
    canRestoreHistorySessionForDrawer,
    handleRestoreHistorySessionAsMain,
  } = useAppSidebarSelection({
    repositories,
    projects,
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    repositoryListLoading,
    tabsHydrated,
    sessionsStructureKey,
    repositoryMainSessionBindings,
    sessionsLatestRef,
    repositoryMainBindingsLatestRef,
    repositoriesLatestRef,
    activeSessionIdLatestRef,
    releaseSessionHostProcessRef,
    bindRepositoryMainSession,
    bindRepositoryMainSessionRef,
    jumpToSessionWithRepository,
    jumpToSessionWithRepositoryRef,
    createSession,
    switchSession,
    cancelSession,
    reloadFullDiskTranscript,
    setActiveRepositoryId,
    setActiveProjectId,
    setActiveRepositoryWithOwner,
    viewMode,
    paneCountRef,
    extraPanes,
    handlePaneRepositorySelect,
    suppressProjectSelectToChatRef,
    onRestoreHistorySessionAsMainComplete: () => setInspectorHistorySessionId(null),
  });
  const handleProjectSelectAndSyncWorkspace = useCallback((projectId: string) => {
    handleProjectSelectLeavingMcpHub(projectId);
    scheduleWorkspaceSync(projects.find((project) => project.id === projectId && project.rootPath?.trim())?.id);
  }, [handleProjectSelectLeavingMcpHub, projects, scheduleWorkspaceSync]);

  const handleRepositorySelectAndSyncWorkspace = useCallback((repositoryId: number | null) => {
    const repository = repositoryId == null
      ? null
      : repositories.find((item) => item.id === repositoryId) ?? null;
    handleSidebarRepositorySelectLeavingMcpHub(repositoryId);
    if (!repository) {
      scheduleWorkspaceSync();
      return;
    }
    const repositoryPath = normalizeSessionRepositoryPath(repository.path);
    const project = projects.find((item) => item.rootPath?.trim() && (
      item.repositoryIds.includes(repository.id) ||
      normalizeSessionRepositoryPath(item.rootPath) === repositoryPath
    ));
    scheduleWorkspaceSync(project?.id);
  }, [handleSidebarRepositorySelectLeavingMcpHub, projects, repositories, scheduleWorkspaceSync]);
  ensureRepositoryMainSessionRef.current = ensureRepositoryMainSession;
  hudSelectRepositoryRef.current = handleSidebarRepositorySelectLeavingMcpHub;
  hudCreateNewSessionRef.current = handleManualNewRepositorySession;
  hudSetEngineRef.current = (sessionId, engine) => {
    void updateSessionExecutionEngine(sessionId, engine);
    void saveDefaultExecutionEngineToStore(engine).catch(() => undefined);
    const repo = activeRepository;
    if (repo) {
      void handleUpdateRepositoryExecutionEngine(repo.id, engine);
    }
  };
  hudSetModelRef.current = (sessionId, model) => {
    updateSessionModel(sessionId, model);
  };
  hudSelectSessionRef.current = jumpToSessionLeavingMcpHub;

  // 需求详情中的「打开关联会话」统一由根路由处理，确保无论当前在哪个 Hub 都切回对应仓库的会话窗。
  useEffect(() => {
    const openRequirementSession = (event: Event) => {
      const sessionId = (
        event as CustomEvent<{ sessionId?: string }>
      ).detail?.sessionId?.trim();
      if (!sessionId) return;
      const exists = sessionsLatestRef.current.some(
        (session) => session.id === sessionId || session.claudeSessionId === sessionId,
      );
      if (!exists) {
        message.warning("关联的执行会话已不存在");
        return;
      }
      jumpToSessionLeavingMcpHub(sessionId);
    };
    window.addEventListener(WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION, openRequirementSession);
    return () =>
      window.removeEventListener(
        WISE_UI_EVENT_OPEN_WORKSPACE_REQUIREMENT_SESSION,
        openRequirementSession,
      );
  }, [jumpToSessionLeavingMcpHub, sessionsLatestRef]);

  // 需求验收失败需要续接“执行标签”本身。通过统一 resume 入口解析 tab id / Claude id，
  // 不能直接调用 streaming stdin（关联记录保存的是 worker tab id）。
  useEffect(() => {
    const resumeRequirementSession = (event: Event) => {
      const detail = (event as CustomEvent<ResumeWorkspaceRequirementSessionDetail>).detail;
      if (!detail?.sessionId || !detail.prompt) return;
      void resumeSessionFromMonitorDrawer({
        sessionId: detail.sessionId,
        prompt: detail.prompt,
      })
        .then((accepted) => detail.resolve(accepted))
        .catch((error) => {
          console.error("[WorkspaceRequirements] resume linked session failed", error);
          detail.resolve(false);
        });
    };
    window.addEventListener(WISE_UI_EVENT_RESUME_WORKSPACE_REQUIREMENT_SESSION, resumeRequirementSession);
    return () =>
      window.removeEventListener(
        WISE_UI_EVENT_RESUME_WORKSPACE_REQUIREMENT_SESSION,
        resumeRequirementSession,
      );
  }, [resumeSessionFromMonitorDrawer]);

  async function handleCreateRepositoryTask(repository: Repository, mode: TaskMode) {
    if (mode === "chat") {
      const ownerProject = findOwnerProjectForRepositoryId(repository.id, projects);
      if (isMultiRepoProject(ownerProject, projects) && ownerProject) {
        await openProjectMainSession(ownerProject);
        setActiveRepositoryWithOwner(repository.id);
        return;
      }
      await openRepositoryMainSession(repository, { enterChat: true });
      return;
    }
    if (mode === "split") {
      openRepositoryRequirements(repository);
      return;
    }
    setActiveRepositoryWithOwner(repository.id);
    // 默认模式（split prompt 执行）保持 per-repo 语义：repo 维度的任务拆分依赖 repo.path 上下文
    const sessionId = await createSession(repository.path, repositorySessionTabDisplayName(repository));
    executeSession(
      sessionId,
      applyTemplate(repositorySplitTemplate || DEFAULT_REPOSITORY_SPLIT_TEMPLATE, {
        repoName: repositoryFolderBasename(repository),
        repoType: repositoryTypeChineseLabel(repository.repositoryType),
        repoPath: repository.path,
      }),
    );
  }

  const openWorkspaceRequirements = useCallback(
    (project: ProjectItem) => {
      setActiveProjectId(project.id);
      openRequirementAssistant({
        projectId: project.id,
        requirementScope: "workspace",
      });
    },
    [openRequirementAssistant, setActiveProjectId],
  );

  const openRepositoryRequirements = useCallback(
    (repository: Repository) => {
      setActiveRepositoryWithOwner(repository.id);
      openRequirementAssistant({
        repositoryId: repository.id,
        requirementScope: "repository",
      });
    },
    [openRequirementAssistant, setActiveRepositoryWithOwner],
  );

  async function handleCreateProjectTask(project: ProjectItem, mode: TaskMode) {
    if (mode === "split") {
      openWorkspaceRequirements(project);
      return;
    }

    const byId = new Map(repositories.map((repo) => [repo.id, repo]));
    const repos = project.repositoryIds
      .map((id) => byId.get(id))
      .filter((repo): repo is Repository => Boolean(repo));
    if (repos.length === 0) {
      message.warning("该 Workspace 下暂无仓库，请先关联仓库");
      return;
    }
    const anchor = resolveProjectMainSessionAnchor(project, repositories);
    if (!anchor.path) {
      message.warning("该 Workspace 缺少根目录，请先在 Author / Workspaces 中配置 rootPath");
      return;
    }
    const primaryRepo = repos[0];
    setActiveProjectId(project.id);
    setActiveRepositoryId(primaryRepo.id);
    if (mode === "chat") {
      await openProjectMainSession(project);
      return;
    }
    const sessionId = await createSession(anchor.path, anchor.displayName);
    const repoPaths = repos.map((repo) => `- ${repo.path}`).join("\n");
    executeSession(
      sessionId,
      applyTemplate(projectSplitTemplate || DEFAULT_PROJECT_SPLIT_TEMPLATE, {
        projectName: project.name,
        repoName: repositoryFolderBasename(primaryRepo),
        repoPath: anchor.isProjectRooted ? anchor.path : primaryRepo.path,
        repoList: repoPaths,
      }),
    );
  }

  function handleOpenInFinder(repository: Repository) {
    openInFinder(repository.path).catch((err) => {
      console.error("Failed to open in finder:", err);
    });
  }

  const handleOpenProjectInFinder = useCallback(
    (project: ProjectItem) => {
      const path = resolveWorkspaceRootPath({
        scope: "project",
        project,
        repositories,
        projects,
      });
      if (!path) {
        message.warning("无法解析工作区目录，请先配置工作区根目录或关联仓库");
        return;
      }
      openInFinder(path).catch((err) => {
        console.error("Failed to open project directory in finder:", err);
        message.error("打开目录失败");
      });
    },
    [message, projects, repositories],
  );

  const openPathInDefaultTerminal = useCallback(
    async (path: string | null | undefined, emptyMessage: string) => {
      const trimmed = path?.trim() ?? "";
      if (!trimmed) {
        message.warning(emptyMessage);
        return;
      }
      const result = await tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(trimmed);
      if (!result.ok) {
        message.warning(result.message);
        return;
      }
    },
    [message],
  );

  const handleOpenInTerminal = useCallback(
    (repository: Repository) => {
      void openPathInDefaultTerminal(repository.path, "仓库路径为空");
    },
    [openPathInDefaultTerminal],
  );

  const handleOpenProjectInTerminal = useCallback(
    (project: ProjectItem) => {
      const path = resolveWorkspaceRootPath({
        scope: "project",
        project,
        repositories,
        projects,
      });
      void openPathInDefaultTerminal(
        path,
        "无法解析工作区目录，请先配置工作区根目录或关联仓库",
      );
    },
    [openPathInDefaultTerminal, projects, repositories],
  );

  function handleOpenRepositoryInBrowser(repository: Repository) {
    void openRepositoryRemoteInBrowser(repository.path)
      .then((result) => {
        if (!result.ok) {
          message.warning(result.message);
        }
      })
      .catch((err) => {
        message.error(err instanceof Error ? err.message : String(err));
      });
  }

  async function refreshWorkflowTemplates() {
    const templates = await listWorkflowTemplates();
    setWorkflowTemplates(templates);
  }

  const openFilenameSearchPalette = useCallback(
    (scopeDir?: string, repositoryPathOverride?: string) => {
      setSearchMode("filename");
      setSearchInitialScopeDir(scopeDir);
      setSearchRepositoryPathOverride(repositoryPathOverride);
      setSearchOpen(true);
    },
    [],
  );
  /** 多屏 per-pane 搜索按钮：作用于指定 pane 仓库（整个仓库，scopeDir=undefined），仓库路径作为 override。 */
  const openFilenameSearchPaletteForRepository = useCallback(
    (repositoryPath: string) => {
      const trimmed = repositoryPath.trim();
      openFilenameSearchPalette(undefined, trimmed || undefined);
    },
    [openFilenameSearchPalette],
  );

  const openContentSearchPalette = useCallback((scopeDir?: string) => {
    setSearchMode("content");
    setSearchInitialScopeDir(scopeDir);
    setSearchOpen(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlistenFilename: (() => void) | undefined;
    let unlistenContent: (() => void) | undefined;
    void listen("global-open-filename-search", (event) => {
      void (async () => {
        // 后端通过 Focused 守卫并定向 emit_to；兜底检查宿主原生窗口焦点，
        // 避免多窗口误触，同时允许焦点在内嵌 web_preview 子 WebView 时也能打开搜索。
        if (!(await isWiseWindowFocusedAsync())) return;
        const scopeDir = (event.payload as { scopeDir?: string } | undefined)?.scopeDir;
        // ⌘J / Ctrl+J 打开 Wise 文件名搜索：
        // ⌘F 留给 Monaco 编辑器自身的内查找；带目录范围（文件树右键"在此搜索"）
        // 则限定搜索范围，否则全局搜索。
        openFilenameSearchPalette(scopeDir);
      })();
    })
      .then((fn) => {
        if (cancelled) void safeUnlisten(fn);
        else unlistenFilename = fn;
      })
      .catch(() => undefined);
    void listen("global-open-content-search", (event) => {
      void (async () => {
        // 同上：多窗口下仅当前聚焦窗口响应内容搜索（与文件搜索对称）。
        if (!(await isWiseWindowFocusedAsync())) return;
        const scopeDir = (event.payload as { scopeDir?: string } | undefined)?.scopeDir;
        openContentSearchPalette(scopeDir);
      })();
    })
      .then((fn) => {
        if (cancelled) void safeUnlisten(fn);
        else unlistenContent = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void safeUnlisten(unlistenFilename);
      void safeUnlisten(unlistenContent);
    };
  }, [openFilenameSearchPalette, openContentSearchPalette]);

  /** ⌘N / Ctrl+N：新建会话 */
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen("global-create-new-session", () => {
      void (async () => {
        // 多窗口下：仅当前聚焦窗口触发新建会话，避免另一窗口被动弹窗/创建。
        if (!(await isWiseWindowFocusedAsync())) return;
        const repoId = activeRepositoryIdLatestRef.current;
        if (repoId == null) {
          message.warning("请先选择一个仓库");
          return;
        }
        const repo = repositoriesLatestRef.current.find((item) => item.id === repoId);
        if (!repo) {
          message.warning("当前仓库不可用");
          return;
        }
        void handleManualNewRepositorySession(repo);
      })();
    })
      .then((fn) => {
        if (cancelled) void safeUnlisten(fn);
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void safeUnlisten(unlisten);
    };
  }, []);

  useEffect(() => {
    initGlobalAtMentionShortcutRouting();
    let cancelled = false;
    void loadAtMentionShortcutByTargetFromStore().then((bindings) => {
      if (!cancelled) void registerAtMentionGlobalShortcuts(bindings).catch(() => {});
    });
    const onAtMentionShortcutsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ atMentionShortcutByTarget: Record<string, string> }>).detail;
      if (!detail?.atMentionShortcutByTarget) return;
      void registerAtMentionGlobalShortcuts(detail.atMentionShortcutByTarget).catch(() => {});
    };
    window.addEventListener(WISE_AT_MENTION_SHORTCUTS_CHANGED, onAtMentionShortcutsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(WISE_AT_MENTION_SHORTCUTS_CHANGED, onAtMentionShortcutsChanged);
    };
  }, []);

  useEffect(() => {
    function handleGlobalKey(e: KeyboardEvent) {
      if (!isWiseAppFocused()) return;
      const mod = e.metaKey || e.ctrlKey;
      // Escape：若有看门狗标记的卡住操作，优先解除 UI 阻塞（遮罩/确认旋钮），再走默认行为。
      if (!mod && !e.shiftKey && !e.altKey && e.key === "Escape") {
        if (getStuckOperationsSnapshot().length > 0) {
          e.preventDefault();
          dismissStuckOperations();
          message.warning("已尝试解除卡住的操作遮罩，可继续使用；后台任务可能仍在执行");
          return;
        }
      }
      // Control+`（物理 Backquote）：切换终端面板；仅用 Ctrl、不含 ⌘，与 macOS Control 一致
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && (e.code === "Backquote" || e.key === "`")) {
        e.preventDefault();
        handleToggleTerminal();
        return;
      }
      // ⌃Tab / ⌃⇧Tab（浏览器内 ⌃Tab 被浏览器占用，另备 ⌥` / ⌥⇧`）：
      // 一键循环切换活动 pane 的顶栏中栏 tab（消息 → 文件 → 需求 → 快捷操作 → 待办 → 终端）。
      if (
        (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Tab") ||
        (e.altKey && !e.metaKey && !e.ctrlKey && e.code === "Backquote")
      ) {
        e.preventDefault();
        cyclePaneCenterView(getActivePaneIndex() ?? 0, e.shiftKey ? -1 : 1);
        return;
      }
      // ⌥B / Alt+B：展开或收起左侧边栏（与顶栏收起/展开侧边栏按钮一致）
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        (e.code === "KeyB" || e.key === "b" || e.key === "B")
      ) {
        e.preventDefault();
        if (!e.repeat) {
          toggleLeftSidebarManually();
        }
        return;
      }
      // ⌥A / Alt+A：一键展开包含正在运行会话的仓库，并收起其他仓库
      if (matchWorkspaceExpandRunningRepositoriesShortcut(e)) {
        if (isKeyShortcutCaptureListening()) return;
        const target = e.target;
        if (target instanceof Element && target.closest(".screenshot-editor")) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          if (collapsedRef.current) {
            autoCollapsedBySmallScreenRef.current = false;
            setCollapsed(false);
          }
          requestWorkspaceExpandRunningRepositories();
        }
        return;
      }
      // ⌥R / Alt+R：打开或关闭需求中栏面板（与侧栏「需求」按钮一致）
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        (e.code === "KeyR" || e.key === "r" || e.key === "R")
      ) {
        e.preventDefault();
        toggleWorkspaceMemoPanel();
        return;
      }
      // ⌥Q / Alt+Q：打开或关闭快捷操作中栏面板（与侧栏「快捷操作」按钮一致）
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        (e.code === "KeyQ" || e.key === "q" || e.key === "Q")
      ) {
        e.preventDefault();
        toggleWorkspaceQuickActionsPanel();
        return;
      }
      // ⌥F / Alt+F：打开或关闭独立浮窗会话
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        (e.code === "KeyF" || e.key === "f" || e.key === "F")
      ) {
        e.preventDefault();
        toggleFloatingSession();
        return;
      }
      // ⌘⇧K / Ctrl+Shift+K：打开或关闭 Wise 能力指挥台。
      if (mod && e.shiftKey && !e.altKey && (e.code === "KeyK" || e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setCapabilityHubInitialQuery("");
        setCapabilityHubOpen((prev) => !prev);
        return;
      }
      // ⌘E / Ctrl+E：收起 / 展开左栏文件树（Tab 模式下展开时同时切到「文件」Tab）。
      if (mod && !e.shiftKey && !e.altKey && (e.code === "KeyE" || e.key === "e" || e.key === "E")) {
        e.preventDefault();
        requestExplorerCollapseToggle();
        return;
      }
      // ⌘G / Ctrl+G：打开 / 收起当前活动 pane 顶栏的 Git 弹窗（⇧⌘G 仍归 HUD 吸附）。
      if (matchGitPopoverToggleShortcut(e)) {
        e.preventDefault();
        requestTopbarGitPopoverToggle(getActivePaneIndex() ?? 0);
        return;
      }
      // ⌘⇧M / Ctrl+Shift+M：显示浮窗助手。
      if (mod && e.shiftKey && (e.code === "KeyM" || e.key === "m" || e.key === "M")) {
        e.preventDefault();
        void wiseMascotShow().catch(() => {});
        return;
      }
      // ⌘⇧T / Ctrl+Shift+T：弹出「新增待办」弹窗（不打开 / 不切换待办 tab），输入框内同样可用。
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === "KeyT" || e.key === "t" || e.key === "T")
      ) {
        const target = e.target;
        if (target instanceof Element && target.closest(".terminal-panel")) return;
        e.preventDefault();
        requestWorkspaceTodoCreate();
        return;
      }
      // ⌘⇧A / Ctrl+Shift+A：弹出「新增需求」弹窗（不打开 / 不切换需求 tab），输入框内同样可用。
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === "KeyA" || e.key === "a" || e.key === "A")
      ) {
        const target = e.target;
        if (target instanceof Element && target.closest(".terminal-panel")) return;
        e.preventDefault();
        requestWorkspaceRequirementCreate({
          defaultRepositoryId:
            activeRepositoryIdLatestRef.current != null
              ? String(activeRepositoryIdLatestRef.current)
              : null,
        });
        return;
      }
      // ⌘A / Ctrl+A：弹出「新增需求」弹窗（不打开 / 不切换需求 tab）。
      // 输入框 / contentEditable / 代码编辑器内保留系统「全选」，不拦截。
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        (e.code === "KeyA" || e.key === "a" || e.key === "A")
      ) {
        const target = e.target;
        if (target instanceof Element) {
          if (target.closest(".terminal-panel")) return;
          const tag = target.tagName;
          if (
            tag === "INPUT" ||
            tag === "TEXTAREA" ||
            target.closest("[contenteditable=\"true\"], [contenteditable=\"\"]") ||
            // Monaco 0.55 在 Chromium 下走 EditContext，焦点落在 .native-edit-context（非 textarea/contenteditable）。
            target.closest(".monaco-editor, .native-edit-context, [role=\"textbox\"], .ProseMirror")
          ) {
            return;
          }
        }
        e.preventDefault();
        requestWorkspaceRequirementCreate({
          defaultRepositoryId:
            activeRepositoryIdLatestRef.current != null
              ? String(activeRepositoryIdLatestRef.current)
              : null,
        });
        return;
      }
      // ⌘⇧8 / Ctrl+Shift+8：平铺排列当前屏幕上的多个小屏窗口（互不遮挡）
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === "Digit8" || e.key === "8" || e.key === "*")
      ) {
        const target = e.target;
        if (target instanceof Element && target.closest(".screenshot-editor")) return;
        e.preventDefault();
        if (!e.repeat) {
          void arrangeSmallScreenWindows().catch(() => {});
        }
        return;
      }
      // ⌘⇧9 / Ctrl+Shift+9：切换小屏模式
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === "Digit9" || e.key === "9" || e.key === "(")
      ) {
        const target = e.target;
        if (target instanceof Element && target.closest(".screenshot-editor")) return;
        e.preventDefault();
        if (!e.repeat) {
          void handleToggleSmallScreenMode();
        }
        return;
      }
      // ⌘⇧0 / Ctrl+Shift+0：快速恢复主窗口到原始默认尺寸（1200×800）并居中
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === "Digit0" || e.key === "0" || e.key === ")")
      ) {
        const target = e.target;
        if (target instanceof Element && target.closest(".screenshot-editor")) return;
        e.preventDefault();
        if (!e.repeat) {
          void restoreMainWindowDefaultSize();
        }
        return;
      }
      // Cmd/Ctrl+R：捕获阶段处理，避免焦点在 contentEditable / AntD 内部时冒泡不到 window；
      // 用 code===KeyR 对齐物理 R 键（与系统刷新一致）
      if (mod && !e.shiftKey && (e.code === "KeyR" || e.key === "r" || e.key === "R")) {
        e.preventDefault();
        void reloadAppWindow();
      }
    }
    window.addEventListener("keydown", handleGlobalKey, { capture: true });
    return () => window.removeEventListener("keydown", handleGlobalKey, { capture: true });
  }, [handleToggleSmallScreenMode, handleToggleTerminal, toggleLeftSidebarManually]);

  /** ⌘Enter / Ctrl+Enter：来回切换窗口全屏。
   * 捕获阶段拦截：会话输入框是 Tiptap contentEditable，Semi 会把无 Shift 的 Enter
   * （含 ⌘Enter）当发送并吞掉事件，必须在它之前接管。
   * INPUT / TEXTAREA 让位给局部 ⌘Enter 语义（Git 提交框、助手输入框、Monaco 等），
   * 由冒泡阶段兜底：局部处理器 preventDefault 后即跳过；截图编辑器独占键盘，同样让位。 */
  useEffect(() => {
    function isFullscreenToggleKey(e: KeyboardEvent) {
      return (
        e.key === "Enter" &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        !e.defaultPrevented &&
        !e.isComposing &&
        isWiseAppFocused()
      );
    }
    function handleCapture(e: KeyboardEvent) {
      if (!isFullscreenToggleKey(e)) return;
      const target = e.target;
      if (target instanceof Element) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || target.closest(".screenshot-editor")) return;
      }
      e.preventDefault();
      e.stopPropagation();
      void toggleMainWindowFullscreen();
    }
    function handleBubble(e: KeyboardEvent) {
      if (!isFullscreenToggleKey(e)) return;
      const target = e.target;
      if (target instanceof Element && target.closest(".terminal-panel, .screenshot-editor")) return;
      e.preventDefault();
      void toggleMainWindowFullscreen();
    }
    window.addEventListener("keydown", handleCapture, { capture: true });
    window.addEventListener("keydown", handleBubble);
    return () => {
      window.removeEventListener("keydown", handleCapture, { capture: true });
      window.removeEventListener("keydown", handleBubble);
    };
  }, []);

  useEffect(() => {
    function handleOpenAssistantEvent(event: Event) {
      const detail = (event as CustomEvent<OpenAssistantDetail>).detail ?? {};
      if (typeof detail.assistantId === "string" && detail.assistantId.trim()) {
        openBuiltinAssistant(detail.assistantId);
        return;
      }
      openRequirementAssistant(detail);
    }
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_ASSISTANT, handleOpenAssistantEvent as EventListener);
    return () => {
      window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_ASSISTANT, handleOpenAssistantEvent as EventListener);
    };
  }, [openBuiltinAssistant, openRequirementAssistant]);

  useEffect(() => {
    const handleRunAssistantBrief = (event: Event) => {
      const detail = (event as CustomEvent<RunAssistantBriefDetail>).detail;
      if (!detail?.assistantId?.trim() || !detail.prompt?.trim()) return;
      const repoPath = detail.repositoryPath?.trim()
        || (activeRepositoryIdLatestRef.current != null
          ? repositoriesLatestRef.current.find((item) => item.id === activeRepositoryIdLatestRef.current)?.path
          : null);
      const repo = repoPath
        ? repositoriesLatestRef.current.find((item) => item.path.trim() === repoPath.trim())
        : null;
      void (async () => {
        const result = await dispatchCockpitAssistantBrief(
          {
            createSession: createSessionRef.current,
            executeSession: executeSessionRef.current,
            closeSession: closeSessionRef.current,
          },
          {
            ...detail,
            repositoryPath: repoPath,
            repositoryName: detail.repositoryName ?? repo?.name ?? null,
          },
        );
        if (!result.ok) {
          if (result.reason === "no_repository") {
            message.warning("请先在左栏选择仓库后再派发助手任务");
            return;
          }
          if (result.reason === "busy") {
            message.warning("会话忙或已达并发上限，请稍后再派发");
            return;
          }
          if (result.reason === "empty_prompt") {
            message.warning("执行内容为空");
            return;
          }
          message.error(`助手派发失败：${result.reason ?? "未知错误"}`);
          return;
        }
        message.success("已派发到 Claude，完成后产物会出现在检查台「运行」");
      })();
    };
    window.addEventListener(WORKFLOW_UI_EVENT_RUN_ASSISTANT_BRIEF, handleRunAssistantBrief as EventListener);
    return () => {
      window.removeEventListener(WORKFLOW_UI_EVENT_RUN_ASSISTANT_BRIEF, handleRunAssistantBrief as EventListener);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    function handleWorkflowConfigEvent(event: Event) {
      const detail = (event as CustomEvent<OpenWorkflowConfigDetail>).detail;
      const workflowId = detail?.workflowId?.trim() ?? "";
      const projectId = detail?.projectId?.trim() ?? "";
      setWorkflowConfigPrdProjectId(projectId || null);
      setWorkflowConfigInitialWorkflowId(workflowId || null);
      enterAuthorPane("workflows");
    }
    function handleWorkflowGraphChanged(event: Event) {
      const detail = (event as CustomEvent<WorkflowGraphChangedDetail>).detail;
      const workflowId = detail?.workflowId?.trim();
      if (!workflowId) return;
      void (async () => {
        try {
          const [templates, graphItem] = await Promise.all([
            listWorkflowTemplates(),
            getWorkflowGraph({ workflowId }),
          ]);
          if (cancelled) return;
          setWorkflowTemplates(templates);
          if (graphItem?.graph) {
            setWorkflowGraphsByWorkflowId((prev) => ({ ...prev, [workflowId]: graphItem.graph }));
            setWorkflowGraphStatusByWorkflowId((prev) => ({
              ...prev,
              [workflowId]: graphItem.status,
            }));
          }
        } catch (error) {
          console.error("Failed to refresh workflow graph after external change:", error);
        }
      })();
    }
    function handleOpenRepositoryFileEvent(event: Event) {
      const detail = (event as CustomEvent<OpenRepositoryFileDetail>).detail;
      if (!detail) return;
      openRepositoryFileByEvent(detail);
    }
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_WORKFLOW_CONFIG, handleWorkflowConfigEvent as EventListener);
    window.addEventListener(WORKFLOW_UI_EVENT_WORKFLOW_GRAPH_CHANGED, handleWorkflowGraphChanged as EventListener);
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, handleOpenRepositoryFileEvent as EventListener);
    return () => {
      cancelled = true;
      window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_WORKFLOW_CONFIG, handleWorkflowConfigEvent as EventListener);
      window.removeEventListener(WORKFLOW_UI_EVENT_WORKFLOW_GRAPH_CHANGED, handleWorkflowGraphChanged as EventListener);
      window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, handleOpenRepositoryFileEvent as EventListener);
    };
  }, [enterAuthorPane, openRepositoryFileByEvent]);

  handleStopEmployeeMonitorRef.current = (employeeId: string) => {
    const normalizedEmployeeId = employeeId.trim().toLowerCase();
    if (normalizedEmployeeId === "omc-worker" || normalizedEmployeeId.includes("omc")) {
      const omcItem = employeeMonitorItems.find((entry) => entry.employeeId === employeeId);
      const omcStopSnapshot = getOmcMonitorStopSnapshot();
      const anchorSessionIdForEvent =
        omcStopSnapshot.batchSessionId ||
        omcItem?.sessionId?.trim() ||
        activeSessionIdLatestRef.current?.trim() ||
        undefined;
      void (async () => {
        try {
          if (omcStopSnapshot.invocationKeys.length > 0) {
            const cancelResults = await Promise.allSettled(
              omcStopSnapshot.invocationKeys.map(async (invocationKey) => {
                await cancelClaudeInvocation(invocationKey);
              }),
            );
            const failed = cancelResults.filter((result) => result.status === "rejected");
            if (failed.length > 0) {
              console.error("Failed to cancel OMC invocations:", failed);
              message.warning(`部分子进程未能结束（${failed.length}/${omcStopSnapshot.invocationKeys.length}），其余已发送取消`);
            }
          } else if (omcItem?.sessionId) {
            cancelSession(omcItem.sessionId);
          } else if (activeSessionId?.trim()) {
            cancelSession(activeSessionId.trim());
          }
        } catch (err) {
          console.error("Failed to stop OMC worker:", err);
        } finally {
          markOmcBatchRuntimeAborted(anchorSessionIdForEvent);
        }
      })();
      return;
    }
    const item = employeeMonitorItems.find((entry) => entry.employeeId === employeeId);
    if (item?.sessionId) {
      cancelSession(item.sessionId);
    }
    if (!item?.activeTaskId) return;
    const hasWorkflowTask = workflowTasksRef.current.some((task) => task.id === item.activeTaskId);
    if (!hasWorkflowTask) {
      return;
    }
    const targetTaskId = item.activeTaskId;
    void endWorkflowTask({
      taskId: targetTaskId,
      reason: "在监控面板中手动结束员工任务",
    })
      .then(async (updatedTask) => {
        setWorkflowTasks((prev) => prev.map((task) => (task.id === updatedTask.id ? updatedTask : task)));
        const [events, pendingEmployees] = await Promise.all([
          listTaskEvents(updatedTask.id),
          listTaskPendingEmployees(updatedTask.id),
        ]);
        commitWorkflowTaskEventsByTaskId((prev) => ({ ...prev, [updatedTask.id]: events }));
        setTaskPendingEmployeesByTaskId((prev) => ({ ...prev, [updatedTask.id]: pendingEmployees }));
      })
      .catch((error) => {
        console.error("Failed to end employee workflow task:", error);
        message.error("结束员工任务失败");
      });
  };

  const workspaceWelcomeFullscreen =
    !repositoryListLoading &&
    repositories.length === 0 &&
    viewMode.view.kind === "chat";

  const onConsumeRepositoryFileOpenRequest = useCallback(() => {
    setRepositoryFileOpenRequest(null);
  }, []);

  const focusedToolsPaneIndex = useSyncExternalStore(subscribeActivePaneIndex, getActivePaneIndex, getActivePaneIndex);
  const { engine: defaultToolsEngine } = useDefaultExecutionEngineSetting();
  const executionToolsContext = resolveExecutionToolsContext({
    sessions,
    activeSessionId,
    repositories,
    employees,
    activeRepository,
    activeProject,
    activeWorkspaceFocus,
    paneCount,
    focusedPaneIndex: focusedToolsPaneIndex,
    primaryPaneRuntime: primaryPaneRuntimeOverride,
    extraPanes,
    defaultEngine: defaultToolsEngine,
  });

  const onOpenRemoteChannels = useCallback(() => {
    enterAuthorPane("channels");
  }, [enterAuthorPane]);

  const handleActivityBarSelectChat = useCallback(() => {
    if (viewMode.isChat) {
      toggleLeftSidebarManually();
      return;
    }
    viewMode.enter({ kind: "chat" });
  }, [toggleLeftSidebarManually, viewMode]);

  const handleOpenBotInStudio = useCallback(
    (botId?: string) => {
      setSearchOpen(false);
      viewMode.enter(botView(botId));
    },
    [viewMode],
  );

  const handleActivityBarSelectBot = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(botView());
  }, [viewMode]);

  const handleActivityBarSelectAgents = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(agentsView());
  }, [viewMode]);

  const handleActivityBarSelectWorkflows = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(workflowsView());
  }, [viewMode]);

  const handleActivityBarSelectScheduledTasks = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(scheduledTasksView());
  }, [viewMode]);

  const handleActivityBarSelectChannels = useCallback(() => {
    setSearchOpen(false);
    viewMode.enter(channelsView());
  }, [viewMode]);

  const handleRunDirectoryScheduledTaskNow = useCallback(
    (entry: import("./services/unifiedScheduledTasks").UnifiedScheduledTask) =>
      runDirectoryScheduledTaskNow({
        repositoryPath: entry.repositoryPath,
        repositoryName: entry.repositoryName,
        task: entry.task,
        workflowTemplates: workflowTemplatesLatestRef.current,
        createSession: createSessionRef.current,
        executeSession: executeSessionRef.current,
        executeWithDispatch: handleComposerExecuteRef.current,
        closeSession: closeSessionRef.current,
      }),
    [],
  );

  const handleRunWorkflowNow = useCallback(
    async (input: import("./components/WorkflowConfigModal/WorkflowRunNowModal").RunWorkflowNowInput) => {
      try {
        const stamp = new Date().toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        });
        const sessionId = await createSessionRef.current(
          input.repositoryPath,
          `${input.repositoryName}/工作流:${input.workflowName}·${stamp}`,
          { skipActivate: true },
        );
        const ok = await handleComposerExecuteRef.current(sessionId, input.prompt, {
          targetType: "team",
          targetWorkflowId: input.workflowId,
          targetWorkflowName: input.workflowName,
        });
        if (!ok) {
          return { ok: false, sessionId, error: "工作流派发失败，请检查工作流是否已发布且执行角色已配置。" };
        }
        return { ok: true, sessionId };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    [],
  );

  const handleCreateFloatingSession = useCallback(
    async (repository: Repository): Promise<string | null> => {
      return createSession(
        repository.path,
        repositorySessionTabDisplayName(repository),
        { skipActivate: true },
      );
    },
    [createSession],
  );

  const handleActivityBarSelectSettings = useCallback(() => {
    enterAuthorPane(lastAuthorPane);
  }, [enterAuthorPane, lastAuthorPane]);

  const handleOpenCapabilityHub = useCallback(() => {
    setCapabilityHubInitialQuery("");
    setCapabilityHubOpen(true);
  }, []);

  useEffect(() => {
    const runningWf = workflowTasks.filter((t) => t.status === "in_progress").length;
    const publishedWf = workflowTemplates.filter(
      (t) => (workflowGraphStatusByWorkflowId[t.id] ?? "").toLowerCase() === "published",
    ).length;
    updateWiseWorkbenchPulse({
      workflowCount: workflowTemplates.length,
      publishedWorkflowCount: publishedWf,
      runningWorkflowCount: runningWf,
    });
  }, [workflowGraphStatusByWorkflowId, workflowTasks, workflowTemplates]);

  const activityBarProps = useMemo(
    () => ({
      onSelectChat: handleActivityBarSelectChat,
      onSelectBot: handleActivityBarSelectBot,
      onSelectAgents: handleActivityBarSelectAgents,
      onSelectWorkflows: handleActivityBarSelectWorkflows,
      onSelectScheduledTasks: handleActivityBarSelectScheduledTasks,
      onSelectChannels: handleActivityBarSelectChannels,
      onSelectSettings: handleActivityBarSelectSettings,
      onOpenCapabilityHub: handleOpenCapabilityHub,
    }),
    [
      handleActivityBarSelectChat,
      handleActivityBarSelectBot,
      handleActivityBarSelectAgents,
      handleActivityBarSelectWorkflows,
      handleActivityBarSelectScheduledTasks,
      handleActivityBarSelectChannels,
      handleActivityBarSelectSettings,
      handleOpenCapabilityHub,
    ],
  );

  const handleCloseCapabilityHub = useCallback(() => {
    setCapabilityHubOpen(false);
  }, []);

  const handleCreateWorkspaceRequest = useCallback(() => {
    setWorkspaceCreateRequest((value) => value + 1);
  }, []);

  const handleAddStandaloneRepoRequest = useCallback(() => {
    setStandaloneRepoAddRequest((value) => value + 1);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    toggleLeftSidebarManually();
  }, [toggleLeftSidebarManually]);

  const handleOpenTaskDetail = useCallback((taskId: string) => {
    setMonitorDrawerTarget({ type: "task", taskId });
  }, []);

  const handleCockpitActiveAssistantIdChange = useCallback((assistantId: string | null) => {
    setCockpitActiveAssistantId(assistantId);
    if (assistantId) setCockpitResumeAssistantId(assistantId);
  }, []);

  const handleClearCockpitInitialAssistant = useCallback(() => {
    setCockpitSurfaceInitialAssistantId(null);
  }, []);

  const handleCloseCommandPalette = useCallback(() => {
    setSearchOpen(false);
    setSearchRepositoryPathOverride(undefined);
  }, []);

  const handleOpenCommandPaletteFile = useCallback(
    (relativePath: string, options?: { line?: number | null }) => {
      // 多屏 per-pane 搜索时用 override 仓库；ref 取值避免 onClose 同周期清空后 closure 过期。
      const overridePath = searchRepositoryPathOverrideRef.current;
      const targetRepo = overridePath
        ? repositories.find((r) => r.path === overridePath) ?? activeRepository
        : activeRepository;
      if (!targetRepo) return;
      openRepositoryFileByEvent({
        repositoryId: targetRepo.id,
        repositoryPath: targetRepo.path,
        relativePath,
        line: options?.line ?? null,
      });
    },
    [activeRepository, openRepositoryFileByEvent, repositories],
  );

  const handleCloseHistoryTranscriptDrawer = useCallback(() => {
    setInspectorHistorySessionId(null);
  }, []);

  const handleCloseProgressMonitorDrawer = useCallback(() => {
    setMonitorDrawerTarget(null);
  }, []);

  const handleOpenOmcBatchFromMonitorDrawer = useCallback(
    (input: Parameters<typeof handleOpenOmcBatchInvocationDetail>[0]) => {
      handleOpenOmcBatchInvocationDetail(input);
      setMonitorDrawerTarget(null);
    },
    [handleOpenOmcBatchInvocationDetail],
  );

  const handleJumpToSessionFromMonitorDrawer = useCallback(
    (sessionId: string) => {
      jumpToSessionWithRepository(sessionId);
      setMonitorDrawerTarget(null);
    },
    [jumpToSessionWithRepository],
  );

  const handleOpenCodeReviewFile = useCallback(
    (
      relativePath: string,
      options?: { line?: number | null; repositoryPath?: string | null; fileRootPath?: string | null },
    ) => {
      const repoPath =
        options?.repositoryPath?.trim() ||
        options?.fileRootPath?.trim() ||
        activeRepository?.path?.trim() ||
        "";
      const repo =
        repositories.find((item) => item.path === repoPath) ?? activeRepository ?? null;
      if (!repo || !repoPath) {
        message.warning("请先选择仓库");
        return;
      }
      openRepositoryFileByEvent({
        repositoryId: repo.id,
        repositoryPath: repo.path,
        relativePath,
        line: options?.line ?? null,
      });
    },
    [activeRepository, openRepositoryFileByEvent, repositories],
  );

  const scheduledTasksWorkbenchProps = useMemo(
    () => ({
      repositories,
      activeRepositoryId,
      workflowTemplates,
      onRunDirectoryTaskNow: handleRunDirectoryScheduledTaskNow,
      onOpenSessionInChat: jumpToSessionLeavingMcpHub,
    }),
    [
      activeRepositoryId,
      handleRunDirectoryScheduledTaskNow,
      jumpToSessionLeavingMcpHub,
      repositories,
      workflowTemplates,
    ],
  );

  const workflowsWorkbenchRuntimeProps = useMemo(
    () => ({
      workflowTasks,
      workflowGraphsByWorkflowId,
      workflowGraphStatusByWorkflowId,
      workflowRuntimeSnapshotsByTaskId,
      onRunWorkflowNow: handleRunWorkflowNow,
      onOpenSessionInChat: jumpToSessionLeavingMcpHub,
    }),
    [
      handleRunWorkflowNow,
      jumpToSessionLeavingMcpHub,
      workflowGraphStatusByWorkflowId,
      workflowGraphsByWorkflowId,
      workflowRuntimeSnapshotsByTaskId,
      workflowTasks,
    ],
  );

  const capabilityHubProps = useMemo(
    () => ({
      open: capabilityHubOpen,
      initialQuery: capabilityHubInitialQuery,
      repositories,
      activeRepositoryId,
      workflowTemplates,
      workflowGraphStatusByWorkflowId,
      workflowTasks,
      onClose: handleCloseCapabilityHub,
    }),
    [
      activeRepositoryId,
      capabilityHubInitialQuery,
      capabilityHubOpen,
      handleCloseCapabilityHub,
      repositories,
      workflowGraphStatusByWorkflowId,
      workflowTasks,
      workflowTemplates,
    ],
  );

  const cockpitOnboardingProps = useMemo(
    () => ({
      onCreateWorkspace: handleCreateWorkspaceRequest,
      onImportStandaloneRepo: handleAddStandaloneRepoRequest,
    }),
    [handleAddStandaloneRepoRequest, handleCreateWorkspaceRequest],
  );

  const workspaceWelcomeProps = useMemo(
    () => ({
      onAddWorkspace: handleCreateWorkspaceRequest,
      onAddStandaloneRepo: handleAddStandaloneRepoRequest,
    }),
    [handleAddStandaloneRepoRequest, handleCreateWorkspaceRequest],
  );

  const commandPaletteProps = useMemo(() => {
    const overrideRepo = searchRepositoryPathOverride
      ? repositories.find((r) => r.path === searchRepositoryPathOverride)
      : undefined;
    return {
      open: searchOpen,
      onClose: handleCloseCommandPalette,
      repositoryPath: searchRepositoryPathOverride ?? activeRepository?.path,
      repositoryName: searchRepositoryPathOverride
        ? overrideRepo?.name
        : activeRepository?.name,
      repositoryId: searchRepositoryPathOverride
        ? (overrideRepo?.id ?? null)
        : (activeRepository?.id ?? null),
      searchMode,
      initialScopeDir: searchInitialScopeDir,
      onSearchModeChange: setSearchMode,
      onOpenInApp: handleOpenCommandPaletteFile,
    };
  }, [
    activeRepository?.id,
    activeRepository?.name,
    activeRepository?.path,
    handleCloseCommandPalette,
    handleOpenCommandPaletteFile,
    repositories,
    searchInitialScopeDir,
    searchMode,
    searchOpen,
    searchRepositoryPathOverride,
  ]);

  const mcpHubProps = useMemo(
    () => ({
      repositoryPath: authorPanelRepositoryPath,
      onClose: viewMode.back,
    }),
    [authorPanelRepositoryPath, viewMode.back],
  );

  const skillsHubProps = useMemo(
    () => ({
      repositoryPath: authorPanelRepositoryPath,
      onClose: viewMode.back,
    }),
    [authorPanelRepositoryPath, viewMode.back],
  );

  const historyTranscriptDrawerProps = useMemo(
    () => ({
      open: inspectorHistorySessionId !== null,
      sessionId: inspectorHistorySessionId,
      onClose: handleCloseHistoryTranscriptDrawer,
      transcriptSourceSessions: sessions,
      onReloadFullDiskTranscript: reloadFullDiskTranscript,
      onLoadMoreTranscriptFromDisk: loadMoreTranscriptFromDisk,
      onCompactSessionHistory: compactSessionHistory,
      onCancelSession: cancelSession,
      onOpenTaskDetail: handleOpenTaskDetail,
      onOpenHistorySessionInInspector: handleOpenHistorySessionInInspector,
      onRestoreSession: handleRestoreHistorySessionAsMain,
      canRestoreSession: canRestoreHistorySessionForDrawer,
      onResumeSession: resumeSessionFromMonitorDrawer,
    }),
    [
      canRestoreHistorySessionForDrawer,
      cancelSession,
      compactSessionHistory,
      handleCloseHistoryTranscriptDrawer,
      handleOpenHistorySessionInInspector,
      handleOpenTaskDetail,
      handleRestoreHistorySessionAsMain,
      inspectorHistorySessionId,
      loadMoreTranscriptFromDisk,
      reloadFullDiskTranscript,
      resumeSessionFromMonitorDrawer,
      sessions,
    ],
  );

  const progressMonitorDrawerProps = useMemo(
    () => ({
      open: monitorDrawerTarget != null,
      target: monitorDrawerTarget,
      onClose: handleCloseProgressMonitorDrawer,
      employeeItems: employeeMonitorItems,
      teamItems: teamMonitorItems,
      workflowTasks,
      workflowTaskEventsByTaskId,
      workflowRuntimeSnapshotsByTaskId,
      taskPendingEmployeesByTaskId,
      sessions: monitorPanelSessionsMerged,
      transcriptSourceSessions: sessions,
      employees,
      workflowTemplates,
      workflowGraphsByWorkflowId,
      onOpenOmcBatchInvocationDetail: handleOpenOmcBatchFromMonitorDrawer,
      onCancelOmcDirectBatchInvocation: handleCancelOmcDirectBatchInvocation,
      onJumpToSession: handleJumpToSessionFromMonitorDrawer,
      onReloadFullDiskTranscript: reloadFullDiskTranscript,
      onLoadMoreTranscriptFromDisk: loadMoreTranscriptFromDisk,
      onCompactSessionHistory: compactSessionHistory,
      onCancelSession: cancelSession,
      onOpenTaskDetail: handleOpenTaskDetail,
      onResumeSession: resumeSessionFromMonitorDrawer,
    }),
    [
      cancelSession,
      compactSessionHistory,
      employeeMonitorItems,
      employees,
      handleCancelOmcDirectBatchInvocation,
      handleCloseProgressMonitorDrawer,
      handleJumpToSessionFromMonitorDrawer,
      handleOpenOmcBatchFromMonitorDrawer,
      handleOpenTaskDetail,
      loadMoreTranscriptFromDisk,
      monitorDrawerTarget,
      monitorPanelSessionsMerged,
      reloadFullDiskTranscript,
      resumeSessionFromMonitorDrawer,
      sessions,
      taskPendingEmployeesByTaskId,
      teamMonitorItems,
      workflowGraphsByWorkflowId,
      workflowRuntimeSnapshotsByTaskId,
      workflowTaskEventsByTaskId,
      workflowTasks,
      workflowTemplates,
    ],
  );

  return (
    <>
    <Suspense
      fallback={<AppWorkspaceLayoutShell />}
    >
    <LazyAppWorkspaceLayout
      dark={dark}
      collapsed={collapsed}
      smallScreenMode={smallScreenMode}
      viewMode={viewMode.view}
      onCloseCockpitAutomationHub={viewMode.back}
      onCloseCockpit={exitCockpit}
      activityBarProps={activityBarProps}
      onOpenBotInStudio={handleOpenBotInStudio}
      scheduledTasksWorkbenchProps={scheduledTasksWorkbenchProps}
      workflowsWorkbenchRuntimeProps={workflowsWorkbenchRuntimeProps}
      capabilityHubProps={capabilityHubProps}
      effectiveRightCollapsed={effectiveRightCollapsed}
      mainLayoutContentRef={mainLayoutContentRef}
      mainLayoutLeftWidthPx={mainLayoutLeftWidthPx}
      mainLayoutRightWidthPx={mainLayoutRightWidthPx}
      repositoryFileOpenRequest={repositoryFileOpenRequest}
      onConsumeRepositoryFileOpenRequest={onConsumeRepositoryFileOpenRequest}
      onLeftWidthChange={setMainLayoutLeftWidthPx}
      onRightWidthChange={setMainLayoutRightWidthPx}
      onOpenRemoteChannels={onOpenRemoteChannels}
      onDispatchRuntimeAutoFix={handleDispatchRuntimeAutoFix}
      activeRepositoryPath={fileEditorRootPath}
      leftSidebarProps={{
        executionToolsEngine: executionToolsContext.engine,
        executionToolsSessionId: paneCount > 1 && (focusedToolsPaneIndex ?? 0) > 0
          ? extraPanes[(focusedToolsPaneIndex ?? 1) - 1]?.sessionId ?? undefined
          : activeSessionId ?? undefined,
        executionToolsRepositoryPath: paneCount > 1 && (focusedToolsPaneIndex ?? 0) > 0
          ? executionToolsContext.repositoryPath
          : undefined,
        projects,
        activeProjectId,
        activeWorkspaceFocus,
        repositories,
        activeRepositoryId,
        onOpenAuthor: (pane?: AuthorPane) => {
          enterAuthorPane(pane ?? lastAuthorPane);
        },
        leftSidebarHubQuickEntryIds: leftSidebarHubQuickEntries.enabledEntryIds,
        showLeftSidebarMonitorPanel: showLeftSidebarMonitorPanelMerged,
        showLeftSidebarWorkspaceList,
        showLeftSidebarRequirementsPanel,
        leftSidebarSectionOrder,
        workspaceListPlacement,
        showRepositoryIconBadgesInWorkspaceList,
        mcpHubActive:
          viewMode.view.kind === "inspect" && viewMode.view.tool.kind === "mcp-hub",
        onOpenMcpHub: openMcpHubFromSidebar,
        skillsHubActive:
          viewMode.view.kind === "inspect" && viewMode.view.tool.kind === "skills-hub",
        onOpenSkillsHub: openSkillsHubFromSidebar,
        automationHubActive: viewMode.view.kind === "cockpit" && viewMode.view.hubPane === "automation",
        onOpenAutomationHub: openAutomationHubFromSidebar,
        assistantsHubActive:
          viewMode.view.kind === "author" &&
          (viewMode.view.pane === "assistants" || viewMode.view.pane === "collab-agents" || viewMode.view.pane === "agents-explorer"),
        onOpenAssistantsHub: openAssistantsFromSidebar,
        claudePluginsHubActive: viewMode.view.kind === "author" && viewMode.view.pane === "claude-plugins",
        onOpenClaudePluginsHub: openClaudePluginsFromSidebar,
        workspaceCreateRequest,
        standaloneRepoAddRequest,
        onProjectSelect: handleProjectSelectAndSyncWorkspace,
        onCreateProject: handleCreateProject,
        onUpdateProject: handleUpdateProject,
        onDeleteProject: handleDeleteProject,
        pinnedProjectIds,
        onTogglePinProject: togglePinProject,
        onAddFloatingRepository: handleAddFloatingRepository,
        onAddRepositoryToProject: handleAddRepositoryToProject,
        onReconcileProject: async (projectId, mode: ReconcileProjectMode) => {
          try {
            await handleReconcileProjectWorkspace(projectId, mode);
          } catch (e) {
            message.error(e instanceof Error ? e.message : String(e));
          }
        },
        onReconcileRepositoryChildren: handleReconcileRepositoryChildren,
        repositoryChildrenByParentPath,
        onPromoteFloatingRepositoryToProject: handlePromoteFloatingRepositoryToProject,
        floatingRepositories,
        workspaceRepositoryOrder,
        hiddenWorkspaceRepositoryIds,
        onSetWorkspaceRepositoryHidden: handleSetWorkspaceRepositoryHidden,
        onShowAllWorkspaceRepositories: handleShowAllWorkspaceRepositories,
        onRemoveRepository: handleRemoveRepositoryWithSessionCleanup,
        onRenameRepository: handleRenameRepository,
        onRebindRepositoryPath: handleRebindRepositoryPathWithSessionCleanup,
        onDetachRepositoryFromProject: handleDetachRepositoryFromProjectWithSessionCleanup,
        onUpdateRepositorySddMode: handleUpdateRepositorySddMode,
        onUpdateRepositoryIconBadge: handleUpdateRepositoryIconBadge,
        onUpdateProjectSddMode: async (projectId, sddMode) => {
          await handleUpdateProjectSddMode(projectId, sddMode);
        },
        onUpdateRepositoryOpenAppId: handleUpdateRepositoryOpenAppId,
        onUpdateProjectOpenAppId: handleUpdateProjectOpenAppId,
        // 与输入框「新建会话」同路径：当前屏新建主会话标签，不新开多屏空槽。
        onNewPaneSessionForRepository: handleManualNewRepositorySession,
        onNewPaneSessionForProject: handleManualNewProjectSession,
        // 「分屏打开会话」：新建隔离执行会话并占用下一空窗格（单屏时自动升为双屏）。
        onOpenSplitSessionForRepository: (repository) => {
          void handleNewPaneSessionInNextSlot(repository);
        },
        onOpenSplitSessionForProject: (project) => {
          void handleNewPaneProjectSessionInNextSlot(project);
        },
        onReorderRepositoriesInProject: handleReorderRepositoriesInProject,
        onReorderWorkspaceRepositories: handleReorderWorkspaceRepositories,
        onRepositorySelect: handleRepositorySelectAndSyncWorkspace,
        onSelectMultiRepoWorkspace: multiRepoController.handleSelectMultiRepoWorkspace,
        onNewSessionForMultiRepoWorkspace: multiRepoController.handleNewSessionForMultiRepoWorkspace,
        onOpenInFinder: handleOpenInFinder,
        onOpenProjectInFinder: handleOpenProjectInFinder,
        onOpenInTerminal: handleOpenInTerminal,
        onOpenProjectInTerminal: handleOpenProjectInTerminal,
        onOpenRepositoryInBrowser: handleOpenRepositoryInBrowser,
        onOpenScheduledTasksForRepository: openScheduledTasksForRepository,
        onCreateProjectTask: handleCreateProjectTask,
        onCreateRepositoryTask: handleCreateRepositoryTask,
        onOpenWorkspaceRequirements: openWorkspaceRequirements,
        onOpenRepositoryRequirements: openRepositoryRequirements,
        onOpenRepositoryMainOwner: (repository) => {
          void openEmployeeConfigForRepositoryOwner(repository);
        },
        onConfigureRepositoryMainSessionRun: openRepositoryRunCommandConfigure,
        onStartRepositoryRunCommand: handleStartRepositoryRunCommand,
        onStopRepositoryRunCommand: handleStopRepositoryRunCommand,
        sessions,
        sessionsStructureKey,
        sessionsLiveRef: sessionsLatestRef,
        monitorPanelSessions: monitorPanelSessionsMerged,
        repositoryMainSessionBindings,
        activeSessionId,
        onSelectSession: jumpToSessionLeavingMcpHub,
        sessionConversationTaskItems,
        onStopSessionConversationTask: handleStopSessionConversationTask,
        executionEnvironmentDispatchHistoryDays: executionEnvironmentDispatchHistory.days,
        onExecutionEnvironmentDispatchHistoryDaysChange: executionEnvironmentDispatchHistory.save,
        executionEnvironmentDispatchHistoryDaysSaving: executionEnvironmentDispatchHistory.saving,
        projectId: activeProjectId,
        employeeMonitorItems: teamPanelEmployeeMonitorItems,
        repositoryMemberMonitorItems: scopedRepositoryMemberMonitorItems,
        teamMonitorItems,
        monitorActiveTarget: monitorDrawerTarget,
        onOpenTeamMonitorDetail: (workflowId) => {
          setMonitorDrawerTarget({ type: "team", workflowId });
        },
        onOpenEmployeeConfig: () => {
          void openEmployeeConfigWithContext();
        },
        onOpenWorkflowConfig: openWorkflowConfigFromSidebar,
        onStopEmployeeMonitor: (employeeId) => handleStopEmployeeMonitorRef.current(employeeId),
        onStopTeamMonitor: (workflowId) => {
          const item = teamMonitorItems.find((entry) => entry.workflowId === workflowId);
          if (!item?.activeTaskId) return;
          const targetTaskId = item.activeTaskId;
          const task = workflowTasks.find((entry) => entry.id === targetTaskId);
          if (task?.creator) {
            cancelSession(task.creator);
          }
          void endWorkflowTask({
            taskId: targetTaskId,
            reason: "在监控面板中手动结束团队任务",
          })
            .then(async (updatedTask) => {
              setWorkflowTasks((prev) =>
                prev.map((entry) => (entry.id === updatedTask.id ? updatedTask : entry)),
              );
              const [events, pendingEmployees] = await Promise.all([
                listTaskEvents(updatedTask.id),
                listTaskPendingEmployees(updatedTask.id),
              ]);
              commitWorkflowTaskEventsByTaskId((prev) => ({ ...prev, [updatedTask.id]: events }));
              setTaskPendingEmployeesByTaskId((prev) => ({ ...prev, [updatedTask.id]: pendingEmployees }));
            })
            .catch((error) => {
              console.error("Failed to end team workflow task:", error);
              message.error("结束团队任务失败");
            });
        },
        onOpenOmcBatchInvocationDetail: handleOpenOmcBatchInvocationDetail,
        onCancelOmcDirectBatchInvocation: handleCancelOmcDirectBatchInvocation,
        onCompactSessionHistory: compactSessionHistory,
        hideEmployeeUi: shouldHideEmployeeUi(activeProject),
        historyDrawerSessionId: inspectorHistorySessionId,
        onHistoryDrawerSessionIdChange: setInspectorHistorySessionId,
        onRestoreHistorySessionAsMain: handleRestoreHistorySessionAsMain,
        onArchiveWorkspaceSession: handleArchiveWorkspaceSession,
        onCreateTerminalEmployeeSession: handleCreateTerminalEmployeeSession,
        onResumeSession: resumeSessionFromMonitorDrawer,
        onPrepareSessionForMonitorDrawer: ensureSessionForMonitorDrawer,
        onRespondToQuestion: respondToQuestion,
        onDismissQuestion: dismissQuestion,
        onRespondToPermission: respondToPermission,
        onToggleTodo: toggleTodo,
        onSendFollowup: sendFollowup,
        onRestoreRevert: restoreRevert,
        onClearFollowups: clearFollowups,
        onClearRevertItems: clearRevertItems,
        employees,
        employeeTaskCounts,
        workflowTemplates,
        workflowGraphsByWorkflowId,
        onMoveEmployee: async (employeeId, direction) => {
          await moveEmployeeDisplayOrder({ employeeId, direction });
          await refreshEmployeeData();
        },
        onCancelSessionFromMonitor: cancelSession,
        onOpenTaskDetailFromMonitor: (taskId) => {
          setMonitorDrawerTarget({ type: "task", taskId });
        },
        onReloadFullDiskTranscript: reloadFullDiskTranscript,
        onRefreshHistorySessions: handleRefreshHistorySessions,
        onLoadMoreTranscriptFromDisk: loadMoreTranscriptFromDisk,
        activeRepositoryPath: activeRepository?.path,
        activeRepositoryName: activeRepository?.name,
        gitPanelPlacement: repoPanelPlacementDefault.gitPanelPlacement,
        filesPanelPlacement: repoPanelPlacementDefault.filesPanelPlacement,
        repoPanelSplitMode: repoPanelPlacementDefault.repoPanelSplitMode,
      }}
      authorPanelProps={{
        pane: authorPane,
        onPaneChange: handleAuthorPaneChange,
        onBack: viewMode.back,
        workspacesTabProps: {
          workspaces: projects,
          repositories,
          standaloneRepos,
          activeWorkspaceId: activeProjectId,
          activeRepositoryId,
          onCreateWorkspace: () => {
            setWorkspaceCreateRequest((value) => value + 1);
          },
          onAddStandaloneRepo: () => {
            setStandaloneRepoAddRequest((value) => value + 1);
          },
          onSelectWorkspace: handleProjectSelectAndSyncWorkspace,
          onSelectStandaloneRepo: (repositoryId) => handleRepositorySelectAndSyncWorkspace(repositoryId),
        },
        employeeConfigProps: {
          open: true,
          loading: employeeLoading,
          employees,
          workflowTemplates,
          workflowGraphsByWorkflowId,
          repositories,
          projects,
          agentTypeOptions: employeeAgentTypeOptions,
          defaultRepositoryIds: employeeConfigDefaultRepositoryIds,
          hideEmployeesAssociatedOnlyWithDefaultRepositories:
            Boolean(employeeConfigPrdProjectId?.trim()) || employeeConfigRepositoryOwnerScopeOnly,
          alwaysShowEmployeeIds: employeeConfigPrdVisibleEmployeeIds,
          repositoryOwnerScopeOnly: employeeConfigRepositoryOwnerScopeOnly,
          initialCreateEmployeeName: employeeConfigInitialCreateEmployeeName,
          singleProjectScopeId: employeeConfigPrdProjectId?.trim() || null,
          onClose: viewMode.back,
          onCreate: async (input) => {
            setEmployeeLoading(true);
            try {
              const linkPid = employeeConfigPrdProjectId?.trim() ?? "";
              const created = await createEmployee({
                name: input.name,
                agentType: input.agentType,
                enabled: input.enabled,
                repositoryIds: input.repositoryIds,
                projectIds: linkPid ? [linkPid] : [],
                executionEngine: input.executionEngine,
                defaultInstruction: input.defaultInstruction,
              });
              if (linkPid) {
                setEmployeeConfigPrdVisibleEmployeeIds((prev) =>
                  prev.includes(created.id) ? prev : [...prev, created.id],
                );
              }
              if (input.ownerRepositoryId != null) {
                try {
                  const ownerRepo = repositories.find((r) => r.id === input.ownerRepositoryId);
                  if (ownerRepo) {
                    await handlePersistRepositoryMainOwnerAgent(ownerRepo, created.agentType.trim());
                  } else {
                    await handleUpdateRepositoryMainOwnerAgent(input.ownerRepositoryId, created.agentType.trim());
                  }
                } catch (err) {
                  message.error(`员工已创建，但设置仓库失败：${toUiErrorMessage(err)}`);
                }
              }
              await refreshEmployeeData();
            } finally {
              setEmployeeLoading(false);
            }
          },
          onUpdate: async (input) => {
            setEmployeeLoading(true);
            try {
              await updateEmployee({
                ...input,
                projectIds: input.projectIds,
              });
              await refreshEmployeeData();
            } finally {
              setEmployeeLoading(false);
            }
          },
          onDelete: async (employeeId) => {
            setEmployeeLoading(true);
            try {
              const row = employees.find((e) => e.id === employeeId);
              await deleteEmployee(employeeId);
              const agent = row?.agentType?.trim();
              if (agent && row?.repositoryIds?.length) {
                for (const rid of row.repositoryIds) {
                  const r = repositories.find((x) => x.id === rid);
                  if (r?.mainOwnerAgentName?.trim() === agent) {
                    try {
                      await handlePersistRepositoryMainOwnerAgent(r, null);
                    } catch {
                      /* ignore per-repo clear errors */
                    }
                  }
                }
              }
              setEmployeeConfigPrdVisibleEmployeeIds((prev) => prev.filter((id) => id !== employeeId));
              await refreshEmployeeData();
            } finally {
              setEmployeeLoading(false);
            }
          },
        },
        workflowConfigProps: {
          open: true,
          loading: workflowLoading,
          employees,
          repositoryPath: workflowModalRepositoryPath,
          templates: workflowTemplates,
          projects,
          workflowProjectIds: workflowProjectIdsMap,
          selectableEmployeeIds: selectableWorkflowEmployeeIds,
          onClose: viewMode.back,
          onSaveTemplate: async (input) => {
            setWorkflowLoading(true);
            try {
              const savedTemplate = await saveWorkflowTemplate(input);
              await refreshWorkflowTemplates();
              const linkPid = workflowConfigPrdProjectId?.trim() ?? "";
              if (linkPid) {
                try {
                  await addProjectPrdWorkflow(linkPid, savedTemplate.id);
                } catch (err) {
                  message.error(`模板已保存，但关联到 Workspace 失败：${toUiErrorMessage(err)}`);
                }
              }
              return savedTemplate;
            } finally {
              setWorkflowLoading(false);
            }
          },
          onLoadGraphItem: async (workflowId) => {
            return getWorkflowGraph({ workflowId });
          },
          onSaveGraph: async (input) => {
            const savedGraph = await saveWorkflowGraph({
              workflowId: input.workflowId,
              graph: input.graph,
              status: input.status,
            });
            setWorkflowGraphsByWorkflowId((prev) => ({
              ...prev,
              [input.workflowId]: savedGraph.graph,
            }));
            setWorkflowGraphStatusByWorkflowId((prev) => ({
              ...prev,
              [input.workflowId]: savedGraph.status,
            }));
          },
          onValidateGraph: async (graph) => {
            return validateWorkflowGraph({ graph });
          },
          onDeleteTemplate: async (workflowId) => {
            setWorkflowLoading(true);
            try {
              await deleteWorkflowTemplate(workflowId);
              await refreshWorkflowTemplates();
              setWorkflowGraphsByWorkflowId((prev) => {
                if (!(workflowId in prev)) return prev;
                const next = { ...prev };
                delete next[workflowId];
                return next;
              });
              setWorkflowGraphStatusByWorkflowId((prev) => {
                if (!(workflowId in prev)) return prev;
                const next = { ...prev };
                delete next[workflowId];
                return next;
              });
              setMonitorDrawerTarget((prev) =>
                prev?.type === "team" && prev.workflowId === workflowId ? null : prev,
              );
            } catch (error) {
              const messageText = toUiErrorMessage(error);
              message.error(`删除团队失败：${messageText}`);
            } finally {
              setWorkflowLoading(false);
            }
          },
          initialWorkflowId: workflowConfigInitialWorkflowId,
        },
        mcpHubProps: {
          repositoryPath: authorPanelRepositoryPath,
        },
        skillsHubProps: {
          repositoryPath: authorPanelRepositoryPath,
        },
        assistantsPanelProps: {
          activeProjectId: activeProjectId ?? null,
          activeProjectName: activeProject?.name ?? null,
          activeRepositoryPath:
            activeRepositoryId != null
              ? repositories.find((item) => item.id === activeRepositoryId)?.path ?? null
              : null,
          workflowTemplates,
          onActivateAssistant: activateAssistant,
        },
        automationPanelProps: {
          repositories,
          activeRepositoryId,
          workflowTemplates,
        },
        artifactsPanelProps: {
          repositories,
          activeRepositoryId,
          onOpenRepositoryFile: (repository, relativePath) => {
            openRepositoryFileByEvent({
              repositoryId: repository.id,
              repositoryPath: repository.path,
              relativePath,
              line: null,
            });
          },
        },
        repositoryPath: activeRepository?.path ?? null,
        workflowStudioAction: undefined,
      }}
      sessionsStructureKey={sessionsStructureKey}
      claudeSessionsProps={{
        sessions,
        activeSessionId,
        tabsHydrated,
        onReloadFullDiskTranscript: reloadFullDiskTranscript,
        onLoadMoreTranscriptFromDisk: loadMoreTranscriptFromDisk,
        onCompactSessionHistory: compactSessionHistory,
        onClearSessionHistory: clearSessionHistory,
        omcBatchPipelineActive: Boolean(omcBatchRuntime?.active),
        activeRepository: activeRepository ?? undefined,
        repositories,
        activeRepositoryId,
        workspaceMode,
        activeProject,
        projects,
        activeWorkspaceFocus,
        onSelectRepository: handlePickedActiveRepositoryForCurrentPane,
        onReturnToParentRepository: handleRepositorySelectAndSyncWorkspace,
        onUpdateSessionModel: updateSessionModel,
        onUpdateSessionConnectionKind: updateSessionConnectionKind,
        onUpdateSessionUltracode: updateSessionUltracodeOverride,
        onUpdateSessionCodexReasoningEffort: updateSessionCodexReasoningEffort,
        onUpdateSessionClaudeReasoningEffort: updateSessionClaudeReasoningEffort,
        onUpdateSessionExecutionEngine: updateSessionExecutionEngine,
        onUpdateRepositoryExecutionEngine: handleUpdateRepositoryExecutionEngine,
        onUpdateEmployeeExecutionEngine: handleUpdateEmployeeExecutionEngine,
        codexAvailable,
        cursorAvailable,
        opencodeAvailable,
        qoderAvailable,
        antigravityAvailable,
        deepseekAvailable,
        codebuddyAvailable,
        onOpenExecutionEnvironment: handleOpenExecutionEnvironment,
        onExecuteSession: handleComposerExecuteWithRepositoryMention,
        onResumeSessionFromMonitorDrawer: resumeSessionFromMonitorDrawer,
        onPrepareSessionForMonitorDrawer: ensureSessionForMonitorDrawer,
        onDispatchExecutionEnvironment: handleDispatchExecutionEnvironment,
        onDispatchRepositoryMention: handleDispatchRepositoryMention,
        onDispatchSessionFeedbackLoop: handleDispatchSessionFeedbackLoop,
        onSendMessage: handleSendMessageWithAtMention,
        onCancelSession: cancelSession,
        onCloseSession: handleCloseSession,
        onSwitchSession: jumpToSessionLeavingMcpHub,
        onNewSession: handleManualNewRepositorySession,
        onNewProjectSession: handleManualNewProjectSession,
        onEnsureRepositorySession: (repository) => {
          void ensureRepositoryMainSession(repository);
        },
        onEnsureProjectSession: (project) => {
          void ensureProjectMainSession(project);
        },
        repositoryMainBindings: repositoryMainSessionBindings,
        onAppendSystemMessage: appendSystemMessage,
        onAppendUserMessage: appendUserMessage,
        onNotifyOmcEmployeeDirectBatchTaskDone: notifyOmcEmployeeDirectBatchTaskDone,
        onPrepareFreshOmcEmployeeWorkerForDirectBatch: prepareFreshOmcEmployeeWorkerForDirectBatch,
        onRefreshHistorySessions: handleRefreshHistorySessions,
        onDeleteHistorySession: handleDeleteHistorySession,
        onOpenHistorySessionInInspector: handleOpenHistorySessionInInspector,
        onRestoreHistorySessionAsMain: handleRestoreHistorySessionAsMain,
        onRespondToQuestion: respondToQuestion,
        onDismissQuestion: dismissQuestion,
        onRespondToPermission: respondToPermission,
        onToggleTodo: toggleTodo,
        onRestoreTodosFromTranscript: restoreTodosFromTranscript,
        onRestorePendingPermissionFromTranscript: restorePendingPermissionFromTranscript,
        onClearFollowups: clearFollowups,
        onClearRevertItems: clearRevertItems,
        onSendFollowup: sendFollowup,
        onRestoreRevert: restoreRevert,
        paneCount,
        paneChangeInFlight,
        extraPanes,
        primaryPaneRuntimeOverride,
        onUpdatePaneRuntimeOverride: handleUpdatePaneRuntimeOverride,
        onChangePaneCount: handleChangePaneCount,
        onClosePaneSlot: handleClosePaneSlot,
        onPaneRepositorySelect: handlePaneRepositorySelect,
        onPaneSessionSelect: handlePaneSessionSelect,
        onPaneProjectNewSession: handlePaneProjectNewSession,
        onNewPaneSession: handleNewPaneSession,
        onToggleSidebar: handleToggleSidebar,
        onToggleTerminal: handleToggleTerminal,
        onCollapseTerminal: handleCollapseTerminal,
        onCloseTerminalPanel: handleCloseTerminalPanel,
        onSearch: openFilenameSearchPalette,
        onSearchForRepository: openFilenameSearchPaletteForRepository,
        collapsed,
        rightCollapsed: effectiveRightCollapsed,
        terminalCollapsed,
        terminalPanelMounted,
        onOpenWorkflowConfig: openWorkflowConfigFromSidebar,
        onOpenBuiltinAssistant: openBuiltinAssistant,
        onActivateAssistant: activateAssistant,
        onOpenAssistantsHub: openAssistantTemplates,
        onOpenRepositoryScheduledTasks: scheduledTasksRepository
          ? openActiveScheduledTasksOverlay
          : undefined,
        employees,
        mentionEmployees,
        composerProjectRoleTagOptions,
        composerProjectRepositoryMentionOptions,
        composerHideEmployeesInAtMode,
        workflowTasks,
        taskPendingEmployeesByTaskId,
        workflowTemplates,
        workflowGraphsByWorkflowId,
        workflowGraphStatusByWorkflowId,
        onOpenTaskDetail: handleOpenTaskDetail,
        resolveTaskListOmcInvokeConcurrency,
        onDecideWorkflowTask: handleDecideWorkflowTask,
        onStopSessionConversationTask: handleStopSessionConversationTask,
      }}
      cockpitEmpty={projects.length === 0 && floatingRepositories.length === 0}
      cockpitOnboardingProps={cockpitOnboardingProps}
      workspaceWelcomeFullscreen={workspaceWelcomeFullscreen}
      workspaceWelcomeProps={workspaceWelcomeProps}
      cockpitSurfaceActiveProjectId={activeProjectId ?? null}
      cockpitSurfaceActiveProjectName={activeProject?.name ?? null}
      cockpitSurfaceActiveRepositoryPath={activeRepository?.path ?? null}
      cockpitSurfaceActiveRepositoryName={activeRepository?.name ?? null}
      cockpitSurfaceHasInitialTarget={Boolean(
        assistantInitialTarget?.projectId || assistantInitialTarget?.repositoryId,
      )}
      cockpitSurfaceInitialAssistantId={cockpitSurfaceInitialAssistantId}
      cockpitSurfaceResumeAssistantId={cockpitResumeAssistantId}
      cockpitSurfaceOpenRequestKey={assistantOpenRequestKey}
      scheduledTasksOverlay={scheduledTasksOverlay}
      onCloseScheduledTasksOverlay={closeScheduledTasksOverlay}
      scheduledTasksOverlayWorkflowTemplates={workflowTemplates}
      onCockpitActiveAssistantIdChange={handleCockpitActiveAssistantIdChange}
      onClearCockpitInitialAssistant={handleClearCockpitInitialAssistant}
      commandPaletteProps={commandPaletteProps}
      mcpHubProps={mcpHubProps}
      skillsHubProps={skillsHubProps}
      historyTranscriptDrawerProps={historyTranscriptDrawerProps}
      progressMonitorDrawerProps={progressMonitorDrawerProps}
      onCreateFloatingSession={handleCreateFloatingSession}
    />
    </Suspense>
    <RepositoryRunCommandModalHost repositories={repositories} />
    <MultiRepoWorkspaceModal
      repositories={repositories}
      onPickAndRegisterFolder={multiRepoController.handlePickAndRegisterFolderForModal}
      onWorkspaceSaved={multiRepoController.handleMultiRepoWorkspaceSaved}
    />
    <CodeReviewHost
      defaultRepositoryPath={activeRepository?.path ?? null}
      defaultRepositoryName={activeRepository?.name ?? null}
      defaultExecutionEngine={activeRepository?.executionEngine ?? null}
      onOpenFile={handleOpenCodeReviewFile}
    />
    <CodexApprovalOverlay />
    <CollabUiHost />
    <HarnessEvolutionDrawerHost sessions={sessions} activeSessionId={activeSessionId} />
    </>
  );
}
