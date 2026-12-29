import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { useGitPanelVisible } from "../../stores/visibleGitPanelsStore";
import { useGitRepositoryStats } from "../../hooks/useGitRepositoryStats";
import { resolveSessionExecutionEngine } from "../../utils/sessionExecutionEngine";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { SessionTitleTrigger } from "./SessionTitleTrigger";
import { CollapsedTopbarRepositoryPicker } from "./PaneRepositoryPicker";
import {
  CollapsedTopbarSessionPicker,
  shouldShowLeftFilesSessionPicker,
} from "./PaneSessionPicker";
import { TopbarGitStatsTrigger } from "./TopbarGitStatsTrigger";
import type { ClaudeSession, ProjectItem, Repository } from "../../types";
import { HoverHint } from "../shared/HoverHint";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { IconHud } from "../icons/IconHud";
import { wiseHudToggle } from "../../services/wiseHud";
import { useWiseHudModeActive } from "../../stores/wiseHudModeStore";
import { useLeftSidebarFilesActive } from "../../stores/leftSidebarFilesViewStore";
import { message, Popover, Segmented, Spin } from "antd";
import { Suspense, memo, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { useWiseTopbarChromeVisibility } from "../../hooks/useWiseTopbarChromeVisibility";
import { useRepositoryShortcutHints, withRepositoryShortcutHint } from "../../hooks/useRepositoryShortcutHints";
import { useFileTreeOpenOnRight } from "../../hooks/useFileTreeOpenOnRight";
import { useSessionAuxReuseInCenterTabs } from "../../hooks/useSessionAuxReuseInCenterTabs";
import { RemoteEntryTopbarStrip } from "../RemoteEntryTopbarStrip";
import { WorkspaceQuickActionsTopbarStrip } from "../WorkspaceQuickActionsTopbarStrip";
import { OpenAppMenu } from "../OpenAppMenu";
import {
  tryOpenWorkspaceInDefaultTerminalWithCommand,
  tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand,
} from "../../services/openWorkspaceWithTerminalPreference";
import {
  clearWorkspaceExternalTerminalPreExecCommand,
  formatPreExecCommandPreview,
  splitPreExecCommandLines,
  useExternalTerminalPreExecCommand,
  writeWorkspaceExternalTerminalPreExecCommand,
} from "../../services/externalTerminalPreExecCommand";
import { openInFinder } from "../../services/repository";
import { ArrowUpOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import { FccTopbarTrigger } from "./FccTopbarTrigger";
import { OpencodeGoProxyTopbarTrigger } from "./OpencodeGoProxyTopbarTrigger";
import { FccTrafficTopbarTrigger } from "./FccTrafficTopbarTrigger";
import { ClaudeChatSessionTopbarOverflow } from "./ClaudeChatSessionTopbarOverflow";
import { DEFAULT_OPEN_APP_ID } from "../OpenAppMenu/constants";
import { getOpenAppPreferenceSync, hydrateOpenAppPreference, subscribeOpenAppPreference } from "../../services/openAppPreference";
import { useRepositoryRunCommand } from "../../hooks/useRepositoryRunCommand";
import { resolveChatTopbarContext } from "../../utils/workspaceSelectionState";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import type { PaneCount, PaneSlot } from "../../constants/mainLayoutWidths";
import { topbarPropsEqual } from "./topbarPropsEqual";
import type { CenterView } from "./ClaudeChat";
import { IconFileTreeExplorer } from "../WorkspaceFileTreeRail/IconFileTreeExplorer";

const RunCommandPanelLazy = lazyWithRetry(() =>
  import("../RunCommand").then((module) => ({ default: module.RunCommandPanel })),
);
const ExternalTerminalCommandPopoverLazy = lazyWithRetry(() =>
  import("./ExternalTerminalCommandPopover").then((module) => ({
    default: module.ExternalTerminalCommandPopover,
  })),
);
const ExternalTerminalCommandPickerLazy = lazyWithRetry(() =>
  import("./ExternalTerminalCommandPopover").then((module) => ({
    default: module.ExternalTerminalCommandPicker,
  })),
);

// ── SVG Icons ──

function IconSearch() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <circle cx="11" cy="11" r="7.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M21 21l-4.3-4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <polygon
        points="6 4 19 12 6 20"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="currentColor"
        fillOpacity="0.05"
      />
    </svg>
  );
}

