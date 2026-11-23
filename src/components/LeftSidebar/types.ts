import type {
  AddRepositoryOptions,
  ClaudeSession,
  EmployeeMonitorItem,
  EmployeeItem,
  EmployeeTaskCountItem,
  MonitorDrawerTarget,
  ProjectItem,
  ProjectSddMode,
  RepositoryMemberMonitorItem,
  SessionConversationTaskItem,
  Repository,
  SddMode,
  TeamMonitorItem,
  TaskMode,
  WorkflowGraph,
  WorkflowTemplateItem,
} from "../../types";
import type { ReconcileProjectMode } from "../../constants/reconcileProjectMode";
import type { LeftSidebarHubQuickEntryId } from "../../constants/leftSidebarHubQuickEntries";
import type { LeftSidebarSectionId } from "../../constants/leftSidebarSectionOrder";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import type { RefObject } from "react";
import type { GitPanelOpenFileOptions } from "../GitPanel";
import type { TaskCardsNavProps } from "../TaskCardsNav";
import type { AuthorPane } from "../../types/viewMode";
import type { RepoPanelVisibility, WorkspaceListPlacement } from "../../services/wiseDefaultConfigStore";
import type { WorkspaceFileTreeRailContext } from "../WorkspaceFileTreeRail/types";

export interface LeftSidebarProps {
  dark: boolean;
  collapsed: boolean;
  /** Left `Sider` width in pixels. Defaults to `MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX`. */
  siderWidth?: number;
  /** 为 true 时收起侧栏（需求拆分全屏叠层仍会用 fixed 盖住整窗）。 */
  parked?: boolean;
  projects: ProjectItem[];
  activeProjectId: string | null;
  /** 当前侧栏选中粒度：Workspace 项目 vs 具体仓库。 */
  activeWorkspaceFocus?: WorkspaceFocus;
  repositories: Repository[];
  activeRepositoryId: number | null;
  executionToolsEngine?: import("../../constants/sessionExecutionEngine").SessionExecutionEngine;
  executionToolsRepositoryPath?: string;
  executionToolsSessionId?: string;
  authorDisabled?: boolean;
  authorDisabledTooltip?: string;
  onOpenAuthor: (pane?: AuthorPane) => void;
  leftSidebarHubQuickEntryIds?: readonly LeftSidebarHubQuickEntryId[];
  /** 是否显示左栏运行面板；默认 false，由 `wise.defaultConfig.v1` 控制。 */
  showLeftSidebarMonitorPanel?: boolean;
  /** 是否显示左栏工作区与仓库树；默认 true，由 `wise.defaultConfig.v1` 控制。 */
  showLeftSidebarWorkspaceList?: boolean;
  /** 是否显示左栏需求列表面板；默认 true，由 `wise.defaultConfig.v1` 控制。 */
  showLeftSidebarRequirementsPanel?: boolean;
  /**
   * 左栏分区纵向顺序（工作区 / 需求 / Git·文件 / 运行）；
   * 可拖拽重排，默认 workspace → requirements → repoPanel → monitor。
   */
  leftSidebarSectionOrder?: readonly LeftSidebarSectionId[];
  /** @deprecated 由 leftSidebarSectionOrder 取代；保留仅兼容旧调用方。 */
  workspaceListPlacement?: WorkspaceListPlacement;
  /** 是否显示左栏工作区列表中的仓库圆形角标；默认 false，由 `wise.defaultConfig.v1` 控制。 */
  showRepositoryIconBadgesInWorkspaceList?: boolean;
  mcpHubActive?: boolean;
  onOpenMcpHub?: () => void;
  skillsHubActive?: boolean;
  onOpenSkillsHub?: () => void;
  automationHubActive?: boolean;
  onOpenAutomationHub?: () => void;
  assistantsHubActive?: boolean;
  onOpenAssistantsHub?: () => void;
  claudePluginsHubActive?: boolean;
  onOpenClaudePluginsHub?: () => void;
  workspaceCreateRequest?: number;
  standaloneRepoAddRequest?: number;
  onProjectSelect: (projectId: string) => void;
  onCreateProject: (
    name: string,
    options?: {
      rootPath?: string | null;
      bootstrap?: import("../../constants/workspaceBootstrapAddons").WorkspaceBootstrapSelection;
      /** @deprecated 使用 `bootstrap.trellis` */
      embedTrellis?: boolean;
    },
  ) => void | Promise<void>;
  onUpdateProject: (projectId: string, name: string) => void;
  onDeleteProject: (projectId: string) => void;
  pinnedProjectIds: string[];
  onTogglePinProject: (projectId: string) => void;
  onReconcileProject?: (projectId: string, mode: ReconcileProjectMode) => void | Promise<void>;
  onReconcileRepositoryChildren?: (parentPath: string) => Promise<Repository[]>;
  repositoryChildrenByParentPath?: Record<string, number[]>;
  onAddFloatingRepository?: (
    repositoryType: Repository["repositoryType"],
    options?: AddRepositoryOptions,
    acquire?: import("../../types").RepositoryAcquireParams,
    explicitFolderPath?: string,
  ) => void;
  onAddRepositoryToProject?: (
    projectId: string,
    repositoryType: Repository["repositoryType"],
    options?: AddRepositoryOptions,
    acquire?: import("../../types").RepositoryAcquireParams,
    explicitFolderPath?: string,
  ) => void;
  onPromoteFloatingRepositoryToProject?: (
    repositoryId: number,
    projectName: string,
  ) => void | Promise<void>;
  floatingRepositories?: Repository[];
  workspaceRepositoryOrder?: readonly number[];
  hiddenWorkspaceRepositoryIds?: readonly number[];
  onSetWorkspaceRepositoryHidden?: (repositoryId: number, hidden: boolean) => void;
  onShowAllWorkspaceRepositories?: () => void;
  onRemoveRepository?: (repository: Repository) => void | Promise<void>;
  /** 重命名仓库侧栏显示名；null/空串恢复目录名。 */
  onRenameRepository?: (repositoryId: number, displayName: string | null) => void | Promise<void>;
  /** 重新绑定仓库目录（更新注册路径）。 */
  onRebindRepositoryPath?: (repository: Repository, newPath: string) => Promise<Repository>;
  onDetachRepositoryFromProject: (projectId: string, repositoryId: number) => void;
  onUpdateRepositorySddMode?: (repositoryId: number, sddMode: SddMode) => void | Promise<void>;
  onUpdateRepositoryIconBadge?: (
    repositoryId: number,
    patch: import("../../services/repository").RepositoryIconBadgePatch,
  ) => void | Promise<void>;
  onUpdateProjectSddMode?: (projectId: string, sddMode: ProjectSddMode) => void | Promise<void>;
  onUpdateRepositoryOpenAppId?: (repositoryId: number, openAppId: string | null) => void | Promise<void>;
  onUpdateProjectOpenAppId?: (projectId: string, openAppId: string | null) => void | Promise<void>;
  onNewPaneSessionForRepository?: (repository: Repository) => void;
  onOpenSplitSessionForRepository?: (repository: Repository) => void;
  onNewPaneSessionForProject?: (project: ProjectItem) => void;
  onOpenSplitSessionForProject?: (project: ProjectItem) => void;
  onReorderRepositoriesInProject?: (projectId: string, repositoryIds: number[]) => void | Promise<void>;
  onReorderWorkspaceRepositories?: (repositoryIds: number[]) => void | Promise<void>;
  onMoveRepositoryToProject?: (targetProjectId: string, repositoryId: number) => void | Promise<void>;
  onRepositorySelect: (id: number | null) => void;
  onSelectMultiRepoWorkspace?: (workspace: import("../../types/multiRepoWorkspace").MultiRepoWorkspace) => void;
  onNewSessionForMultiRepoWorkspace?: (workspace: import("../../types/multiRepoWorkspace").MultiRepoWorkspace) => void;
  onOpenInFinder: (repository: Repository) => void;
  /** 在 Finder 中打开工作区根目录（或单仓工作区的成员仓库目录） */
  onOpenProjectInFinder?: (project: ProjectItem) => void;
  /** 在默认终端中打开仓库目录（macOS） */
  onOpenInTerminal?: (repository: Repository) => void;
  /** 在默认终端中打开工作区目录（macOS） */
  onOpenProjectInTerminal?: (project: ProjectItem) => void;
  onOpenRepositoryInBrowser: (repository: Repository) => void;
  /** 打开主区+右栏定时任务叠层（由宿主渲染，与技能市场同构） */
  onOpenScheduledTasksForRepository?: (repository: Repository) => void;
  onOpenScheduledTasksForProject?: (project: ProjectItem) => void;
  onCreateProjectTask: (project: ProjectItem, mode: TaskMode) => void;
  onCreateRepositoryTask: (repository: Repository, mode: TaskMode) => void;
  /** 打开工作区需求拆分助手（勿走「选工作区 → 主会话」路径）。 */
  onOpenWorkspaceRequirements?: (project: ProjectItem) => void;
  /** 打开仓库需求拆分助手。 */
  onOpenRepositoryRequirements?: (repository: Repository) => void;
  onOpenPromptsProject?: (project: ProjectItem) => void;
  onOpenPromptsRepository?: (project: ProjectItem, repository: Repository) => void;
  onOpenRepositoryMainOwner?: (repository: Repository) => void;
  /** 打开仓库运行指令配置弹窗 */
  onConfigureRepositoryMainSessionRun?: (repository: Repository) => void;
  /** 启动仓库运行指令（与顶栏「运行」一致） */
  onStartRepositoryRunCommand?: (repository: Repository) => void;
  /** 停止仓库运行指令（与顶栏「停止运行」一致） */
  onStopRepositoryRunCommand?: (repository: Repository) => void;
  sessions: ClaudeSession[];
  /** App 壳层流式节流：`sessions` 引用每 token 变，结构指纹不变时侧栏 memo 可跳过重渲染。 */
  sessionsStructureKey: string;
  /** 始终指向最新 `sessions`；侧栏跳过重渲染时回调仍读此 ref。 */
  sessionsLiveRef: RefObject<readonly ClaudeSession[]>;
  /** 运行面板列表用：指纹节流后的会话，避免流式时每 token 重算终端状态 */
  monitorPanelSessions?: ClaudeSession[];
  repositoryMainSessionBindings: Record<string, string>;
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  /** 当前对话内的子代理 / 后台任务执行态（左栏 Git 模块下方展示） */
  sessionConversationTaskItems?: readonly SessionConversationTaskItem[];
  onArchiveWorkspaceSession?: (sessionId: string) => void;
  onStopSessionConversationTask?: (item: SessionConversationTaskItem) => void;
  /** 任务派发历史查询天数（1/3/5/7） */
  executionEnvironmentDispatchHistoryDays?: import("../../constants/executionEnvironmentDispatch").ExecutionEnvironmentDispatchHistoryDays;
  onExecutionEnvironmentDispatchHistoryDaysChange?: (
    days: import("../../constants/executionEnvironmentDispatch").ExecutionEnvironmentDispatchHistoryDays,
  ) => void | Promise<void>;
  executionEnvironmentDispatchHistoryDaysSaving?: boolean;
  employees?: EmployeeItem[];
  employeeTaskCounts?: EmployeeTaskCountItem[];
  workflowTemplates?: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId?: Record<string, WorkflowGraph>;
  onMoveEmployee?: (employeeId: string, direction: "up" | "down") => void;
  onCancelSessionFromMonitor?: (sessionId: string) => void;
  onOpenTaskDetailFromMonitor?: (taskId: string) => void;
  onReloadFullDiskTranscript?: (sessionKey: string) => void | Promise<void>;
  onRefreshHistorySessions?: (scope: {
    repositoryPath: string;
    repositoryName: string;
  }) => void | Promise<void>;
  /** 磁盘 transcript 分页：按需加载更早的 jsonl 片段 */
  onLoadMoreTranscriptFromDisk?: (sessionId: string) => void | Promise<void>;
  projectId?: string | null;
  employeeMonitorItems?: EmployeeMonitorItem[];
  repositoryMemberMonitorItems?: RepositoryMemberMonitorItem[];
  teamMonitorItems?: TeamMonitorItem[];
  monitorActiveTarget?: MonitorDrawerTarget | null;
  onOpenTeamMonitorDetail?: (workflowId: string) => void;
  onOpenEmployeeConfig?: () => void;
  onOpenWorkflowConfig?: () => void;
  onStopEmployeeMonitor?: (employeeId: string) => void;
  onStopTeamMonitor?: (workflowId: string) => void;
  hideEmployeeUi?: boolean;
  onOpenOmcBatchInvocationDetail?: (input: {
    sessionId: string;
    repositoryPath: string;
    invocationKey: string;
  }) => void;
  onCancelOmcDirectBatchInvocation?: (invocationKey: string) => void;
  onCompactSessionHistory?: (sessionId: string) => void | Promise<void>;
  historyDrawerSessionId?: string | null;
  onHistoryDrawerSessionIdChange?: (sessionId: string | null) => void;
  onRestoreHistorySessionAsMain?: (sessionId: string) => void | Promise<void>;
  onCreateTerminalEmployeeSession?: (employeeId: string) => string | null | Promise<string | null>;
  onResumeSession?: import("../ProgressMonitorPanel/MonitorDrawerSessionComposer").MonitorDrawerResumeSessionFn;
  onPrepareSessionForMonitorDrawer?: import("../ProgressMonitorPanel/MonitorDrawerSessionComposer").MonitorDrawerPrepareSessionFn;
  /** 详情 drawer 复用主输入框后：控制请求（提问/权限/todos/追问/撤回）按 worker sessionId 回流 */
  onRespondToQuestion?: (sessionId: string, answers: string[], customAnswer?: string) => void;
  onDismissQuestion?: (sessionId: string) => void;
  onRespondToPermission?: (
    sessionId: string,
    response: "allow_once" | "allow_always" | "deny",
  ) => void;
  onToggleTodo?: (sessionId: string, todoId: string) => void;
  onSendFollowup?: (sessionId: string, id: string) => void;
  onRestoreRevert?: (sessionId: string, itemId: string) => void;
  onClearFollowups?: (sessionId: string) => void;
  onClearRevertItems?: (sessionId: string) => void;
  activeRepositoryPath?: string;
  activeRepositoryName?: string;
  onOpenActiveRepositoryFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  /** Git 变更面板是否在左栏显示。 */
  gitPanelPlacement?: RepoPanelVisibility;
  /** 仓库文件树是否在左栏显示。 */
  filesPanelPlacement?: RepoPanelVisibility;
  /** Git 与文件树同栏时是否上下分栏展示（而非 Tab 切换）。 */
  repoPanelSplitMode?: boolean;
  /** Chat 模式是否存在右栏（Author / Cockpit 全屏时为 false）。 */
  repoPanelRightRailAvailable?: boolean;
  fileTreeRailOpen?: boolean;
  onToggleFileTreeRail?: () => void;
  onWorkspaceFileTreeRailContextChange?: (context: WorkspaceFileTreeRailContext | null) => void;
  taskCardsNavProps?: TaskCardsNavProps;
}
