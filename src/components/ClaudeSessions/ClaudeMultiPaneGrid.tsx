import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { resolveSessionExecutionEngine } from "../../utils/sessionExecutionEngine";
import { useSidebarSessionPreferences } from "../../stores/sidebarSessionPreferencesStore";
import { filterPaneSessionOptions, buildPaneSessionOptions, type PaneSessionOption } from "../../utils/paneSessionOptions";
import type {
  ClaudeComposerExecuteBubbleOptions,
  ClaudeSession,
  EmployeeItem,
  PendingExecutionTask,
  ProjectItem,
  Repository,
  WorkflowGraph,
  WorkflowTaskItem,
  WorkflowTemplateItem,
  SessionConversationTaskItem,
} from "../../types";
import { Button, Empty, message, Spin, TreeSelect } from "antd";
import { LoadingOutlined } from "@ant-design/icons";
import { buildWorkspaceRepositoryFlatSelectOptions } from "../../utils/workspaceRepositoryTreeSelect";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { ClaudeSessionConnectionKind } from "../../constants/claudeConnection";
import type { SessionExecutionEngine } from "../../types";
import type { RoleTagOption, RepositoryMentionOption } from "../../utils/projectRoleTagOptions";
import { MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX, paneGridDimensions, type PaneCount, type PaneSlot, paneSlotRuntimeOverride } from "../../constants/mainLayoutWidths";
import { paneTerminalWorkspaceId } from "../../constants/terminalWorkspace";
import { markPaneActive, resetActivePaneIndex } from "../../stores/activePaneIndexStore";
import { useInViewActive } from "../../hooks/useInView";
import { useDockSlice } from "../../hooks/useDockSlice";
import { isProjectRootSessionDisplayName } from "../../utils/repositoryMainSessionBinding";
import {
  MULTI_PANE_LAZY_UNMOUNT_MS,
  resolveCompanionMessageListWindow,
  resolveCompanionPaneRenderDecision,
  shouldLazyMountMultiPaneExtraCells,
} from "../../utils/multiPanePerformance";
import { animatePaneGridEntrance } from "../../utils/multiPaneEnterAnimation";
import {
  clampTwoPaneSplitRatio,
  DEFAULT_TWO_PANE_SPLIT_RATIO,
  formatTwoPaneSplitGridTemplateColumnsPx,
  resolveTwoPaneWorkspaceLeftWidthPx,
} from "../../utils/twoPaneSplitRatio";
import { ClaudeSessionChatWithDock } from "./ClaudeSessionChatWithDock";
import { MultiPaneOffscreenRunningPane } from "./MultiPaneOffscreenRunningPane";
import { runPaneCreateTask } from "./paneCreateLoading";
import type { RefreshHistorySessionsScope } from "./ClaudeChat";
import type { PaneAuxLayout, ResolvePaneAuxLayout } from "./paneAuxLayout";
import { IconClosePane, Topbar, type PaneTopbarSharedProps } from "./Topbar";
import { PaneRepositoryPicker } from "./PaneRepositoryPicker";
import { PaneSessionPicker } from "./PaneSessionPicker";
import { buildCenterSwitcherOptions, CenterViewControlContext, useCenterView } from "./claudeChatHelpers";
import { registerPaneCenterViewSetter, syncPaneCenterView, syncPaneCenterViewOptions } from "../../stores/paneCenterViewControlStore";
import { useWorkspaceMemoPanelOpen } from "../../stores/workspaceMemoPanelStore";
import { useWorkspaceQuickActionsPanelOpen } from "../../stores/workspaceQuickActionsPanelStore";
import { useWorkspaceTodosPanelOpen } from "../../stores/workspaceTodosPanelStore";
import {
  closeTerminalCenterPanelOnPane,
  collapseTerminalCenterPanelOnPane,
  openTerminalCenterPanel,
  toggleTerminalCenterPanel,
  useTerminalCenterPanelState,
} from "../../stores/terminalCenterPanelStore";
import { WORKSPACE_MEMO_PANEL_NODE, WORKSPACE_QUICK_ACTIONS_PANEL_NODE, WORKSPACE_TODOS_PANEL_NODE } from "../workspaceAuxPanelNodes";
import type { CenterView } from "./ClaudeChat";
import { PaneFileTreeWidthContext, PaneWorkspace } from "./PaneWorkspace";

const TerminalPanelLazy = lazyWithRetry(() =>
  import("../TerminalPanel").then((module) => ({ default: module.TerminalPanel })),
);

const TWO_PANE_MIN_WIDTH_PX = MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX;

/**
 * 多屏终端必须在 pane cell 内直接订阅 store 并挂载面板。
 * 不能只靠上层 resolvePaneAuxLayout 下发：shell memo 会跳过函数 prop，
 * 导致按钮已亮（cell 订了 store）但 panelBelowMessages 仍是旧值。
 */
function usePaneLocalTerminalPanel(
  paneIndex: number,
  repository: Repository | null | undefined,
): {
  terminalVisible: boolean;
  terminalMounted: boolean;
  terminalPanel: ReactNode | null;
} {
  const terminalCenter = useTerminalCenterPanelState();
  const terminalVisible = terminalCenter.visiblePaneIndexes.includes(paneIndex);
  const terminalMounted = terminalCenter.mountedPaneIndexes.includes(paneIndex);
  const repoPath = repository?.path;
  const repoName = repository?.name;
  const repoBranch = repository?.branch;
  // 必须在 mounted（含收起保活）时保留面板节点：打开文件会 collapse 终端，
  // 若此处因 !visible 返回 null，Segmented「终端」仍可选（hasTerminal 看 mounted），
  // ClaudeChat 会把 messages/files/terminal 三栏全隐 → 中栏白屏。
  const terminalPanel = useMemo(() => {
    if (!terminalMounted || !repoPath || !repoName) return null;
    return (
      <Suspense
        fallback={
          terminalVisible ? (
            <div
              className="app-claude-sessions-terminal-lazy-fallback"
              role="status"
              aria-label="终端加载中"
            >
              <Spin size="small" />
            </div>
          ) : null
        }
      >
        <TerminalPanelLazy
          workspaceId={paneTerminalWorkspaceId(paneIndex)}
          repositoryPath={repoPath}
          repositoryName={repoName}
          branch={repoBranch}
          dirty={false}
          collapsed={!terminalVisible}
          layout="center"
          onCollapse={() => collapseTerminalCenterPanelOnPane(paneIndex)}
          onClose={() => closeTerminalCenterPanelOnPane(paneIndex)}
        />
      </Suspense>
    );
  }, [paneIndex, repoBranch, repoName, repoPath, terminalMounted, terminalVisible]);
  return { terminalVisible, terminalMounted, terminalPanel };
}

interface PaneRepoTreeNode {
  title: string;
  value: string;
  selectable: boolean;
  nodeType: "project" | "repo" | "group";
  projectId?: string;
  projectRootPath?: string;
  repositoryId?: number;
  children?: PaneRepoTreeNode[];
}

/** 为 extra pane 仓库解析其所属 project：优先与主会话一致的 preferred project，
 *  否则取第一个包含该仓库的 project。使顶栏 project scope 快捷操作在 extra pane
 *  也能正确加载（与 primary pane 行为一致）。 */
function resolveProjectForRepository(
  projects: ReadonlyArray<ProjectItem>,
  repositoryId: number | null | undefined,
  preferred: ProjectItem | null | undefined,
): ProjectItem | null {
  if (repositoryId == null) return preferred ?? null;
  if (preferred && preferred.repositoryIds.includes(repositoryId)) {
    return preferred;
  }
  for (const project of projects) {
    if (project.repositoryIds.includes(repositoryId)) {
      return project;
    }
  }
  return null;
}

function IconNewSession() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <path d="M12 8v8M8 12h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/** 多屏额外窗格在离屏/懒挂载态的「关闭本屏」悬浮入口；正常渲染态由顶栏内联按钮承载。 */
function PaneCornerCloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      className="app-topbar-btn app-claude-sessions__pane-corner-close"
      aria-label="关闭本屏（移除该并行窗格）"
      title="关闭本屏（移除该并行窗格）"
      onClick={onClose}
    >
      <IconClosePane />
    </button>
  );
}

interface SessionEmptyStateProps {
  title: string;
  hint: string;
  primaryAction?: {
    label: string;
    onClick: () => void;
    loading?: boolean;
    disabled?: boolean;
  };
  extraContent?: ReactNode;
}

function SessionEmptyState({ title, hint, primaryAction, extraContent }: SessionEmptyStateProps) {
  return (
    <div className="app-claude-session-empty">
      <Empty
        className="app-claude-session-empty__content"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <span className="app-claude-session-empty__copy">
            <span className="app-claude-session-empty__title">{title}</span>
            <span className="app-claude-session-empty__hint">{hint}</span>
          </span>
        }
      >
        {extraContent}
        {primaryAction ? (
          <div className="app-claude-session-empty__actions">
            <Button
              type="primary"
              onClick={primaryAction.onClick}
              loading={primaryAction.loading}
              disabled={primaryAction.disabled}
            >
              {primaryAction.label}
            </Button>
          </div>
        ) : null}
      </Empty>
    </div>
  );
}