function IconStop() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect
        x="5"
        y="5"
        width="14"
        height="14"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="currentColor"
        fillOpacity="0.05"
      />
    </svg>
  );
}

function IconTerminal() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M7 9l3 3-3 3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="12" y1="15" x2="16" y2="15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function IconClosePane() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9 9l6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M15 9l-6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconCollapseSidebar({ collapsed }: { collapsed: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9 3v18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      {collapsed ? (
        <path d="M13 9l3 3-3 3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M16 15l-3-3 3-3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  );
}

// ── Topbar Button ──

interface TopbarBtnProps {
  icon: ReactNode;
  label: string;
  onClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  active?: boolean;
  className?: string;
}

function TopbarBtn({
  icon,
  label,
  onClick,
  onContextMenu,
  active,
  className,
}: TopbarBtnProps) {
  return (
    <button
      className={`app-topbar-btn ${active ? "active" : ""}${className ? ` ${className}` : ""}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      type="button"
      title={label}
      aria-label={label}
    >
      {icon}
    </button>
  );
}

// ── Topbar ──

export interface TopbarProps {
  /** 当前窗格选中的执行环境，优先于仓库默认值。 */
  executionEngine?: SessionExecutionEngine;
  /** 分屏仓库切换入口，位于 Git 数量之前。 */
  repositorySelector?: ReactNode;
  /** 分屏会话选择，位于 Git 数量之后。 */
  sessionSelector?: ReactNode;
  activeProject?: ProjectItem | null;
  projects?: ProjectItem[];
  activeWorkspaceFocus?: WorkspaceFocus;
  activeRepository?: Repository;
  repositories?: Repository[];
  /** 收起侧栏时在顶栏切换当前仓库。 */
  onSelectRepository?: (id: number) => void;
  /** 收起侧栏时在顶栏切换当前工作区（Project）。 */
  onSelectProject?: (projectId: string) => void;
  onReturnToParentRepository?: (id: number) => void;
  activeSessionRepositoryPath?: string;
  /** 当前展示的会话；全链路分析跟随活动标签或所在窗格 */
  mainSessionForDataLink?: ClaudeSession | null;
  /** 全链路洞察 AI 深度解读：向当前分析会话发送分析 prompt */
  onSessionInsightsAiAnalysis?: (prompt: string) => void | Promise<void>;
  /** 反馈神经网：派至独立 worker 会话（不在主会话执行/展示） */
  onDispatchSessionFeedbackLoop?: (input: {
    anchorSessionId: string;
    prompt: string;
    kind: import("../../utils/sessionFeedbackLoopDispatch").FeedbackLoopDispatchKind;
    cycleIndex?: number;
  }) => void | Promise<void>;
  getClaudeSessions?: () => readonly ClaudeSession[];
  /** 收起侧栏时在顶栏切换当前屏会话。 */
  onSwitchSession?: (sessionId: string) => void;
  /** 多屏模式下其它窗格已占用的槽位，用于第一屏收起态会话切换器禁用已打开会话。 */
  extraPanes?: PaneSlot[];
  onToggleSidebar?: () => void;
  onToggleTerminal?: () => void;
  onSearch?: () => void;
  collapsed?: boolean;
  /** 文件树侧栏展开时，顶栏已不在窗口左缘，无需再为交通灯预留左边距。 */
  fileTreeRailOpen?: boolean;
  paneFileTreeOpen?: boolean;
  /** 展开 / 收起当前窗格仓库的文件树。 */
  onToggleFileTree?: () => void;
  terminalCollapsed?: boolean;
  terminalPanelMounted?: boolean;
  onAutoFixRunError?: (prompt: string) => void | boolean | Promise<void | boolean>;
  /** 多屏模式屏数 */
  paneCount?: PaneCount;
  /** 多屏切换进行中 */
  paneChangeInFlight?: boolean;
  onChangePaneCount?: (count: PaneCount) => void;
  /** 本顶栏所在屏索引：overflow 内“打开网页”等操作只作用于当前屏。 */
  paneIndex?: number;
  /** 关闭当前窗格（仅多屏额外窗格提供）。 */
  onClosePane?: () => void;
  /** 窗口级顶栏控件（HUD / 外观）；多屏时仅第一屏展示。默认 true。 */
  showWindowTopbarControls?: boolean;
  /** 打开创作台「远程入口」配置页 */
  onOpenRemoteChannels?: () => void;
  /** 中栏「消息/文件/终端」切换器当前视图。 */
  centerView?: CenterView;
  /** 切换器变化回调。 */
  onCenterViewChange?: (view: CenterView) => void;
  /** 是否显示中栏切换器（有 editor/terminal 任一可见且消息列表未隐藏时）。 */
  centerSwitcherVisible?: boolean;
  /**
   * 切换器可选项列表（按可见的 panel 动态生成：消息恒在；文件当 editor 可见；
   * 终端当 terminal 可见）。空数组时隐藏切换器。
   */
  centerSwitcherOptions?: Array<{ label: string; value: CenterView }>;
}

/**
 * 多屏下每个 pane 顶栏共享的字段：窗口级回调 + 会话级回调 + 全局状态 + per-pane 搜索入口。
 * per-pane 的 `activeRepository` / `activeSessionRepositoryPath` / `mainSessionForDataLink` /
 * `repositories` / `activeProject` / `activeWorkspaceFocus` 由各 pane 渲染处单独传入
 * （primary 用主会话仓库；extra 用 `resolvedRepo` 与 `paneSession`）。
 *
 * - primary pane：直接展开 shared 字段并补全 per-pane 字段。
 * - extra pane：展开后将窗口级回调（onToggleSidebar / onChangePaneCount /
 *   onOpenRemoteChannels）显式置 undefined；内置终端保留并挂到该屏。
 */
export type PaneTopbarSharedProps = Omit<
  TopbarProps,
  | "activeRepository"
  | "activeSessionRepositoryPath"
  | "repositories"
  | "activeProject"
  | "activeWorkspaceFocus"
  | "mainSessionForDataLink"
  | "executionEngine"
  | "centerView"
  | "onCenterViewChange"
  | "centerSwitcherVisible"
  | "centerSwitcherOptions"
> & {
  /** 按指定仓库路径打开搜索面板（per-pane 搜索按钮，作用于该 pane 仓库）。 */
  onSearchForRepository?: (repositoryPath: string) => void;
};

export const Topbar = memo(function Topbar({
  repositorySelector,
  sessionSelector,
  executionEngine: preferredExecutionEngine,
  activeProject,
  projects = [],
  activeWorkspaceFocus = "repository",
  activeRepository,
  repositories = [],
  onSelectRepository,
  onSelectProject,
  onReturnToParentRepository,
  activeSessionRepositoryPath,
  mainSessionForDataLink = null,
  onSessionInsightsAiAnalysis,
  onDispatchSessionFeedbackLoop,
  getClaudeSessions,
  onSwitchSession,
  extraPanes,
  onToggleSidebar,
  onToggleTerminal,
  onSearch,
  collapsed,
  fileTreeRailOpen = false,
  paneFileTreeOpen = false,
  onToggleFileTree,
  terminalCollapsed,
  terminalPanelMounted = false,
  onAutoFixRunError,
  paneCount = 1,
  paneChangeInFlight = false,
  onChangePaneCount,
  paneIndex = 0,
  onClosePane,
  showWindowTopbarControls = true,
  onOpenRemoteChannels,
  centerView = "messages",
  onCenterViewChange,
  centerSwitcherVisible = false,
  centerSwitcherOptions = [],
}: TopbarProps) {
  const executionEngine = preferredExecutionEngine ?? resolveSessionExecutionEngine(
    mainSessionForDataLink ?? { repositoryPath: activeSessionRepositoryPath ?? activeRepository?.path ?? "", repositoryName: "" },
    repositories, [], activeRepository,
  );
  const topbarChrome = useWiseTopbarChromeVisibility();
  const shortcutHints = useRepositoryShortcutHints();
  const hudActive = useWiseHudModeActive();
  const leftSidebarFilesActive = useLeftSidebarFilesActive();
  const reuseInCenterTabs = useSessionAuxReuseInCenterTabs();
  const filesOpenOnRight = useFileTreeOpenOnRight();
  // 文件、需求、待办挂载时会跟随「文件打开」设置：固定在右侧并排时，
  // 消息与功能栏不再互斥，顶部切换器没有意义（右栏自带 Tab 切换）。
  const placementDrivenAux = centerSwitcherOptions.some(
    (option) =>
      option.value === "files" ||
      option.value === "requirements" ||
      option.value === "todos",
  );
  const auxAreSideBySide = placementDrivenAux && filesOpenOnRight;
  const showCenterSwitcher =
    reuseInCenterTabs &&
    !auxAreSideBySide &&
    centerSwitcherVisible &&
    Boolean(onCenterViewChange) &&
    centerSwitcherOptions.length > 1;
  const [selectedOpenAppId, setSelectedOpenAppId] = useState<string>(() => {
    return getOpenAppPreferenceSync() || DEFAULT_OPEN_APP_ID;
  });
  const [runPopoverOpen, setRunPopoverOpen] = useState(false);
  const [externalTerminalPopoverMode, setExternalTerminalPopoverMode] = useState<
    "config" | "choice" | null
  >(null);
  const externalTerminalPopoverOpen = externalTerminalPopoverMode !== null;

  const topbarContext = useMemo(
    () =>
      resolveChatTopbarContext({
        activeRepository,
        activeProject,
        activeWorkspaceFocus,
        repositories,
        sessionRepositoryPath: activeSessionRepositoryPath,
      }),
    [
      activeRepository,
      activeProject,
      activeWorkspaceFocus,
      repositories,
      activeSessionRepositoryPath,
    ],
  );
  const { contextRepository, openPath: topbarOpenPath } = topbarContext;
  const topbarToolsReady = topbarOpenPath.length > 0;
  const topbarTerminalPreExec = useExternalTerminalPreExecCommand(topbarOpenPath);
  const topbarTerminalPreExecCommands = splitPreExecCommandLines(topbarTerminalPreExec.command);
  const gitStats = useGitRepositoryStats(topbarOpenPath);
  const gitPanelVisible = useGitPanelVisible(topbarOpenPath);

  const repositoryRunCommand = useRepositoryRunCommand({
    repository: contextRepository,
    runCwd: topbarOpenPath,
    onAutoFixRunError,
    onRequestOpenPanel: () => setRunPopoverOpen(true),
    onRunStarted: () => setRunPopoverOpen(false),
    // 弹层关闭时不订阅日志预览，避免后端刷屏拖垮顶栏。
    observeRuntimeDetails: runPopoverOpen,
  });

  useEffect(() => {
    const syncPreference = () => {
      setSelectedOpenAppId(getOpenAppPreferenceSync() || DEFAULT_OPEN_APP_ID);
    };
    const unsubscribe = subscribeOpenAppPreference(syncPreference);
    void (async () => {
      await hydrateOpenAppPreference();
      syncPreference();
    })();
    return unsubscribe;
  }, []);

  const topbarShowsProject = activeWorkspaceFocus === "project" && activeProject != null;
  const topbarLabel = topbarShowsProject ? activeProject.name : activeRepository?.name;
  const topbarPath = topbarShowsProject
    ? (activeProject.rootPath?.trim() || activeRepository?.path?.trim() || "")
    : (activeRepository?.path?.trim() || "");
  const showRepoTitle = Boolean(topbarLabel) && topbarChrome.showTopbarRepositoryName;
  const parentRepository = useMemo(() => {
    if (!activeRepository || topbarShowsProject) return null;
    const path = normalizeRepositoryPathKey(activeRepository.path);
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return null;
    const parentPath = path.slice(0, slash);
    return repositories.find((item) =>
      item.id !== activeRepository.id && normalizeRepositoryPathKey(item.path) === parentPath,
    ) ?? null;
  }, [activeRepository, repositories, topbarShowsProject]);
  const topbarLeftClassName = [
    "app-chat-topbar-left",
    collapsed ? "app-chat-topbar-left--collapsed" : "",
    collapsed && (fileTreeRailOpen || paneFileTreeOpen) ? "app-chat-topbar-left--file-tree-rail" : "",
    showRepoTitle ? "" : "app-chat-topbar-left--no-repo-title",
  ]
    .filter(Boolean)
    .join(" ");

  const hasCollapsedRepoChoices =
    repositories.length > 0 || (Boolean(onSelectProject) && projects.length > 0);
  const repoPickerNode =
    repositorySelector ??
    (collapsed && (onSelectRepository || onSelectProject) && hasCollapsedRepoChoices ? (
      <CollapsedTopbarRepositoryPicker
        activeProject={activeProject}
        activeWorkspaceFocus={activeWorkspaceFocus}
        activeRepository={contextRepository ?? activeRepository}
        projects={projects}
        repositories={repositories}
        paneIndex={paneIndex}
        onSelectRepository={onSelectRepository}
        onSelectProject={onSelectProject}
      />
    ) : null);
  const gitStatsNode =
    topbarToolsReady && !gitPanelVisible ? (
      <TopbarGitStatsTrigger
        repositoryPath={topbarOpenPath}
        repositoryName={topbarLabel}
        activeRepository={contextRepository ?? activeRepository}
        activeProject={activeProject}
        activeWorkspaceFocus={activeWorkspaceFocus}
        repositories={repositories}
        gitStats={gitStats}
        executionEngine={executionEngine}
        model={mainSessionForDataLink?.model?.trim() || undefined}
        paneIndex={paneIndex}
      />
    ) : null;
  const sessionPickerNode =
    sessionSelector ??
    (collapsed && onSwitchSession && (mainSessionForDataLink || topbarToolsReady) ? (
      <CollapsedTopbarSessionPicker
        currentSession={mainSessionForDataLink}
        repositoryPath={topbarOpenPath}
        paneIndex={paneIndex}
        paneCount={paneCount}
        extraPanes={extraPanes}
        getClaudeSessions={getClaudeSessions}
        onSwitchSession={onSwitchSession}
      />
    ) : null);
  const showLeftFilesSessionPicker = shouldShowLeftFilesSessionPicker({
    collapsed: Boolean(collapsed),
    leftSidebarFilesActive,
    hasSessionSelector: Boolean(sessionSelector),
    canSwitchSession: Boolean(onSwitchSession),
    hasSessionContext: Boolean(mainSessionForDataLink) || topbarToolsReady,
  });
  const showLeftFilesProjectPicker =
    !collapsed &&
    leftSidebarFilesActive &&
    Boolean(onSelectRepository || onSelectProject) &&
    hasCollapsedRepoChoices;
  const leftFilesSessionPickerNode = showLeftFilesSessionPicker ? (
    <CollapsedTopbarSessionPicker
      currentSession={mainSessionForDataLink}
      repositoryPath={topbarOpenPath}
      paneIndex={paneIndex}
      paneCount={paneCount}
      extraPanes={extraPanes}
      getClaudeSessions={getClaudeSessions}
      onSwitchSession={onSwitchSession!}
    />
  ) : null;
  const expandedSessionControlNode =
    leftFilesSessionPickerNode ??
    (mainSessionForDataLink ? <SessionTitleTrigger session={mainSessionForDataLink} /> : null);
  const usePaneContextGroup = Boolean(repoPickerNode || sessionPickerNode);

  return (
    <div className={`app-chat-topbar${onToggleFileTree ? " app-chat-topbar--pane-files" : ""}`}>
      <WindowChromeDragUnderlay className="app-chat-topbar-drag-underlay" />
      <div
        className={`app-chat-topbar-leading${collapsed ? " app-chat-topbar-leading--collapsed" : ""}`}
      >
        <div className={topbarLeftClassName}>
          <div className="app-chat-topbar-leading-cluster">
            {onToggleSidebar ? (
              <TopbarBtn
                icon={<IconCollapseSidebar collapsed={collapsed ?? false} />}
                label={collapsed ? "展开侧边栏（⌥B / Alt+B）" : "收起侧边栏（⌥B / Alt+B）"}
                onClick={onToggleSidebar}
              />
            ) : null}
            {onToggleFileTree ? (
              <TopbarBtn
                icon={<IconFileTreeExplorer />}
                label={paneFileTreeOpen ? "收起本屏文件树" : "打开本屏文件树"}
                active={paneFileTreeOpen}
                className="app-topbar-btn--pane-file-tree"
                onClick={onToggleFileTree}
              />
            ) : null}
            {showCenterSwitcher ? (
              <Segmented
                className="app-topbar-center-switcher"
                size="small"
                value={centerView}
                onChange={(value) => onCenterViewChange?.(value as CenterView)}
                options={centerSwitcherOptions}
              />
            ) : null}
            {usePaneContextGroup ? (
              <>
                <div className="app-topbar-pane-context">
                  {repoPickerNode}
                  {repoPickerNode && (gitStatsNode || sessionPickerNode) ? (
                    <span className="app-topbar-pane-context__divider" aria-hidden="true" />
                  ) : null}
                  {gitStatsNode}
                  {gitStatsNode && sessionPickerNode ? (
                    <span className="app-topbar-pane-context__divider" aria-hidden="true" />
                  ) : null}
                  {sessionPickerNode}
                </div>
                {!sessionPickerNode && expandedSessionControlNode ? (
                  <>
                    <div className="app-topbar-divider" aria-hidden="true" />
                    {expandedSessionControlNode}
                  </>
                ) : null}
              </>
            ) : (
              <>
                {showLeftFilesProjectPicker ? (
                  <>
                    <div className="app-topbar-divider" aria-hidden="true" />
                    <CollapsedTopbarRepositoryPicker
                      activeProject={activeProject}
                      activeWorkspaceFocus={activeWorkspaceFocus}
                      activeRepository={contextRepository ?? activeRepository}
                      projects={projects}
                      repositories={repositories}
                      paneIndex={paneIndex}
                      onSelectRepository={onSelectRepository}
                      onSelectProject={onSelectProject}
                    />
                  </>
                ) : showRepoTitle ? (
                  <>
                    <div className="app-topbar-divider" />
                    <HoverHint title="点击复制绝对路径">
                      <button
                        type="button"
                        className="app-topbar-repository-trigger"
                        onClick={() => {
                          const path = topbarPath;
                          if (!path) {
                            message.warning(topbarShowsProject ? "暂无 Workspace 路径" : "暂无仓库路径");
                            return;
                          }
                          void navigator.clipboard.writeText(path).then(
                            () => {
                              message.success("已复制绝对路径");
                            },
                            () => {
                              message.error("复制失败");
                            },
                          );
                        }}
                      >
                        <span className="app-topbar-repository-trigger-label">{topbarLabel}</span>
                      </button>
                    </HoverHint>
                    {parentRepository && onReturnToParentRepository ? (
                      <HoverHint title={`返回 ${parentRepository.name}`}>
                        <button
                          type="button"
                          className="app-topbar-parent-repository"
                          aria-label={`返回父仓 ${parentRepository.name}`}
                          onClick={() => onReturnToParentRepository(parentRepository.id)}
                        >
                          <ArrowUpOutlined />
                        </button>
                      </HoverHint>
                    ) : null}
                  </>
                ) : null}
                {gitStatsNode}
                {expandedSessionControlNode ? (
                  <>
                    {showRepoTitle || showLeftFilesProjectPicker ? (
                      <div className="app-topbar-divider" aria-hidden="true" />
                    ) : null}
                    {expandedSessionControlNode}
                  </>
                ) : null}
              </>
            )}
            {topbarLabel && topbarChrome.showRemoteEntryTopbar ? (
              <RemoteEntryTopbarStrip onOpenRemoteChannels={onOpenRemoteChannels} />
            ) : null}
            <WorkspaceQuickActionsTopbarStrip
              projectId={activeProject?.id ?? null}
              repositoryId={activeRepository?.id ?? null}
            />
          </div>
        </div>
      </div>
      <div className="app-chat-topbar-right">
        {topbarToolsReady && topbarChrome.showTopbarOpenDirectory ? (
          <HoverHint title={withRepositoryShortcutHint("在 Finder 中打开目录", shortcutHints.directory)}>
            <button
              type="button"
              className="app-topbar-btn"
              aria-label="在 Finder 中打开目录"
              onClick={() => {
                if (topbarOpenPath) {
                  void openInFinder(topbarOpenPath).catch((err: unknown) => {
                    message.error(err instanceof Error ? err.message : "打开目录失败");
                  });
                }
              }}
            >
              <FolderOpenOutlined />
            </button>
          </HoverHint>
        ) : null}
        {topbarToolsReady && topbarChrome.showTopbarOpenInTerminal ? (
          <Popover
            trigger={[]}
            placement="bottomRight"
            open={externalTerminalPopoverOpen}
            onOpenChange={(open) => {
              if (!open) setExternalTerminalPopoverMode(null);
            }}
            classNames={{ root: "app-run-command-popover" }}
            content={
              <Suspense fallback={<Spin size="small" />}>
                {externalTerminalPopoverMode === "choice" ? (
                  <ExternalTerminalCommandPickerLazy
                    workspacePath={topbarOpenPath}
                    command={topbarTerminalPreExec.command}
                    source={topbarTerminalPreExec.source}
                    onRun={(command) => {
                      setExternalTerminalPopoverMode(null);
                      void tryOpenWorkspaceInDefaultTerminalWithCommand(
                        topbarOpenPath,
                        command,
                      ).then((result) => {
                        if (!result.ok) message.warning(result.message);
                      });
                    }}
                    onConfigure={() => setExternalTerminalPopoverMode("config")}
                    onClose={() => setExternalTerminalPopoverMode(null)}
                  />
                ) : (
                  <ExternalTerminalCommandPopoverLazy
                    workspacePath={topbarOpenPath}
                    initialCommand={topbarTerminalPreExec.workspaceCommand}
                    globalDefaultCommand={topbarTerminalPreExec.globalCommand}
                    detectedCommand={repositoryRunCommand.detectedProfile?.runCommand ?? null}
                    onSave={(value) => {
                      const saved = writeWorkspaceExternalTerminalPreExecCommand(
                        topbarOpenPath,
                        value,
                      );
                      repositoryRunCommand.setTerminalRunCommand(saved);
                    }}
                    onClear={() => {
                      clearWorkspaceExternalTerminalPreExecCommand(topbarOpenPath);
                      repositoryRunCommand.setTerminalRunCommand("");
                    }}
                    onClose={() => setExternalTerminalPopoverMode(null)}
                  />
                )}
              </Suspense>
            }
          >
            <HoverHint
              title={
                !topbarOpenPath
                  ? "当前会话未绑定仓库路径，无法打开外部终端"
                  : withRepositoryShortcutHint(
                      topbarTerminalPreExec.source === "workspace"
                        ? `在外部终端打开 · 预执行：${formatPreExecCommandPreview(topbarTerminalPreExec.command)}（${
                            topbarTerminalPreExecCommands.length > 1
                              ? "左键选择执行，右键配置"
                              : "右键配置"
                          }）`
                        : topbarTerminalPreExec.source === "global"
                          ? `在外部终端打开 · 全局预执行：${formatPreExecCommandPreview(topbarTerminalPreExec.command)}（${
                              topbarTerminalPreExecCommands.length > 1
                                ? "左键选择执行，右键覆盖"
                                : "右键覆盖"
                            }）`
                          : "在外部终端打开（右键配置预执行命令）",
                      shortcutHints.terminal,
                    )
              }
              open={externalTerminalPopoverOpen ? false : undefined}
            >
              <button
                type="button"
                className="app-topbar-btn"
                aria-label="在外部终端打开"
                disabled={!topbarOpenPath}
                onClick={() => {
                  if (!topbarOpenPath) return;
                  if (topbarTerminalPreExecCommands.length > 1) {
                    setExternalTerminalPopoverMode("choice");
                    return;
                  }
                  void tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(topbarOpenPath).then(
                    (result) => {
                      if (!result.ok) message.warning(result.message);
                    },
                  );
                }}
                onContextMenu={(event) => {
                  if (!topbarOpenPath) return;
                  event.preventDefault();
                  setExternalTerminalPopoverMode("config");
                }}
              >
                <IconTerminal />
              </button>
            </HoverHint>
          </Popover>
        ) : null}
        {topbarToolsReady ? (
          <OpenAppMenu
            path={topbarOpenPath}
            selectedOpenAppId={selectedOpenAppId}
            onSelectOpenAppId={setSelectedOpenAppId}
            onOpenInTerminal={() => {
              if (!topbarOpenPath) return;
              void tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(topbarOpenPath).then(
                (result) => {
                  if (!result.ok) message.warning(result.message);
                },
              );
            }}
            onOpenDirectory={() => {
              if (!topbarOpenPath) return;
              void openInFinder(topbarOpenPath).catch((err: unknown) => {
                message.error(err instanceof Error ? err.message : "打开目录失败");
              });
            }}
          />
        ) : null}
        {topbarToolsReady ? <div className="app-topbar-divider" aria-hidden="true" /> : null}
        {topbarToolsReady && topbarChrome.showFccTopbar ? <FccTopbarTrigger /> : null}
        {topbarToolsReady && topbarChrome.showFccTrafficTopbar ? (
          <FccTrafficTopbarTrigger />
        ) : null}
        {topbarToolsReady && topbarChrome.showOpencodeProxyTopbar ? (
          <OpencodeGoProxyTopbarTrigger />
        ) : null}
        {onSearch && (
          <TopbarBtn
            icon={<IconSearch />}
            label="搜索：⌘J 文件名，⌘K 文件内容"
            onClick={onSearch}
          />
        )}
        <Popover
          trigger={[]}
          placement="bottomRight"
          open={runPopoverOpen}
          onOpenChange={setRunPopoverOpen}
          classNames={{ root: "app-run-command-popover" }}
          content={
            <Suspense fallback={<Spin size="small" />}>
              <RunCommandPanelLazy
                {...repositoryRunCommand}
                onClose={() => setRunPopoverOpen(false)}
              />
            </Suspense>
          }
        >
          <HoverHint
            title={
              !topbarOpenPath
                ? "当前会话未绑定仓库路径，无法运行"
                : repositoryRunCommand.runStatus === "running" ||
                    repositoryRunCommand.runStatus === "stopping"
                  ? "点击停止（右键配置指令）"
                  : "点击运行（右键配置指令）"
            }
            open={runPopoverOpen ? false : undefined}
          >
            <span className="app-topbar-run-trigger-wrap">
              <button
                type="button"
                className={`app-topbar-btn app-topbar-btn--run ${repositoryRunCommand.runStatus === "running" || repositoryRunCommand.runStatus === "stopping" ? "active" : ""}`}
                onClick={repositoryRunCommand.handleRunButtonClick}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setRunPopoverOpen(true);
                }}
                disabled={!topbarOpenPath}
                aria-label={
                  repositoryRunCommand.runStatus === "running" ||
                  repositoryRunCommand.runStatus === "stopping"
                    ? "停止命令"
                    : "运行命令"
                }
              >
                {repositoryRunCommand.runStatus === "running" ||
                repositoryRunCommand.runStatus === "stopping" ? (
                  <IconStop />
                ) : (
                  <IconPlay />
                )}
              </button>
            </span>
          </HoverHint>
        </Popover>
        {onClosePane ? (
          <TopbarBtn
            icon={<IconClosePane />}
            label="关闭本屏（移除该并行窗格）"
            onClick={onClosePane}
            className="app-topbar-btn--close-pane"
          />
        ) : null}
        {showWindowTopbarControls ? (
          <>
            <div className="app-topbar-divider" aria-hidden="true" />
            <TopbarBtn
              icon={<IconHud />}
              label="HUD 模式（⌥H / Alt+H）"
              onClick={() => {
                void wiseHudToggle();
              }}
              active={hudActive}
            />
          </>
        ) : null}
        <div className="app-topbar-divider" aria-hidden="true" />
        {topbarToolsReady || onChangePaneCount || onToggleTerminal || showWindowTopbarControls ? (
          <ClaudeChatSessionTopbarOverflow
            executionEngine={executionEngine}
            repositoryId={contextRepository?.id}
            browserToolsEnabled={topbarToolsReady}
            themeEnabled={showWindowTopbarControls}
            repositoryPath={topbarOpenPath}
            mainSessionForDataLink={mainSessionForDataLink}
            onSessionInsightsAiAnalysis={onSessionInsightsAiAnalysis}
            onDispatchSessionFeedbackLoop={onDispatchSessionFeedbackLoop}
            getClaudeSessions={getClaudeSessions}
            paneCount={paneCount}
            paneChangeInFlight={paneChangeInFlight}
            onChangePaneCount={onChangePaneCount}
            paneIndex={paneIndex}
            terminalActive={terminalPanelMounted && !terminalCollapsed}
            onToggleTerminal={onToggleTerminal}
            floatingSessionEnabled={showWindowTopbarControls}
          />
        ) : null}
      </div>
    </div>
  );
}, topbarPropsEqual);