/** 多屏各窗格共享的 ClaudeChat  props（不含 session 绑定字段）。 */
export interface MultiPaneSharedChatProps {
  sessions: ClaudeSession[];
  allSessionsForHistory: ClaudeSession[];
  repositories?: Repository[];
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: import("../../utils/workspaceMode").WorkspaceFocus;
  activeRepositoryId?: number | null;
  workspaceMode?: import("../../utils/workspaceMode").WorkspaceMode;
  onSwitchSession: (sessionId: string, options?: { collapseSessionNotificationPanel?: boolean }) => void;
  onSend: (prompt: string) => void;
  onExecute: (
    sessionId: string,
    prompt: string,
    dispatchTarget?: Pick<PendingExecutionTask, "targetType" | "targetEmployeeName" | "targetWorkflowId" | "targetWorkflowName">,
    executeOptions?: ClaudeComposerExecuteBubbleOptions,
  ) => boolean | void | Promise<boolean | void>;
  onDispatchExecutionEnvironment?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    requirementId?: string;
    requirementRepositoryId?: string | null;
  }) => void | Promise<void>;
  onDispatchRepositoryMention?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    defaultInstructionApplied?: string;
  }) => boolean;
  onUpdateSessionModel: (
    sessionId: string,
    model: string,
    opts?: { persistDefault?: boolean },
  ) => void;
  onUpdateSessionConnectionKind: (sessionId: string, kind: ClaudeSessionConnectionKind) => void | Promise<void>;
  /** Per-session ultracode setter；多屏下每屏各自 toggle 自己的标签。 */
  onUpdateSessionUltracode?: (sessionId: string, next: boolean | null) => void;
  onUpdateSessionCodexReasoningEffort?: (sessionId: string, effort: string) => void;
  onUpdateSessionClaudeReasoningEffort?: (sessionId: string, effort: string) => void;
  onUpdateSessionExecutionEngine?: (
    sessionId: string,
    engine: SessionExecutionEngine,
  ) => void | Promise<void>;
  onUpdateRepositoryExecutionEngine?: (
    repositoryId: number,
    engine: SessionExecutionEngine,
  ) => void | Promise<void>;
  onUpdateEmployeeExecutionEngine?: (
    employeeId: string,
    engine: SessionExecutionEngine,
  ) => void | Promise<void>;
  codexAvailable: boolean;
  cursorAvailable: boolean;
  opencodeAvailable: boolean;
  qoderAvailable: boolean;
  antigravityAvailable: boolean;
  deepseekAvailable: boolean;
  codebuddyAvailable: boolean;
  onOpenExecutionEnvironment?: () => void;
  onCancelSession: (sessionId: string, opts?: { retractLastUserTurn?: boolean }) => void;
  onRespondToQuestion: (sessionId: string, answers: string[], customAnswer?: string) => void;
  onDismissQuestion: (sessionId: string) => void;
  onRespondToPermission: (sessionId: string, response: "allow_once" | "allow_always" | "deny") => void;
  onToggleTodo: (sessionId: string, todoId: string) => void;
  onRestoreTodosFromTranscript: (sessionId: string) => void;
  onRestorePendingPermissionFromTranscript: (sessionId: string) => void;
  onClearFollowups: (sessionId: string) => void;
  onClearRevertItems: (sessionId: string) => void;
  onSendFollowup: (sessionId: string, id: string) => void;
  onRestoreRevert: (sessionId: string, itemId: string) => void | Promise<void>;
  onOpenWorkflowConfig?: () => void;
  onOpenBuiltinAssistant?: (assistantId: string) => void;
  onActivateAssistant?: (assistant: import("../../types/assistant").AssistantEntry) => void | Promise<void>;
  onOpenAssistantsHub?: () => void;
  onOpenRepositoryScheduledTasks?: () => void;
  employees: EmployeeItem[];
  mentionEmployees: EmployeeItem[];
  composerProjectRoleTagOptions: ReadonlyArray<RoleTagOption>;
  composerProjectRepositoryMentionOptions: ReadonlyArray<RepositoryMentionOption>;
  composerHideEmployeesInAtMode: boolean;
  taskPendingEmployeesByTaskId: Record<string, Array<{ employeeId: string; name: string }>>;
  workflowTemplates: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId: Record<string, WorkflowGraph>;
  workflowGraphStatusByWorkflowId: Record<string, string>;
  onOpenTaskDetail?: (taskId: string) => void;
  hideMessages: boolean;
  hideSessionTools: boolean;
  resolveTaskListOmcInvokeConcurrency?: (session: ClaudeSession) => {
    concurrencyScopeKey: string;
    concurrencyLimit: number;
  } | null;
  repositoryMainBindings: Record<string, string>;
  onAppendSystemMessage?: (sessionId: string, text: string) => void;
  onAppendUserMessage?: (sessionId: string, text: string) => void;
  onNotifyOmcEmployeeDirectBatchTaskDone?: (input: {
    repositoryPath: string;
    repositoryDisplayName: string;
    employeeMessage: string;
  }) => void;
  onPrepareFreshOmcEmployeeWorkerForDirectBatch?: (input: {
    repositoryPath: string;
    repositoryDisplayName: string;
  }) => void | Promise<void>;
  onRefreshHistorySessions?: (scope: RefreshHistorySessionsScope) => void | Promise<void>;
  onDeleteHistorySession?: (sessionId: string) => Promise<void>;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
  onRestoreHistorySessionAsMain?: (sessionId: string) => void | Promise<void>;
  omcBatchPipelineActive: boolean;
  onReloadFullDiskTranscript?: (sessionId: string) => void | Promise<void>;
  onLoadMoreTranscriptFromDisk?: (sessionId: string) => void | Promise<void>;
  onCompactSessionHistory?: (sessionId: string) => void | Promise<void>;
  onClearSessionHistory?: (sessionId: string) => void | Promise<void>;
  onStopSessionConversationTask?: (item: SessionConversationTaskItem) => void;
  paneCount: PaneCount;
  primaryPaneRuntimeOverride?: import("../../types/paneRuntimeOverride").PaneRuntimeOverride | null;
  onUpdatePaneRuntimeOverride?: (
    paneIndex: number,
    patch: Partial<import("../../types/paneRuntimeOverride").PaneRuntimeOverride>,
  ) => void;
  /** 多屏下每个 pane 顶栏共享的回调与状态（窗口级 + 会话级 + per-pane 搜索入口）。
   *  primary pane 展开后补全主会话仓库；extra pane 展开后将窗口级回调置 undefined。
   *  可选：非多屏路径（如仓库侧会话面板复用本类型）不提供，ClaudeMultiPaneGrid 渲染时判空。 */
  paneTopbarShared?: PaneTopbarSharedProps;
}

interface MultiPanePrimaryPaneProps {
  session: ClaudeSession;
  activeSessionId: string;
  activeRepository: Repository;
  workflowTasks: WorkflowTaskItem[];
  shared: MultiPaneSharedChatProps;
  /** 直接传入：shared 为稳定 ref 原地更新，memo 不能靠 shared.paneTopbarShared 感知 collapsed / extraPanes 变化。 */
  paneTopbarShared?: PaneTopbarSharedProps;
  /** 直接传入：shared 为稳定 ref 原地更新，memo 不能靠 shared.paneCount 感知变化。 */
  paneCount: PaneCount;
  /**
   * 直接传入：shared 原地 Object.assign，memo 比较 shared.primaryPaneRuntimeOverride
   * 时 prev/next 已是同一引用上的新值，恒相等，导致切换执行环境 UI 不刷新。
   */
  primaryPaneRuntimeOverride?: import("../../types/paneRuntimeOverride").PaneRuntimeOverride | null;
  initialNotificationPanelCollapsed: boolean;
  creatingNewSession: boolean;
  onCreateNewSession: (repository?: Repository) => void;
  paneAuxLayout: PaneAuxLayout;
}

const MultiPanePrimaryPane = memo(function MultiPanePrimaryPane({
  session,
  activeSessionId,
  activeRepository,
  workflowTasks,
  shared,
  paneTopbarShared,
  paneCount,
  primaryPaneRuntimeOverride = null,
  initialNotificationPanelCollapsed,
  onCreateNewSession,
  creatingNewSession,
  paneAuxLayout,
}: MultiPanePrimaryPaneProps) {
  const sessionId = session.id;
  const onSessionModelChange = useCallback(
    (model: string, opts?: { persistDefault?: boolean }) =>
      shared.onUpdateSessionModel(sessionId, model, opts),
    [shared, sessionId],
  );
  const onSessionConnectionKindChange = useCallback(
    (kind: ClaudeSessionConnectionKind) => void shared.onUpdateSessionConnectionKind(sessionId, kind),
    [shared, sessionId],
  );
  const onCancel = useCallback(
    (opts?: { retractLastUserTurn?: boolean }) => shared.onCancelSession(sessionId, opts),
    [shared, sessionId],
  );
  const onRespondToPermission = useCallback(
    (response: "allow_once" | "allow_always" | "deny") => shared.onRespondToPermission(sessionId, response),
    [shared, sessionId],
  );

  const memoOpen = useWorkspaceMemoPanelOpen();
  const quickActionsOpen = useWorkspaceQuickActionsPanelOpen();
  const todosOpen = useWorkspaceTodosPanelOpen();
  const { terminalVisible, terminalMounted, terminalPanel } = usePaneLocalTerminalPanel(
    0,
    activeRepository,
  );
  // 文件 / 需求 / 快捷操作 / 待办 / terminal：各自独立 slot，DOM 可并存，由 centerView 互斥显隐。
  const panelBelowMessages = paneAuxLayout.panelBelowMessages;
  const panelBelowRequirements =
    paneAuxLayout.panelBelowRequirements ?? (memoOpen ? WORKSPACE_MEMO_PANEL_NODE : undefined);
  const panelBelowQuickActions =
    paneAuxLayout.panelBelowQuickActions ??
    (quickActionsOpen ? WORKSPACE_QUICK_ACTIONS_PANEL_NODE : undefined);
  const panelBelowTodos =
    paneAuxLayout.panelBelowTodos ?? (todosOpen ? WORKSPACE_TODOS_PANEL_NODE : undefined);
  // 用 terminalMounted 布尔值作为 useCenterView 的信号（避免 ReactNode identity 变化触发自动切换），
  // 用 terminalPanel（实际终端面板）作为渲染内容（替代 sentinel 隐藏 div）。
  const {
    centerView,
    setCenterView,
    requestCenterView,
    visible: centerSwitcherVisible,
  } = useCenterView(
    {
      hasFiles: Boolean(panelBelowMessages),
      hasRequirements: Boolean(panelBelowRequirements),
      hasQuickActions: Boolean(panelBelowQuickActions),
      hasTodos: Boolean(panelBelowTodos),
      hasTerminal: terminalMounted,
    },
    paneAuxLayout.hideMessages,
  );
  const centerSwitcherOptions = useMemo(
    () =>
      buildCenterSwitcherOptions({
        hasFiles: Boolean(panelBelowMessages),
        hasRequirements: Boolean(panelBelowRequirements),
        hasQuickActions: Boolean(panelBelowQuickActions),
        hasTodos: Boolean(panelBelowTodos),
        hasTerminal: terminalMounted,
      }),
    [panelBelowMessages, panelBelowRequirements, panelBelowQuickActions, panelBelowTodos, terminalMounted],
  );
  // useMemo 稳定引用：否则每次 grid 重渲都新建数组，Topbar 的 memo(topbarPropsEqual) 对
  // 数组做 Object.is 比较恒 false，memo 永不命中、每个 pane 重渲都整棵重渲 Topbar chrome。
  const handleCenterViewChange = useCallback(
    (view: CenterView) => {
      // 打开文件会 collapse 终端；Segmented 切回「终端」时必须先恢复可见，
      // 否则 panel 虽保活但 collapsed=true，画面仍空白。
      if (view === "terminal") {
        openTerminalCenterPanel(0);
      }
      setCenterView(view);
    },
    [setCenterView],
  );
  const handleToggleTerminalOnPrimary = useCallback(() => {
    markPaneActive(0);
    toggleTerminalCenterPanel(0);
  }, []);

  // 把 pane 0 的 requestCenterView 注册到跨层控制通道，供打开文件时切到「文件」视图。
  useEffect(() => {
    registerPaneCenterViewSetter(0, requestCenterView, handleCenterViewChange);
    return () => registerPaneCenterViewSetter(0, null);
  }, [requestCenterView, handleCenterViewChange]);

  useEffect(() => {
    syncPaneCenterView(0, centerView);
  }, [centerView]);

  // 同步顶栏切换器 tab 顺序，供 ⌃Tab / ⌥` 一键循环切换。
  useEffect(() => {
    syncPaneCenterViewOptions(0, centerSwitcherOptions.map((option) => option.value));
  }, [centerSwitcherOptions]);

  return (
    <PaneWorkspace
      paneIndex={0}
      repositoryPath={session.repositoryPath?.trim() || activeRepository.path}
      repositoryName={activeRepository.name}
    >
      {() => <>
      {(paneTopbarShared ?? shared.paneTopbarShared) ? (
        <Topbar
          {...(paneTopbarShared ?? shared.paneTopbarShared)}
          onToggleFileTree={undefined}
          activeRepository={activeRepository}
          activeSessionRepositoryPath={session.repositoryPath?.trim() || activeRepository.path}
          paneIndex={0}
          repositories={shared.repositories}
          activeProject={shared.activeProject ?? null}
          activeWorkspaceFocus={shared.activeWorkspaceFocus ?? "repository"}
          mainSessionForDataLink={session}
          executionEngine={primaryPaneRuntimeOverride?.executionEngine ?? resolveSessionExecutionEngine(session, shared.repositories ?? [], shared.employees, activeRepository)}
          onSessionInsightsAiAnalysis={async prompt => { await shared.onExecute(session.id, prompt); }}
          onSearch={() => shared.paneTopbarShared?.onSearchForRepository?.(activeRepository.path)}
          onToggleTerminal={handleToggleTerminalOnPrimary}
          terminalPanelMounted={terminalMounted}
          terminalCollapsed={!terminalVisible}
          centerView={centerView}
          onCenterViewChange={handleCenterViewChange}
          centerSwitcherVisible={centerSwitcherVisible}
          centerSwitcherOptions={centerSwitcherOptions}
        />
      ) : null}
      <CenterViewControlContext.Provider value={requestCenterView}>
      {/* 与单屏路径对齐：不设 key={sessionId}，靠 ClaudeChat 内部 [session.id] reset effect 复位
          通知瞬态量，避免切主会话整树 remount 让运行面板/git panel/feature panel 闪一下。 */}
      <ClaudeSessionChatWithDock
        session={session}
        activeSessionId={activeSessionId}
        sessions={shared.sessions}
        allSessionsForHistory={shared.allSessionsForHistory}
        repositories={shared.repositories}
        activeRepository={activeRepository}
        activeProject={shared.activeProject}
        activeWorkspaceFocus={shared.activeWorkspaceFocus}
        activeRepositoryId={shared.activeRepositoryId}
        workspaceMode={shared.workspaceMode}
        initialNotificationPanelCollapsed={initialNotificationPanelCollapsed}
        onSwitchSession={shared.onSwitchSession}
        creatingNewSession={creatingNewSession}
        onCreateNewSession={onCreateNewSession}
        onOpenBuiltinAssistant={shared.onOpenBuiltinAssistant}
        onActivateAssistant={shared.onActivateAssistant}
        onOpenAssistantsHub={shared.onOpenAssistantsHub}
        onOpenRepositoryScheduledTasks={shared.onOpenRepositoryScheduledTasks}
        onSend={shared.onSend}
        onExecute={shared.onExecute}
        onDispatchExecutionEnvironment={shared.onDispatchExecutionEnvironment}
        onDispatchRepositoryMention={shared.onDispatchRepositoryMention}
        onSessionModelChange={onSessionModelChange}
        onSessionConnectionKindChange={onSessionConnectionKindChange}
        onUpdateSessionUltracode={shared.onUpdateSessionUltracode}
        onUpdateSessionCodexReasoningEffort={shared.onUpdateSessionCodexReasoningEffort}
        onUpdateSessionClaudeReasoningEffort={shared.onUpdateSessionClaudeReasoningEffort}
        onUpdateSessionExecutionEngine={shared.onUpdateSessionExecutionEngine}
        onUpdateRepositoryExecutionEngine={shared.onUpdateRepositoryExecutionEngine}
        onUpdateEmployeeExecutionEngine={shared.onUpdateEmployeeExecutionEngine}
        codexAvailable={shared.codexAvailable}
        cursorAvailable={shared.cursorAvailable}
        opencodeAvailable={shared.opencodeAvailable}
        qoderAvailable={shared.qoderAvailable}
        antigravityAvailable={shared.antigravityAvailable}
        deepseekAvailable={shared.deepseekAvailable}
        codebuddyAvailable={shared.codebuddyAvailable}
        onOpenExecutionEnvironment={shared.onOpenExecutionEnvironment}
        onCancel={onCancel}
        onCancelSessionById={shared.onCancelSession}
        respondQuestionAt={shared.onRespondToQuestion}
        dismissQuestionAt={shared.onDismissQuestion}
        onRespondToPermission={onRespondToPermission}
        onToggleTodo={(todoId) => shared.onToggleTodo(sessionId, todoId)}
        onRestoreTodosFromTranscript={() => shared.onRestoreTodosFromTranscript(sessionId)}
        onRestorePendingPermissionFromTranscript={() =>
          shared.onRestorePendingPermissionFromTranscript(sessionId)
        }
        onClearFollowups={() => shared.onClearFollowups(sessionId)}
        onClearRevertItems={() => shared.onClearRevertItems(sessionId)}
        onSendFollowup={(id) => shared.onSendFollowup(sessionId, id)}
        onRestoreRevert={(id) => shared.onRestoreRevert(sessionId, id)}
        onRespondToPermissionAt={shared.onRespondToPermission}
        onToggleTodoAt={shared.onToggleTodo}
        onClearFollowupsAt={shared.onClearFollowups}
        onClearRevertItemsAt={shared.onClearRevertItems}
        onSendFollowupAt={shared.onSendFollowup}
        onRestoreRevertAt={shared.onRestoreRevert}
        onOpenWorkflowConfig={shared.onOpenWorkflowConfig}
        employees={shared.employees}
        mentionEmployees={shared.mentionEmployees}
        projectRoleTagOptions={shared.composerProjectRoleTagOptions}
        projectRepositoryMentionOptions={shared.composerProjectRepositoryMentionOptions}
        hideEmployeesInAtMode={shared.composerHideEmployeesInAtMode}
        workflowTasks={workflowTasks}
        taskPendingEmployeesByTaskId={shared.taskPendingEmployeesByTaskId}
        workflowTemplates={shared.workflowTemplates}
        workflowGraphsByWorkflowId={shared.workflowGraphsByWorkflowId}
        workflowGraphStatusByWorkflowId={shared.workflowGraphStatusByWorkflowId}
            onOpenTaskDetail={shared.onOpenTaskDetail}
            panelBelowMessages={panelBelowMessages}
            panelBelowRequirements={panelBelowRequirements}
            panelBelowQuickActions={panelBelowQuickActions}
            panelBelowTodos={panelBelowTodos}
            panelBelowTerminal={terminalPanel}
            hideMessages={paneAuxLayout.hideMessages}
            hideSessionTools={paneAuxLayout.hideSessionTools}
            centerView={centerView}
            onCenterViewChange={handleCenterViewChange}
            enableSessionNotificationFeed={false}
        resolveTaskListOmcInvokeConcurrency={shared.resolveTaskListOmcInvokeConcurrency}
        repositoryMainBindings={shared.repositoryMainBindings}
        onAppendSystemMessage={shared.onAppendSystemMessage}
        onAppendUserMessage={shared.onAppendUserMessage}
        onNotifyOmcEmployeeDirectBatchTaskDone={shared.onNotifyOmcEmployeeDirectBatchTaskDone}
        onPrepareFreshOmcEmployeeWorkerForDirectBatch={shared.onPrepareFreshOmcEmployeeWorkerForDirectBatch}
        onRefreshHistorySessions={shared.onRefreshHistorySessions}
        onDeleteHistorySession={shared.onDeleteHistorySession}
        onOpenHistorySessionInInspector={shared.onOpenHistorySessionInInspector}
        onStopSessionConversationTask={shared.onStopSessionConversationTask}
        onRestoreHistorySessionAsMain={shared.onRestoreHistorySessionAsMain}
        omcBatchPipelineActive={shared.omcBatchPipelineActive}
        onReloadFullDiskTranscript={shared.onReloadFullDiskTranscript}
        onLoadMoreTranscriptFromDisk={shared.onLoadMoreTranscriptFromDisk}
        onCompactSessionHistory={shared.onCompactSessionHistory}
        onClearSessionHistory={shared.onClearSessionHistory}
        paneIndex={0}
        paneCount={paneCount}
        paneRuntimeOverride={primaryPaneRuntimeOverride}
        onUpdatePaneRuntimeOverride={shared.onUpdatePaneRuntimeOverride}
        onToggleTerminal={handleToggleTerminalOnPrimary}
        onOpenSearch={
          shared.paneTopbarShared?.onSearchForRepository
            ? () => shared.paneTopbarShared?.onSearchForRepository?.(activeRepository.path)
            : shared.paneTopbarShared?.onSearch
        }
      />
      </CenterViewControlContext.Provider>
      </>}
    </PaneWorkspace>
  );
}, (prev, next) =>
  prev.session === next.session &&
  prev.activeRepository.id === next.activeRepository.id &&
  prev.workflowTasks === next.workflowTasks &&
  prev.initialNotificationPanelCollapsed === next.initialNotificationPanelCollapsed &&
  prev.onCreateNewSession === next.onCreateNewSession &&
  prev.creatingNewSession === next.creatingNewSession &&
  // resolveLayout 每次 grid 重渲都新建 paneAuxLayout 对象，身份比较恒 false 会击穿 memo；
  // 与 MultiPaneExtraPaneCell 对齐改为逐字段比较。
  prev.paneAuxLayout.panelBelowMessages === next.paneAuxLayout.panelBelowMessages &&
  prev.paneAuxLayout.panelBelowRequirements === next.paneAuxLayout.panelBelowRequirements &&
  prev.paneAuxLayout.panelBelowQuickActions === next.paneAuxLayout.panelBelowQuickActions &&
  prev.paneAuxLayout.panelBelowTodos === next.paneAuxLayout.panelBelowTodos &&
  prev.paneAuxLayout.hideMessages === next.paneAuxLayout.hideMessages &&
  prev.paneAuxLayout.hideSessionTools === next.paneAuxLayout.hideSessionTools &&
  prev.paneCount === next.paneCount &&
  prev.paneTopbarShared === next.paneTopbarShared &&
  // 必须用直接 prop：shared 原地 mutate 后 shared.primaryPaneRuntimeOverride 的 prev/next 恒相等。
  prev.primaryPaneRuntimeOverride === next.primaryPaneRuntimeOverride &&
  prev.shared.onUpdatePaneRuntimeOverride === next.shared.onUpdatePaneRuntimeOverride &&
  prev.shared === next.shared,
);

interface MultiPaneExtraPaneCellProps {
  slot: PaneSlot;
  paneIdx: number;
  paneCount: PaneCount;
  activeSessionId: string;
  paneSession: ClaudeSession | null;
  paneRepo: Repository | null;
  activeRepository: Repository;
  workflowTasks: WorkflowTaskItem[];
  shared: MultiPaneSharedChatProps;
  initialNotificationPanelCollapsed: boolean;
  isCreating: boolean;
  pickerOpen: boolean;
  sessionOptions: PaneSessionOption[];
  projects: ProjectItem[];
  paneRepoTreeData: PaneRepoTreeNode[];
  projectsById: Map<string, ProjectItem>;
  onCreatePaneSession: (paneIdx: number, repository?: Repository) => void;
  onPickerOpenChange: (paneIdx: number, open: boolean) => void;
  setCreatingPaneSlots: Dispatch<SetStateAction<Record<number, boolean>>>;
  onPaneSessionSelect?: (slotIndex: number, sessionId: string) => void;
  onPaneRepositorySelect?: (slotIndex: number, repositoryId: number) => void | Promise<void>;
  onPaneProjectNewSession?: (
    slotIndex: number,
    projectId: string,
    projects: ProjectItem[],
    options?: { rootPath?: string | null; projectName?: string | null },
  ) => void | Promise<void>;
  onNewPaneSession?: (slotIndex: number, repository: Repository) => void | Promise<void>;
  /** 关闭本窗格（slotIndex 为 extraPanes 下标）。 */
  onClosePaneSlot?: (slotIndex: number) => void | Promise<boolean>;
  paneAuxLayout: PaneAuxLayout;
}

const MultiPaneExtraPaneCell = memo(
  function MultiPaneExtraPaneCell({
    slot,
    paneIdx,
    paneCount,
    activeSessionId,
    paneSession,
    paneRepo,
    activeRepository,
    workflowTasks,
    shared,
    initialNotificationPanelCollapsed,
    isCreating,
    pickerOpen,
    sessionOptions,
    projects,
    paneRepoTreeData,
    projectsById,
    onCreatePaneSession,
    onPickerOpenChange,
    setCreatingPaneSlots,
    onPaneSessionSelect,
    onPaneRepositorySelect,
    onPaneProjectNewSession,
    onNewPaneSession,
    onClosePaneSlot,
    paneAuxLayout,
  }: MultiPaneExtraPaneCellProps) {
    const resolvedRepo = paneRepo ?? activeRepository;
    const lazyEnabled = shouldLazyMountMultiPaneExtraCells(paneCount);
    const mustStayMounted =
      paneSession?.status === "running" || paneSession?.status === "connecting";
    const offscreenDock = useDockSlice(lazyEnabled && paneSession ? paneSession.id : null);
    const isActivePane = paneSession?.id === activeSessionId;
    const [paneRef, inView] = useInViewActive(
      "80px",
      lazyEnabled && Boolean(paneSession),
      null,
      lazyEnabled ? { enterDebounceMs: 150, leaveDebounceMs: 2400 } : undefined,
    );
    const wasEverInViewRef = useRef(false);
    if (inView) {
      wasEverInViewRef.current = true;
    }
    const setPaneDivRef = useCallback(
      (node: HTMLDivElement | null) => {
        if (typeof paneRef === "function") {
          paneRef(node);
        }
      },
      [paneRef],
    );
    const [mounted, setMounted] = useState(() => !lazyEnabled);

    useEffect(() => {
      if (!lazyEnabled) {
        setMounted(true);
        return;
      }
      if (inView || mustStayMounted || wasEverInViewRef.current) {
        setMounted(true);
        return;
      }
      const timer = window.setTimeout(() => setMounted(false), MULTI_PANE_LAZY_UNMOUNT_MS);
      return () => window.clearTimeout(timer);
    }, [inView, lazyEnabled, mustStayMounted]);

    // 关键不变量：在屏窗格永远渲染完整 ClaudeChat（消息列表 + 输入框），
    // 仅离屏且运行中的窗格才降级为精简壳 / 推迟重型子树。
    const { useOffscreenRunningShell, deferHeavySubtree } = resolveCompanionPaneRenderDecision({
      paneCount,
      hasSession: Boolean(paneSession),
      isRunning: Boolean(mustStayMounted),
      isActivePane,
      inView,
      mounted,
      hasQuestionRequest: Boolean(offscreenDock.questionRequest),
    });
    const hidePaneMessages = paneAuxLayout.hideMessages || deferHeavySubtree;
    const absolutePaneIndex = paneIdx + 1;
    const { terminalVisible, terminalMounted, terminalPanel } = usePaneLocalTerminalPanel(
      absolutePaneIndex,
      resolvedRepo,
    );
    // 文件 / 终端独立 slot；需求/快捷操作/待办仅挂 pane 0，extra pane 不展示。
    const panelBelowMessages = paneAuxLayout.panelBelowMessages;
    const {
      centerView,
      setCenterView,
      requestCenterView,
      visible: centerSwitcherVisible,
    } = useCenterView(
      {
        hasFiles: Boolean(panelBelowMessages),
        hasRequirements: false,
        hasQuickActions: false,
        hasTodos: false,
        hasTerminal: terminalMounted,
      },
      hidePaneMessages,
    );
    const centerSwitcherOptions = useMemo(
      () =>
        buildCenterSwitcherOptions({
          hasFiles: Boolean(panelBelowMessages),
          hasRequirements: false,
          hasQuickActions: false,
          hasTodos: false,
          hasTerminal: terminalMounted,
        }),
      [panelBelowMessages, terminalMounted],
    );
    // useMemo 稳定引用：让 pane 级 Topbar 的 memo 恢复命中（数组 Object.is 恒 false 会击穿）。
    const handleCenterViewChange = useCallback(
      (view: CenterView) => {
        if (view === "terminal") {
          openTerminalCenterPanel(absolutePaneIndex);
        }
        setCenterView(view);
      },
      [absolutePaneIndex, setCenterView],
    );
    const handleToggleTerminalOnPane = useCallback(() => {
      markPaneActive(absolutePaneIndex);
      toggleTerminalCenterPanel(absolutePaneIndex);
    }, [absolutePaneIndex]);
    /** 关闭本 extra pane：各态统一走右上角悬浮按钮。 */
    const handleClosePane = useCallback(() => {
      if (!onClosePaneSlot) return;
      void onClosePaneSlot(paneIdx);
    }, [onClosePaneSlot, paneIdx]);
    const paneCloseButton =
      onClosePaneSlot != null ? <PaneCornerCloseButton onClose={handleClosePane} /> : null;

    // 把本 extra pane 的 requestCenterView 注册到跨层控制通道，供打开文件时切到「文件」视图。
    // 必须用绝对 pane 索引（slot 0 → pane 1），与 PaneEditorHost / markPaneActive 对齐。
    useEffect(() => {
      registerPaneCenterViewSetter(absolutePaneIndex, requestCenterView, handleCenterViewChange);
      return () => registerPaneCenterViewSetter(absolutePaneIndex, null);
    }, [absolutePaneIndex, requestCenterView, handleCenterViewChange]);

    useEffect(() => {
      syncPaneCenterView(absolutePaneIndex, centerView);
    }, [absolutePaneIndex, centerView]);

    // 同步顶栏切换器 tab 顺序，供 ⌃Tab / ⌥` 一键循环切换。
    useEffect(() => {
      syncPaneCenterViewOptions(absolutePaneIndex, centerSwitcherOptions.map((option) => option.value));
    }, [absolutePaneIndex, centerSwitcherOptions]);
    const companionMessageListWindow = useMemo(
      () => resolveCompanionMessageListWindow(paneCount),
      [paneCount],
    );

    // extra pane 顶栏 project scope 快捷操作需要该仓库所属 project；优先与主会话一致
    // 的 shared.activeProject（若该仓为其成员），否则取第一个包含该仓库的 project。
    const paneProject = useMemo(
      () => resolveProjectForRepository(projects, resolvedRepo?.id, shared.activeProject ?? null),
      [projects, resolvedRepo?.id, shared.activeProject],
    );

    const dualPaneRepositoryPicker = useMemo(() => {
      if (!paneSession || !onPaneRepositorySelect || !resolvedRepo) return undefined;
      const sessionPath = (paneSession.repositoryPath ?? "").trim();
      let valueKey = `repo:${resolvedRepo.id}`;
      if (isProjectRootSessionDisplayName(paneSession.repositoryName ?? "")) {
        const byPath = projects.find((project) => (project.rootPath ?? "").trim() === sessionPath);
        if (byPath) valueKey = `project:${byPath.id}`;
        else {
          const byName = projects.find(
            (project) => (paneSession.repositoryName ?? "").trim() === `Project: ${project.name}`,
          );
          if (byName) valueKey = `project:${byName.id}`;
        }
      }
      return {
        repositories: shared.repositories ?? [],
        projects,
        valueKey,
        onSelectRepositoryId: (id: number) => {
          void onPaneRepositorySelect(paneIdx, id);
        },
        onSelectProjectId: onPaneProjectNewSession
          ? (projectId: string) => {
              void onPaneProjectNewSession(paneIdx, projectId, projects);
            }
          : undefined,
      };
    }, [onPaneProjectNewSession, onPaneRepositorySelect, paneIdx, paneSession, projects, resolvedRepo, shared.repositories]);

    const filteredSessionOptions = useMemo(
      () =>
        filterPaneSessionOptions(
          sessionOptions,
          paneSession?.repositoryPath?.trim() || resolvedRepo.path,
        ).map((option) => ({ ...option, disabled: option.disabled && option.value !== paneSession?.id })),
      [paneSession?.id, paneSession?.repositoryPath, resolvedRepo.path, sessionOptions],
    );

    const dualPaneRepositoryMenuItems = useMemo(
      () =>
        dualPaneRepositoryPicker
          ? buildWorkspaceRepositoryFlatSelectOptions(
              dualPaneRepositoryPicker.projects ?? [],
              dualPaneRepositoryPicker.repositories,
              { includeProjects: Boolean(dualPaneRepositoryPicker.onSelectProjectId) },
            ).map((item) => ({ key: item.value, label: item.label, kind: item.kind }))
          : [],
      [dualPaneRepositoryPicker],
    );

    const sessionPicker = onPaneSessionSelect ? (
      <PaneSessionPicker
        value={paneSession?.id}
        options={filteredSessionOptions}
        onSelect={(id: string) => {
          markPaneActive(absolutePaneIndex);
          onPaneSessionSelect(paneIdx, id);
        }}
      />
    ) : null;
    const renderPaneTopbar = (fileTreeRailOpen: boolean, onToggleFileTree: () => void) =>
      shared.paneTopbarShared ? (
        <Topbar
          {...shared.paneTopbarShared}
          onSelectRepository={undefined}
          onSelectProject={undefined}
          onSwitchSession={undefined}
          extraPanes={undefined}
          repositorySelector={dualPaneRepositoryPicker ? (
            <PaneRepositoryPicker
              label={dualPaneRepositoryPicker.valueKey.startsWith("project:")
                ? projects.find((project) => `project:${project.id}` === dualPaneRepositoryPicker.valueKey)?.name ?? resolvedRepo.name
                : resolvedRepo.name}
              selectedKey={dualPaneRepositoryPicker.valueKey}
              items={dualPaneRepositoryMenuItems}
              onSelectKey={(key) => {
                markPaneActive(absolutePaneIndex);
                if (key.startsWith("repo:")) dualPaneRepositoryPicker.onSelectRepositoryId(Number(key.slice(5)));
                else if (key.startsWith("project:")) dualPaneRepositoryPicker.onSelectProjectId?.(key.slice(8));
              }}
            />
          ) : null}
          sessionSelector={sessionPicker}
          paneFileTreeOpen={fileTreeRailOpen}
          onToggleFileTree={onToggleFileTree}
          onToggleSidebar={undefined}
          collapsed={false}
          onToggleTerminal={handleToggleTerminalOnPane}
          terminalPanelMounted={terminalMounted}
          terminalCollapsed={!terminalVisible}
          onChangePaneCount={undefined}
          onOpenRemoteChannels={undefined}
          activeRepository={resolvedRepo}
          activeSessionRepositoryPath={paneSession?.repositoryPath?.trim() || resolvedRepo.path}
          paneIndex={absolutePaneIndex}
          repositories={shared.repositories}
          activeProject={paneProject}
          activeWorkspaceFocus="repository"
          mainSessionForDataLink={paneSession}
          executionEngine={slot.executionEngine ?? resolveSessionExecutionEngine(paneSession ?? { repositoryPath: resolvedRepo.path, repositoryName: resolvedRepo.name }, shared.repositories ?? [], shared.employees, resolvedRepo)}
          onSessionInsightsAiAnalysis={paneSession ? async prompt => { await shared.onExecute(paneSession.id, prompt); } : undefined}
          onSearch={() => shared.paneTopbarShared?.onSearchForRepository?.(resolvedRepo.path)}
          centerView={centerView}
          onCenterViewChange={handleCenterViewChange}
          centerSwitcherVisible={Boolean(paneSession) && centerSwitcherVisible}
          centerSwitcherOptions={centerSwitcherOptions}
          onClosePane={handleClosePane}
          showWindowTopbarControls={false}
        />
      ) : null;

    if (paneSession) {
      const sessionId = paneSession.id;
      if (useOffscreenRunningShell) {
        return (
          <div
            ref={setPaneDivRef}
            className="app-claude-sessions__pane app-claude-sessions__pane--offscreen-running-host"
            data-pane-session-id={sessionId}
          >
            {paneCloseButton}
            <MultiPaneOffscreenRunningPane
              session={paneSession}
              permissionRequest={offscreenDock.permissionRequest}
              onCancel={(opts) => shared.onCancelSession(sessionId, opts)}
              onRespondToPermission={(response) => shared.onRespondToPermission(sessionId, response)}
            />
          </div>
        );
      }
      if (lazyEnabled && !mounted) {
        return (
          <div
            ref={setPaneDivRef}
            className="app-claude-sessions__pane app-claude-sessions__pane--lazy-placeholder"
            data-pane-session-id={sessionId}
          >
            {paneCloseButton}
            <div className="app-claude-sessions__pane-lazy-copy">
              <span className="app-claude-sessions__pane-lazy-title">
                {paneSession.repositoryName?.trim() || resolvedRepo.name || "执行会话"}
              </span>
              <span className="app-claude-sessions__pane-lazy-hint">窗格在视口外，已暂停渲染以节省内存</span>
            </div>
          </div>
        );
      }
      return (
        <PaneWorkspace
          paneRef={lazyEnabled ? setPaneDivRef : undefined}
          paneIndex={absolutePaneIndex}
          repositoryPath={paneSession.repositoryPath?.trim() || resolvedRepo.path}
          repositoryName={resolvedRepo.name}
        >
          {({ fileTreeRailOpen, onToggleFileTree }) => <>
          {renderPaneTopbar(fileTreeRailOpen, onToggleFileTree)}
          <CenterViewControlContext.Provider value={requestCenterView}>
          <ClaudeSessionChatWithDock
            session={paneSession}
            activeSessionId={activeSessionId}
            sessions={shared.sessions}
            allSessionsForHistory={shared.allSessionsForHistory}
            repositories={shared.repositories}
            activeRepository={resolvedRepo}
            activeProject={shared.activeProject}
            activeWorkspaceFocus={shared.activeWorkspaceFocus}
            activeRepositoryId={shared.activeRepositoryId}
            workspaceMode={shared.workspaceMode}
            initialNotificationPanelCollapsed={initialNotificationPanelCollapsed}
            onSwitchSession={onPaneSessionSelect ? (id) => onPaneSessionSelect(paneIdx, id) : shared.onSwitchSession}
            creatingNewSession={isCreating}
            onCreateNewSession={(repository) => onCreatePaneSession(paneIdx, repository)}
            onOpenBuiltinAssistant={shared.onOpenBuiltinAssistant}
            onActivateAssistant={shared.onActivateAssistant}
            onOpenAssistantsHub={shared.onOpenAssistantsHub}
            onOpenRepositoryScheduledTasks={shared.onOpenRepositoryScheduledTasks}
            onSend={shared.onSend}
            onExecute={shared.onExecute}
            onDispatchExecutionEnvironment={shared.onDispatchExecutionEnvironment}
        onDispatchRepositoryMention={shared.onDispatchRepositoryMention}
            onSessionModelChange={(model, opts) =>
              shared.onUpdateSessionModel(sessionId, model, opts)
            }
            onSessionConnectionKindChange={(kind) => void shared.onUpdateSessionConnectionKind(sessionId, kind)}
            onUpdateSessionUltracode={shared.onUpdateSessionUltracode}
            onUpdateSessionCodexReasoningEffort={shared.onUpdateSessionCodexReasoningEffort}
            onUpdateSessionClaudeReasoningEffort={shared.onUpdateSessionClaudeReasoningEffort}
            onUpdateSessionExecutionEngine={shared.onUpdateSessionExecutionEngine}
            onUpdateRepositoryExecutionEngine={shared.onUpdateRepositoryExecutionEngine}
            onUpdateEmployeeExecutionEngine={shared.onUpdateEmployeeExecutionEngine}
            codexAvailable={shared.codexAvailable}
        cursorAvailable={shared.cursorAvailable}
        opencodeAvailable={shared.opencodeAvailable}
        qoderAvailable={shared.qoderAvailable}
        antigravityAvailable={shared.antigravityAvailable}
        deepseekAvailable={shared.deepseekAvailable}
        codebuddyAvailable={shared.codebuddyAvailable}
            onOpenExecutionEnvironment={shared.onOpenExecutionEnvironment}
            onCancel={(opts) => shared.onCancelSession(sessionId, opts)}
            onCancelSessionById={shared.onCancelSession}
            respondQuestionAt={shared.onRespondToQuestion}
            dismissQuestionAt={shared.onDismissQuestion}
            onRespondToPermission={(response) => shared.onRespondToPermission(sessionId, response)}
            onToggleTodo={(todoId) => shared.onToggleTodo(sessionId, todoId)}
            onRestoreTodosFromTranscript={() => shared.onRestoreTodosFromTranscript(sessionId)}
            onRestorePendingPermissionFromTranscript={() =>
              shared.onRestorePendingPermissionFromTranscript(sessionId)
            }
            onClearFollowups={() => shared.onClearFollowups(sessionId)}
            onClearRevertItems={() => shared.onClearRevertItems(sessionId)}
            onSendFollowup={(id) => shared.onSendFollowup(sessionId, id)}
            onRestoreRevert={(id) => shared.onRestoreRevert(sessionId, id)}
            onRespondToPermissionAt={shared.onRespondToPermission}
            onToggleTodoAt={shared.onToggleTodo}
            onClearFollowupsAt={shared.onClearFollowups}
            onClearRevertItemsAt={shared.onClearRevertItems}
            onSendFollowupAt={shared.onSendFollowup}
            onRestoreRevertAt={shared.onRestoreRevert}
            onOpenWorkflowConfig={shared.onOpenWorkflowConfig}
            employees={shared.employees}
            mentionEmployees={shared.mentionEmployees}
            projectRoleTagOptions={shared.composerProjectRoleTagOptions}
            projectRepositoryMentionOptions={shared.composerProjectRepositoryMentionOptions}
            hideEmployeesInAtMode={shared.composerHideEmployeesInAtMode}
            workflowTasks={workflowTasks}
            taskPendingEmployeesByTaskId={shared.taskPendingEmployeesByTaskId}
            workflowTemplates={shared.workflowTemplates}
            workflowGraphsByWorkflowId={shared.workflowGraphsByWorkflowId}
            workflowGraphStatusByWorkflowId={shared.workflowGraphStatusByWorkflowId}
            onOpenTaskDetail={shared.onOpenTaskDetail}
            panelBelowMessages={panelBelowMessages}
            panelBelowTerminal={terminalPanel}
            hideMessages={hidePaneMessages}
            hideSessionTools={paneAuxLayout.hideSessionTools}
            centerView={centerView}
            onCenterViewChange={handleCenterViewChange}
            enableSessionNotificationFeed={false}
            resolveTaskListOmcInvokeConcurrency={shared.resolveTaskListOmcInvokeConcurrency}
            repositoryMainBindings={shared.repositoryMainBindings}
            onAppendSystemMessage={shared.onAppendSystemMessage}
            onAppendUserMessage={shared.onAppendUserMessage}
            onNotifyOmcEmployeeDirectBatchTaskDone={shared.onNotifyOmcEmployeeDirectBatchTaskDone}
            onPrepareFreshOmcEmployeeWorkerForDirectBatch={shared.onPrepareFreshOmcEmployeeWorkerForDirectBatch}
            onRefreshHistorySessions={shared.onRefreshHistorySessions}
            onDeleteHistorySession={shared.onDeleteHistorySession}
            onOpenHistorySessionInInspector={shared.onOpenHistorySessionInInspector}
            onStopSessionConversationTask={shared.onStopSessionConversationTask}
            onRestoreHistorySessionAsMain={shared.onRestoreHistorySessionAsMain}
            omcBatchPipelineActive={shared.omcBatchPipelineActive}
            onReloadFullDiskTranscript={shared.onReloadFullDiskTranscript}
            onLoadMoreTranscriptFromDisk={shared.onLoadMoreTranscriptFromDisk}
            onCompactSessionHistory={shared.onCompactSessionHistory}
            onClearSessionHistory={shared.onClearSessionHistory}
            deferHeavySubtree={deferHeavySubtree}
            messageListProfile="companion"
            companionMessageListWindow={companionMessageListWindow}
            paneIndex={paneIdx + 1}
            paneCount={paneCount}
            paneRuntimeOverride={paneSlotRuntimeOverride(slot)}
            onUpdatePaneRuntimeOverride={shared.onUpdatePaneRuntimeOverride}
            onToggleTerminal={handleToggleTerminalOnPane}
            onOpenSearch={
              shared.paneTopbarShared?.onSearchForRepository
                ? () => shared.paneTopbarShared?.onSearchForRepository?.(resolvedRepo.path)
                : shared.paneTopbarShared?.onSearch
            }
          />
          </CenterViewControlContext.Provider>
          </>}
        </PaneWorkspace>
      );
    }

    if (panelBelowMessages) {
      return (
        <PaneWorkspace
          paneIndex={absolutePaneIndex}
          repositoryPath={resolvedRepo.path}
          repositoryName={resolvedRepo.name}
        >
          {({ fileTreeRailOpen, onToggleFileTree }) => <>
            {renderPaneTopbar(fileTreeRailOpen, onToggleFileTree)}
            {panelBelowMessages}
          </>}
        </PaneWorkspace>
      );
    }

    return (
      <PaneWorkspace
        paneIndex={absolutePaneIndex}
        repositoryPath={resolvedRepo.path}
        repositoryName={resolvedRepo.name}
      >
        {({ fileTreeRailOpen, onToggleFileTree }) => <>
        {renderPaneTopbar(fileTreeRailOpen, onToggleFileTree)}
        <SessionEmptyState
          title="窗格执行会话尚未就绪"
          hint="选择仓库后自动创建隔离会话，或点击下方按钮新建。"
          extraContent={
            (onPaneRepositorySelect || onPaneProjectNewSession) &&
            (paneRepoTreeData.length > 0 || (shared.repositories && shared.repositories.length > 0)) ? (
              <TreeSelect
                className="app-claude-session-empty__repo-select"
                placeholder="选择工作区 / 仓库"
                value={resolvedRepo?.id != null ? `repo:${resolvedRepo.id}` : undefined}
                open={pickerOpen}
                disabled={isCreating}
                treeData={paneRepoTreeData}
                treeLine
                showSearch
                treeNodeFilterProp="title"
                popupMatchSelectWidth={false}
                listHeight={320}
                listItemHeight={26}
                onOpenChange={(open) => onPickerOpenChange(paneIdx, open)}
                classNames={{ popup: { root: "app-claude-session-empty__repo-select-dropdown" } }}
                treeTitleRender={(node) => {
                  const treeNode = node as unknown as PaneRepoTreeNode;
                  const nodeValue = String(node.value ?? "");
                  const repoIdFromValue = nodeValue.startsWith("repo:") ? Number(nodeValue.slice(5)) : null;
                  const projectIdFromValue = nodeValue.startsWith("project:") ? nodeValue.slice(8) : null;
                  const projectRootPath =
                    projectsById.get((projectIdFromValue ?? "").trim())?.rootPath?.trim() ||
                    treeNode.projectRootPath?.trim() ||
                    null;
                  const projectName = String(treeNode.title ?? "").trim() || null;
                  const canCreate =
                    repoIdFromValue != null
                      ? Boolean(onNewPaneSession)
                      : projectIdFromValue != null
                        ? Boolean(onPaneProjectNewSession)
                        : false;
                  return (
                    <div className="app-claude-session-empty__repo-node">
                      <span className="app-claude-session-empty__repo-node-title">
                        {String(treeNode.title ?? "")}
                      </span>
                      {canCreate ? (
                        <button
                          type="button"
                          className="app-claude-session-empty__repo-node-create"
                          disabled={isCreating}
                          aria-label={`新建${treeNode.nodeType === "project" ? "工作区" : "仓库"}执行会话`}
                          title={`新建${treeNode.nodeType === "project" ? "工作区" : "仓库"}执行会话`}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            if (isCreating) return;
                            onPickerOpenChange(paneIdx, false);
                            if (repoIdFromValue != null && onNewPaneSession) {
                              const selectedRepo = (shared.repositories ?? []).find(
                                (repo) => repo.id === repoIdFromValue,
                              );
                              if (selectedRepo) {
                                runPaneCreateTask(
                                  Promise.resolve(onNewPaneSession(paneIdx, selectedRepo)),
                                  paneIdx,
                                  setCreatingPaneSlots,
                                );
                              } else {
                                message.warning("未找到所选仓库");
                              }
                              return;
                            }
                            if (projectIdFromValue && onPaneProjectNewSession) {
                              const pickedProject = projectsById.get(projectIdFromValue.trim());
                              runPaneCreateTask(
                                Promise.resolve(
                                  onPaneProjectNewSession(
                                    paneIdx,
                                    projectIdFromValue,
                                    pickedProject ? [pickedProject] : projects,
                                    { rootPath: projectRootPath, projectName },
                                  ),
                                ),
                                paneIdx,
                                setCreatingPaneSlots,
                              );
                            }
                          }}
                        >
                          {isCreating ? <LoadingOutlined /> : <IconNewSession />}
                        </button>
                      ) : null}
                    </div>
                  );
                }}
                onSelect={(value) => {
                  const selected = String(value ?? "");
                  if (isCreating || !selected) return;
                  onPickerOpenChange(paneIdx, false);
                  if (selected.startsWith("repo:")) {
                    const repoId = Number(selected.slice(5));
                    const selectedRepo = (shared.repositories ?? []).find((repo) => repo.id === repoId);
                    if (selectedRepo && onNewPaneSession) {
                      runPaneCreateTask(
                        Promise.resolve(onNewPaneSession(paneIdx, selectedRepo)),
                        paneIdx,
                        setCreatingPaneSlots,
                      );
                    } else {
                      message.warning("未找到所选仓库");
                    }
                    return;
                  }
                  if (selected.startsWith("project:") && onPaneProjectNewSession) {
                    const pickedProject = projectsById.get(selected.slice(8).trim());
                    runPaneCreateTask(
                      Promise.resolve(
                        onPaneProjectNewSession(
                          paneIdx,
                          selected.slice(8),
                          pickedProject ? [pickedProject] : projects,
                          {
                            rootPath: pickedProject?.rootPath ?? null,
                            projectName: pickedProject?.name ?? null,
                          },
                        ),
                      ),
                      paneIdx,
                      setCreatingPaneSlots,
                    );
                  }
                }}
                style={{ width: "100%", marginBottom: 12 }}
              />
            ) : undefined
          }
          primaryAction={
            onNewPaneSession && resolvedRepo
              ? {
                  label: isCreating ? "创建中..." : "新建执行会话",
                  onClick: () => onCreatePaneSession(paneIdx),
                  loading: isCreating,
                  disabled: isCreating,
                }
              : undefined
          }
        />
        </>}
      </PaneWorkspace>
    );
  },
  (prev, next) =>
    prev.paneIdx === next.paneIdx &&
    prev.paneCount === next.paneCount &&
    prev.slot.slotId === next.slot.slotId &&
    prev.slot.sessionId === next.slot.sessionId &&
    prev.slot.repositoryId === next.slot.repositoryId &&
    // 窗格执行环境切换只改这两项；漏比较会导致 ClaudeChat 仍读旧 paneRuntimeOverride。
    prev.slot.executionEngine === next.slot.executionEngine &&
    prev.slot.claudeProxyRoute === next.slot.claudeProxyRoute &&
    prev.paneSession === next.paneSession &&
    prev.paneRepo?.id === next.paneRepo?.id &&
    prev.workflowTasks === next.workflowTasks &&
    prev.initialNotificationPanelCollapsed === next.initialNotificationPanelCollapsed &&
    prev.isCreating === next.isCreating &&
    prev.pickerOpen === next.pickerOpen &&
    prev.sessionOptions === next.sessionOptions &&
    prev.onPaneSessionSelect === next.onPaneSessionSelect &&
    prev.shared === next.shared &&
    prev.paneRepoTreeData === next.paneRepoTreeData &&
    prev.projectsById === next.projectsById &&
    prev.paneAuxLayout.panelBelowMessages === next.paneAuxLayout.panelBelowMessages &&
    prev.paneAuxLayout.panelBelowRequirements === next.paneAuxLayout.panelBelowRequirements &&
    prev.paneAuxLayout.panelBelowQuickActions === next.paneAuxLayout.panelBelowQuickActions &&
    prev.paneAuxLayout.panelBelowTodos === next.paneAuxLayout.panelBelowTodos &&
    prev.paneAuxLayout.hideMessages === next.paneAuxLayout.hideMessages &&
    prev.paneAuxLayout.hideSessionTools === next.paneAuxLayout.hideSessionTools,
);

export interface ClaudeMultiPaneGridProps {
  paneCount: PaneCount;
  activeSession: ClaudeSession;
  activeRepository: Repository;
  extraPanes: PaneSlot[];
  resolvedPaneSessions: (ClaudeSession | null)[];
  resolvedPaneRepositories: (Repository | null)[];
  activeSessionWorkflowTasks: WorkflowTaskItem[];
  paneWorkflowTasks: WorkflowTaskItem[][];
  shared: MultiPaneSharedChatProps;
  /** 直接传入，避免 shared 原地更新导致 memo 忽略 collapsed / extraPanes 变化。 */
  paneTopbarShared?: PaneTopbarSharedProps;
  /**
   * 主窗格执行环境覆盖：必须作为独立 prop。
   * shared 是稳定 ref 原地更新，默认 shallow memo 看不到 shared 字段变化。
   */
  primaryPaneRuntimeOverride?: import("../../types/paneRuntimeOverride").PaneRuntimeOverride | null;
  projects: ProjectItem[];
  paneRepoTreeData: PaneRepoTreeNode[];
  projectsById: Map<string, ProjectItem>;
  pendingCollapseNotificationForSessionId: string | null;
  creatingPaneSlots: Record<number, boolean>;
  paneRepoPickerOpenBySlot: Record<number, boolean>;
  creatingPrimarySession?: boolean;
  onCreatePrimarySession: (repository?: Repository) => void;
  onCreatePaneSession: (paneIdx: number, repository?: Repository) => void;
  onPickerOpenChange: (paneIdx: number, open: boolean) => void;
  setCreatingPaneSlots: Dispatch<SetStateAction<Record<number, boolean>>>;
  onPaneSessionSelect?: (slotIndex: number, sessionId: string) => void;
  onPaneRepositorySelect?: (slotIndex: number, repositoryId: number) => void | Promise<void>;
  onPaneProjectNewSession?: (
    slotIndex: number,
    projectId: string,
    projects: ProjectItem[],
    options?: { rootPath?: string | null; projectName?: string | null },
  ) => void | Promise<void>;
  onNewPaneSession?: (slotIndex: number, repository: Repository) => void | Promise<void>;
  /** 关闭指定额外窗格（slotIndex 为 extraPanes 下标）。 */
  onClosePaneSlot?: (slotIndex: number) => void | Promise<boolean>;
  panelBelowMessages?: ReactNode;
  resolvePaneAuxLayout?: ResolvePaneAuxLayout;
}

export const ClaudeMultiPaneGrid = memo(function ClaudeMultiPaneGrid({
  paneCount,
  activeSession,
  activeRepository,
  extraPanes,
  resolvedPaneSessions,
  resolvedPaneRepositories,
  activeSessionWorkflowTasks,
  paneWorkflowTasks,
  shared,
  paneTopbarShared,
  primaryPaneRuntimeOverride = null,
  projects,
  paneRepoTreeData,
  projectsById,
  pendingCollapseNotificationForSessionId,
  creatingPaneSlots,
  paneRepoPickerOpenBySlot,
  creatingPrimarySession = false,
  onCreatePrimarySession,
  onCreatePaneSession,
  onPickerOpenChange,
  setCreatingPaneSlots,
  onPaneSessionSelect,
  onPaneRepositorySelect,
  onPaneProjectNewSession,
  onNewPaneSession,
  onClosePaneSlot,
  panelBelowMessages,
  resolvePaneAuxLayout,
}: ClaudeMultiPaneGridProps) {
  const sessionPreferences = useSidebarSessionPreferences();
  const sessionOptions = useMemo(
    () => buildPaneSessionOptions(shared.allSessionsForHistory, activeSession.id, extraPanes, sessionPreferences),
    [shared.allSessionsForHistory, activeSession.id, extraPanes, sessionPreferences],
  );
  const resolveLayout = useCallback(
    (paneIndex: number): PaneAuxLayout => {
      if (resolvePaneAuxLayout) {
        return resolvePaneAuxLayout(paneIndex);
      }
      return {
        panelBelowMessages: paneIndex === 0 ? panelBelowMessages : undefined,
        hideMessages: shared.hideMessages,
        hideSessionTools: shared.hideSessionTools,
      };
    },
    [panelBelowMessages, resolvePaneAuxLayout, shared.hideMessages, shared.hideSessionTools],
  );
  const primaryPaneAuxLayout = resolveLayout(0);
  const multiPanesRef = useRef<HTMLDivElement | null>(null);
  const [twoPaneSplitRatio, setTwoPaneSplitRatio] = useState(DEFAULT_TWO_PANE_SPLIT_RATIO);
  const [twoPaneContainerWidthPx, setTwoPaneContainerWidthPx] = useState(0);
  const prevPaneCountRef = useRef(paneCount);
  const [treeWidths, setTreeWidths] = useState<Record<number, number>>({});
  const reportTreeWidth = useCallback((index: number, width: number) => {
    setTreeWidths((current) => current[index] === width ? current : { ...current, [index]: width });
  }, []);
  const leftTreeWidth = treeWidths[0] ?? 0;
  const rightTreeWidth = treeWidths[1] ?? 0;

  // 卸载清理：ClaudeSessionsChatHost 以 paneCount > 1 门控本组件，屏数 2→1（或关闭多屏）
  // 时组件直接卸载，[paneCount] effect 不再执行，activePaneIndex 残留旧索引会让
  // handleToggleTerminal/handleCloseTerminalPanel 把终端切到幽灵 pane。卸载时统一重置回 primary。
  useEffect(() => {
    return () => resetActivePaneIndex();
  }, []);

  const { rows, cols } = paneGridDimensions(paneCount);

  const twoPaneLeftWidthPx =
    paneCount === 2 && twoPaneContainerWidthPx > 0
      ? resolveTwoPaneWorkspaceLeftWidthPx(
          twoPaneSplitRatio,
          twoPaneContainerWidthPx,
          TWO_PANE_MIN_WIDTH_PX,
          leftTreeWidth,
          rightTreeWidth,
        )
      : null;

  const handleResetTwoPaneSplit = useCallback(() => {
    setTwoPaneSplitRatio(DEFAULT_TWO_PANE_SPLIT_RATIO);
  }, []);

  const handleStartTwoPaneResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (paneCount !== 2) return;
      const container = multiPanesRef.current;
      if (!container) return;
      const pointerId = event.pointerId;
      event.preventDefault();
      container.setPointerCapture(pointerId);
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = "none";
      const onMove = (moveEvent: PointerEvent) => {
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const contentWidth = Math.max(0, rect.width - leftTreeWidth - rightTreeWidth);
        const ratio = (moveEvent.clientX - rect.left - leftTreeWidth) / contentWidth;
        setTwoPaneSplitRatio(clampTwoPaneSplitRatio(ratio, contentWidth, TWO_PANE_MIN_WIDTH_PX));
      };
      const finish = () => {
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        try {
          if (container.hasPointerCapture(pointerId)) {
            container.releasePointerCapture(pointerId);
          }
        } catch {
          /* pointer already released */
        }
      };
      const onUp = () => finish();
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp, { once: true });
      window.addEventListener("pointercancel", onUp, { once: true });
    },
    [paneCount, leftTreeWidth, rightTreeWidth],
  );

  useEffect(() => {
    const prev = prevPaneCountRef.current;
    prevPaneCountRef.current = paneCount;
    if (paneCount === 2 && prev !== 2) {
      setTwoPaneSplitRatio(DEFAULT_TWO_PANE_SPLIT_RATIO);
    }
    // 屏数变化是显著的布局切换：重置最近聚焦 pane，避免残留旧索引（可能已超出新屏数
    // 或指向非预期 pane）导致文件树点击路由错位；之后 fallback primary，直到用户再次聚焦某屏。
    resetActivePaneIndex();
  }, [paneCount]);

  // 打开多屏 / 改变屏数时网格瞬间重排：窗格级联淡入把硬切掩盖成一次有序落位。
  useLayoutEffect(() => {
    const container = multiPanesRef.current;
    if (!container) return;
    return animatePaneGridEntrance(container);
  }, [paneCount]);

  useEffect(() => {
    if (paneCount !== 2) {
      setTwoPaneContainerWidthPx(0);
      return;
    }
    const el = multiPanesRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const syncContainerWidth = (width: number) => {
      if (width <= 0) return;
      setTwoPaneContainerWidthPx(width);

    };

    syncContainerWidth(el.clientWidth);
    let rafId: number | null = null;
    const ro = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncContainerWidth(el.clientWidth);
      });
    });

    ro.observe(el);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [paneCount]);

  const twoPaneGridColumns =
    paneCount === 2 && twoPaneLeftWidthPx != null
      ? formatTwoPaneSplitGridTemplateColumnsPx(twoPaneLeftWidthPx)
      : `repeat(${cols}, minmax(0, 1fr))`;

  return (
    <PaneFileTreeWidthContext.Provider value={reportTreeWidth}>
      <div
        ref={multiPanesRef}
        className={`app-claude-sessions__multi-panes${
          paneCount === 2 ? " app-claude-sessions__multi-panes--two-pane" : ""
        }`}
        style={{
          gridTemplateColumns: twoPaneGridColumns,
          gridTemplateRows: rows > 1 ? `repeat(${rows}, 1fr)` : undefined,
        }}
      >
        <MultiPanePrimaryPane
          session={activeSession}
          activeSessionId={activeSession.id}
          activeRepository={activeRepository}
          workflowTasks={activeSessionWorkflowTasks}
          shared={shared}
          paneTopbarShared={paneTopbarShared ?? shared.paneTopbarShared}
          paneCount={paneCount}
          primaryPaneRuntimeOverride={primaryPaneRuntimeOverride}
          initialNotificationPanelCollapsed={
            pendingCollapseNotificationForSessionId === activeSession.id
          }
          creatingNewSession={creatingPrimarySession}
          onCreateNewSession={onCreatePrimarySession}
          paneAuxLayout={primaryPaneAuxLayout}
        />
        {extraPanes.map((slot, paneIdx) => (
          <MultiPaneExtraPaneCell
            key={slot.slotId}
            slot={slot}
            paneIdx={paneIdx}
            paneCount={paneCount}
            activeSessionId={activeSession.id}
            paneSession={resolvedPaneSessions[paneIdx] ?? null}
            paneRepo={resolvedPaneRepositories[paneIdx] ?? activeRepository}
            activeRepository={activeRepository}
            workflowTasks={paneWorkflowTasks[paneIdx] ?? []}
            shared={shared}
            initialNotificationPanelCollapsed={
              resolvedPaneSessions[paneIdx]?.id === pendingCollapseNotificationForSessionId
            }
            isCreating={Boolean(creatingPaneSlots[paneIdx])}
            pickerOpen={Boolean(paneRepoPickerOpenBySlot[paneIdx])}
            sessionOptions={sessionOptions}
            projects={projects}
            paneRepoTreeData={paneRepoTreeData}
            projectsById={projectsById}
            onCreatePaneSession={onCreatePaneSession}
            onPickerOpenChange={onPickerOpenChange}
            setCreatingPaneSlots={setCreatingPaneSlots}
            onPaneSessionSelect={onPaneSessionSelect}
            onPaneRepositorySelect={onPaneRepositorySelect}
            onPaneProjectNewSession={onPaneProjectNewSession}
            onNewPaneSession={onNewPaneSession}
            onClosePaneSlot={onClosePaneSlot}
            paneAuxLayout={resolveLayout(paneIdx + 1)}
          />
        ))}
        {paneCount === 2 && twoPaneLeftWidthPx != null ? (
          <div
            title="调整双屏分栏宽度"
            className="app-claude-sessions__two-pane-resizer"
            style={{ left: `${twoPaneLeftWidthPx}px` }}
            onPointerDown={handleStartTwoPaneResize}
            onDoubleClick={handleResetTwoPaneSplit}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整双屏分栏宽度"
          />
        ) : null}
      </div>
    </PaneFileTreeWidthContext.Provider>
  );
});

export type { PaneRepoTreeNode };
