import type { MenuProps } from "antd";
import type { Workspace } from "../../types";
import { formatChordForDisplay } from "../../utils/atMentionShortcutChord";
import {
  buildOpenAppConfigureMenuChildren,
  repositoryEditorOpenMenuLabel,
} from "../../utils/openAppScope";
import {
  repositoryTerminalOpenMenuLabel,
  showRepositoryTerminalOpenMenuItem,
} from "../../utils/repositoryTerminalOpenMenu";

type MenuItem = NonNullable<MenuProps["items"]>[number];

/** 产品暂时隐藏仓库右键「配置 Owner」入口；恢复时改为 true。 */
const REPOSITORY_MAIN_OWNER_MENU_ENABLED = false;
/** 产品暂时隐藏仓库右键「配置角标」入口；恢复时改为 true。 */
const REPOSITORY_ICON_BADGE_MENU_ENABLED = false;
/** 产品暂时隐藏侧栏「仓库/工作区需求」入口；恢复时改为 true。 */
const SIDEBAR_REQUIREMENTS_MENU_ENABLED = false;
/** 产品暂时隐藏侧栏「可执行任务」入口；恢复时改为 true。 */
const SIDEBAR_EXECUTABLE_TASKS_MENU_ENABLED = false;

function compactItems(items: Array<MenuItem | false | null | undefined>): MenuItem[] {
  return items.filter((item): item is MenuItem => Boolean(item));
}

function sidebarMenuSection(children: Array<MenuItem | false | null | undefined>): MenuItem[] {
  return compactItems(children);
}

/** 多段菜单项之间用分隔线连接，跳过空段与连续分隔线。 */
function sidebarMenuWithDividers(
  ...sections: Array<MenuItem[] | null | undefined>
): MenuProps["items"] {
  const result: MenuItem[] = [];
  for (const section of sections) {
    if (!section || section.length === 0) continue;
    if (result.length > 0) result.push({ type: "divider" });
    result.push(...section);
  }
  return result;
}

/** 分段菜单 + 末尾危险项（分隔线隔开）。 */
function sidebarMenuWithSectionsAndDanger(
  sections: Array<MenuItem[] | null | undefined>,
  dangerItems?: Array<MenuItem | false | null | undefined>,
): MenuProps["items"] {
  const result = sidebarMenuWithDividers(...sections) ?? [];
  const danger = compactItems(dangerItems ?? []);
  if (danger.length > 0) {
    if (result.length > 0) result.push({ type: "divider" });
    result.push(...danger);
  }
  return result;
}

function repositoryOpenMenuItems(input: {
  directoryKey?: string;
  directoryShortcut?: string;
  onOpenDirectory?: boolean;
  onOpenInEditor?: boolean;
  onOpenInTerminal?: boolean;
  includeBrowser?: boolean;
  onNewPaneSession?: boolean;
  onOpenSplitSession?: boolean;
  scopeOpenAppId?: string | null;
}): MenuItem[] {
  const {
    directoryKey = "finder",
    onOpenDirectory = true,
    onOpenInEditor = true,
    onOpenInTerminal = false,
    includeBrowser = false,
    onNewPaneSession = false,
    onOpenSplitSession = false,
    scopeOpenAppId,
  } = input;
  const showTerminalOpen = onOpenInTerminal && showRepositoryTerminalOpenMenuItem();

  return compactItems([
    onOpenDirectory
      ? {
          key: directoryKey,
          label: "打开目录",
          extra: input.directoryShortcut ? formatChordForDisplay(input.directoryShortcut) : undefined,
        }
      : null,
    { key: "copy-path", label: "复制路径" },
    onOpenInEditor ? { key: "editor", label: repositoryEditorOpenMenuLabel(scopeOpenAppId) } : null,
    showTerminalOpen ? { key: "open-terminal", label: repositoryTerminalOpenMenuLabel() } : null,
    includeBrowser ? { key: "browser", label: "打开 Git 仓库" } : null,
    onNewPaneSession ? { key: "new-session", label: "新建会话" } : null,
    onOpenSplitSession ? { key: "open-split-session", label: "分屏打开会话" } : null,
  ]);
}

function openAppConfigureMenuItem(scopeOpenAppId?: string | null): MenuItem {
  return {
    key: "open-app-submenu",
    label: "配置打开方式",
    popupClassName: "app-sidebar-more-menu-submenu",
    children: buildOpenAppConfigureMenuChildren(scopeOpenAppId),
  };
}

function repositoryTaskMenuItems(input: {
  trellisEnabled?: boolean;
  requirementsLabel?: string;
  onOpenRequirements?: boolean;
  onOpenScheduledTasks?: boolean;
  onOpenExecutableTasks?: boolean;
}): MenuItem[] {
  const {
    trellisEnabled = false,
    requirementsLabel = "仓库需求",
    onOpenRequirements = false,
    onOpenScheduledTasks = false,
    onOpenExecutableTasks = false,
  } = input;

  return compactItems([
    SIDEBAR_REQUIREMENTS_MENU_ENABLED && trellisEnabled && onOpenRequirements
      ? { key: "requirements", label: requirementsLabel }
      : null,
    onOpenScheduledTasks ? { key: "scheduled-tasks", label: "定时任务" } : null,
    SIDEBAR_EXECUTABLE_TASKS_MENU_ENABLED && trellisEnabled && onOpenExecutableTasks
      ? { key: "executable-tasks", label: "可执行任务" }
      : null,
  ]);
}

function repositoryMainSessionRunMenuItem(input: {
  onMainSessionRun?: boolean;
  runCommandRunning?: boolean;
  runRowPinned?: boolean;
}): MenuItem | null {
  if (!input.onMainSessionRun) return null;
  return {
    key: "run-submenu",
    label: "运行",
    popupClassName: "app-sidebar-more-menu-submenu",
    children: [
      { key: "run-configure", label: "配置" },
      {
        key: "run-start",
        label: "启动",
        disabled: input.runCommandRunning,
      },
      {
        key: "run-stop",
        label: "停止",
        disabled: !input.runCommandRunning,
      },
      { type: "divider" },
      {
        key: "run-row-pin",
        label: input.runRowPinned ? "✓ 仓库行显示运行按钮" : "仓库行显示运行按钮",
      },
    ],
  };
}

function repositoryConfigureMenuItems(input: {
  onConfigureRepositoryIconBadge?: boolean;
  onOpenRepositoryMainOwner?: boolean;
  mainOwnerLabel?: string;
  onOpenCollabAgents?: boolean;
  onConfigureSddMode?: boolean;
  onConfigureOpenApp?: boolean;
  onConfigureTerminalPreExec?: boolean;
  scopeOpenAppId?: string | null;
  onMainSessionRun?: boolean;
  runCommandRunning?: boolean;
  runRowPinned?: boolean;
  onOpenHarnessEvolution?: boolean;
  harnessEvolutionEnabled?: boolean;
  harnessPendingReviewCount?: number;
  trellisRootActionEnabled?: boolean;
  trellisReady?: boolean;
}): MenuItem[] {
  const {
    onConfigureRepositoryIconBadge,
    onOpenRepositoryMainOwner,
    mainOwnerLabel = "配置 Owner",
    onOpenCollabAgents,
    onConfigureSddMode,
    onConfigureOpenApp = true,
    onConfigureTerminalPreExec = false,
    scopeOpenAppId,
    onMainSessionRun,
    runCommandRunning = false,
    runRowPinned = false,
    onOpenHarnessEvolution,
    harnessEvolutionEnabled = false,
    harnessPendingReviewCount = 0,
  } = input;

  const harnessLabelBase = harnessEvolutionEnabled
    ? "✓ 仓库 Harness 进化 · 已开启"
    : "仓库 Harness 进化";
  const harnessLabel =
    harnessPendingReviewCount > 0
      ? `${harnessLabelBase}（+${harnessPendingReviewCount} 待审）`
      : harnessLabelBase;

  return compactItems([
    REPOSITORY_ICON_BADGE_MENU_ENABLED && onConfigureRepositoryIconBadge
      ? { key: "icon-badge", label: "配置角标" }
      : null,
    REPOSITORY_MAIN_OWNER_MENU_ENABLED && onOpenRepositoryMainOwner
      ? { key: "main-owner", label: mainOwnerLabel }
      : null,
    onOpenCollabAgents ? { key: "collab-agents", label: "添加仓库智能体" } : null,
    onOpenCollabAgents ? { key: "collab-sharing", label: "项目协作与共享…" } : null,
    onConfigureOpenApp ? openAppConfigureMenuItem(scopeOpenAppId) : null,
    onConfigureTerminalPreExec ? { key: "terminal-pre-exec", label: "配置终端预执行命令" } : null,
    onConfigureSddMode ? { key: "sdd-mode", label: "配置 Claude 插件" } : null,
    onOpenHarnessEvolution
      ? {
          key: "harness-evolution",
          label: harnessLabel,
          className: harnessEvolutionEnabled ? "app-sidebar-more-menu-item--harness-active" : undefined,
        }
      : null,
    repositoryMainSessionRunMenuItem({ onMainSessionRun, runCommandRunning, runRowPinned }),
  ]);
}

export interface BuildProjectMoreMenuItemsInput {
  isPinned: boolean;
  trellisEnabled?: boolean;
  trellisReady?: boolean;
  onAddRepositoryToProject?: boolean;
  onOpenProjectDirectory?: boolean;
  onConfigureSddMode?: boolean;
  onNewPaneSession?: boolean;
  onOpenSplitSession?: boolean;
  onOpenScheduledTasksForProject?: boolean;
  onOpenExecutableTasksForProject?: boolean;
  onReconcileProject?: boolean;
  onOpenProjectInEditor?: boolean;
  onOpenProjectInTerminal?: boolean;
  projectOpenAppId?: string | null;
}

/** Workspace 行「更多」菜单，按功能分组。 */
export function buildProjectMoreMenuItems(input: BuildProjectMoreMenuItemsInput): MenuProps["items"] {
  const {
    isPinned,
    trellisEnabled = false,
    onAddRepositoryToProject,
    onOpenProjectDirectory,
    onConfigureSddMode,
    onNewPaneSession,
    onOpenSplitSession,
    onOpenScheduledTasksForProject,
    onOpenExecutableTasksForProject,
    onReconcileProject,
    onOpenProjectInEditor,
    onOpenProjectInTerminal,
    projectOpenAppId,
  } = input;

  return sidebarMenuWithSectionsAndDanger(
    [
      sidebarMenuSection([
        { key: "pin", label: isPinned ? "取消置顶" : "置顶" },
        { key: "rename", label: "重命名工作区" },
        onAddRepositoryToProject ? { key: "add-repository", label: "关联仓库" } : null,
      ]),
      sidebarMenuSection(
        repositoryOpenMenuItems({
          directoryKey: "open-directory",
          onOpenDirectory: Boolean(onOpenProjectDirectory),
          onOpenInEditor: Boolean(onOpenProjectInEditor),
          onOpenInTerminal: Boolean(onOpenProjectInTerminal),
          scopeOpenAppId: projectOpenAppId,
        }),
      ),
      onNewPaneSession || onOpenSplitSession
        ? sidebarMenuSection([
            onNewPaneSession ? { key: "new-session", label: "新建会话" } : null,
            onOpenSplitSession ? { key: "open-split-session", label: "分屏打开会话" } : null,
          ])
        : null,
      sidebarMenuSection([
        openAppConfigureMenuItem(projectOpenAppId),
        onConfigureSddMode ? { key: "sdd-mode", label: "配置 Claude 插件" } : null,
        onReconcileProject
          ? {
              key: "reconcile-submenu",
              label: "重新初始化",
              popupClassName: "app-sidebar-more-menu-submenu",
              children: [
                { key: "reconcile-repos", label: "仅同步仓库" },
                { key: "reconcile-repos-graphs", label: "同步并重绘流程图（草稿）" },
              ],
            }
          : null,
      ]),
      sidebarMenuSection(
        repositoryTaskMenuItems({
          trellisEnabled,
          requirementsLabel: "工作区需求",
          onOpenRequirements: trellisEnabled,
          onOpenScheduledTasks: Boolean(onOpenScheduledTasksForProject),
          onOpenExecutableTasks: Boolean(onOpenExecutableTasksForProject),
        }),
      ),
    ],
    [{ key: "delete", label: "删除工作区", danger: true }],
  );
}

export interface BuildProjectRepositoryMoreMenuItemsInput {
  trellisEnabled?: boolean;
  trellisReady?: boolean;
  trellisRootActionEnabled?: boolean;
  onConfigureRepositoryIconBadge?: boolean;
  onOpenRepositoryMainOwner?: boolean;
  /** 仓库智能体（多仓库协作）绑定管理；仅工作区内仓库可绑定。 */
  onOpenCollabAgents?: boolean;
  onConfigureSddMode?: boolean;
  /** 仓库运行指令（顶栏运行指令同款） */
  onMainSessionRun?: boolean;
  runCommandRunning?: boolean;
  runRowPinned?: boolean;
  onNewPaneSession?: boolean;
  onOpenSplitSession?: boolean;
  onOpenScheduledTasks?: boolean;
  onOpenRequirements?: boolean;
  onOpenExecutableTasks?: boolean;
  onOpenRepositoryInTerminal?: boolean;
  onConfigureTerminalPreExec?: boolean;
  repositoryOpenAppId?: string | null;
  directoryShortcut?: string;
  onOpenHarnessEvolution?: boolean;
  harnessEvolutionEnabled?: boolean;
  harnessPendingReviewCount?: number;
}

/** 项目内仓库行「更多」菜单，按功能分组。 */
export function buildProjectRepositoryMoreMenuItems(
  input: BuildProjectRepositoryMoreMenuItemsInput,
): MenuProps["items"] {
  const {
    onConfigureRepositoryIconBadge,
    onOpenRepositoryMainOwner,
    onOpenCollabAgents,
    trellisEnabled = false,
    trellisReady = false,
    trellisRootActionEnabled = trellisEnabled,
    onConfigureSddMode,
    onMainSessionRun,
    runCommandRunning = false,
    runRowPinned = false,
    onNewPaneSession,
    onOpenSplitSession,
    onOpenScheduledTasks,
    onOpenRequirements,
    onOpenExecutableTasks,
    onOpenRepositoryInTerminal,
    onConfigureTerminalPreExec = false,
    repositoryOpenAppId,
    onOpenHarnessEvolution,
    harnessEvolutionEnabled = false,
    harnessPendingReviewCount = 0,
  } = input;

  const openItems = repositoryOpenMenuItems({
    directoryShortcut: input.directoryShortcut,
    onOpenInTerminal: Boolean(onOpenRepositoryInTerminal),
    includeBrowser: true,
    onNewPaneSession: Boolean(onNewPaneSession),
    onOpenSplitSession: Boolean(onOpenSplitSession),
    scopeOpenAppId: repositoryOpenAppId,
  });
  const sessionKeys = new Set(["new-session", "open-split-session"]);
  const sessionItems = openItems.filter(
    (item) => item != null && typeof item === "object" && "key" in item && sessionKeys.has(String(item.key)),
  );
  const accessItems = openItems.filter(
    (item) => item != null && typeof item === "object" && "key" in item && !sessionKeys.has(String(item.key)),
  );

  return sidebarMenuWithSectionsAndDanger(
    [
      onOpenCollabAgents
        ? sidebarMenuSection([
            { key: "collab-agents", label: "添加仓库智能体" },
            { key: "collab-sharing", label: "项目协作与共享…" },
          ])
        : null,
      sidebarMenuSection(accessItems),
      sessionItems.length > 0 ? sidebarMenuSection(sessionItems) : null,
      sidebarMenuSection(
        repositoryConfigureMenuItems({
          onConfigureRepositoryIconBadge,
          onOpenRepositoryMainOwner,
          onOpenCollabAgents: false,
          onConfigureSddMode,
          onConfigureTerminalPreExec: onConfigureTerminalPreExec && showRepositoryTerminalOpenMenuItem(),
          scopeOpenAppId: repositoryOpenAppId,
          onMainSessionRun,
          runCommandRunning,
          runRowPinned,
          onOpenHarnessEvolution,
          harnessEvolutionEnabled,
          harnessPendingReviewCount,
          trellisRootActionEnabled,
          trellisReady,
        }),
      ),
      sidebarMenuSection(
        repositoryTaskMenuItems({
          trellisEnabled,
          onOpenRequirements,
          onOpenScheduledTasks: Boolean(onOpenScheduledTasks),
          onOpenExecutableTasks: Boolean(onOpenExecutableTasks),
        }),
      ),
    ],
    [{ key: "detach", label: "移出工作区", danger: true }],
  );
}

export interface BuildFloatingRepositoryMoreMenuItemsInput {
  joinableProjects: Workspace[];
  trellisEnabled?: boolean;
  trellisReady?: boolean;
  onConfigureRepositoryIconBadge?: boolean;
  onOpenRepositoryMainOwner?: boolean;
  onConfigureSddMode?: boolean;
  onMainSessionRun?: boolean;
  runCommandRunning?: boolean;
  runRowPinned?: boolean;
  onNewPaneSession?: boolean;
  onOpenSplitSession?: boolean;
  onOpenScheduledTasks?: boolean;
  onOpenRequirements?: boolean;
  onOpenExecutableTasks?: boolean;
  onPromoteToNewProject?: boolean;
  onJoinExistingProject?: boolean;
  onHide?: boolean;
  onOpenRepositoryInTerminal?: boolean;
  onConfigureTerminalPreExec?: boolean;
  /** 重命名仓库侧栏显示名。 */
  onRenameRepository?: boolean;
  /** 重新绑定仓库目录。 */
  onRebindRepositoryPath?: boolean;
  repositoryOpenAppId?: string | null;
  directoryShortcut?: string;
  /** 打开当前仓库的协作智能体弹窗，支持独立仓库。 */
  onOpenCollabAgents?: boolean;
  onOpenHarnessEvolution?: boolean;
  harnessEvolutionEnabled?: boolean;
  harnessPendingReviewCount?: number;
  /** 允许从该仓库发起新建多仓工作区。 */
  onCreateMultiRepoWorkspace?: boolean;
  /** 可将该仓库加入的已有 multi-repo 工作区列表。 */
  joinableMultiRepoWorkspaces?: { id: string; name: string }[];
}

/** 游离仓库行「更多」菜单，按功能分组。 */
export function buildFloatingRepositoryMoreMenuItems(
  input: BuildFloatingRepositoryMoreMenuItemsInput,
): MenuProps["items"] {
  const {
    joinableProjects,
    trellisEnabled = false,
    trellisReady = false,
    onConfigureRepositoryIconBadge,
    onOpenRepositoryMainOwner,
    onOpenScheduledTasks,
    onOpenRequirements,
    onOpenExecutableTasks,
    onPromoteToNewProject,
    onJoinExistingProject,
    onConfigureTerminalPreExec = false,
    onRenameRepository,
    onRebindRepositoryPath,
    onMainSessionRun,
    runCommandRunning = false,
    runRowPinned = false,
    repositoryOpenAppId,
    onOpenCollabAgents,
    onOpenHarnessEvolution,
    harnessEvolutionEnabled = false,
    harnessPendingReviewCount = 0,
    onCreateMultiRepoWorkspace = false,
    joinableMultiRepoWorkspaces = [],
  } = input;

  const openItems = repositoryOpenMenuItems({
    directoryShortcut: input.directoryShortcut,
    onOpenInEditor: false,
    onOpenInTerminal: false,
    includeBrowser: true,
    onNewPaneSession: false,
    onOpenSplitSession: false,
    scopeOpenAppId: repositoryOpenAppId,
  });
  const sessionKeys = new Set(["new-session", "open-split-session"]);
  const sessionItems = openItems.filter(
    (item) => item != null && typeof item === "object" && "key" in item && sessionKeys.has(String(item.key)),
  );
  const accessItems = openItems.filter(
    (item) => item != null && typeof item === "object" && "key" in item && !sessionKeys.has(String(item.key)),
  );

  const joinChildren: MenuItem[] = joinableProjects.map((project) => ({
    key: `join-${project.id}`,
    label: project.name,
  }));
  const joinMultiRepoChildren: MenuItem[] = joinableMultiRepoWorkspaces.map((ws) => ({
    key: `join-multi-repo-${ws.id}`,
    label: ws.name,
  }));

  return sidebarMenuWithSectionsAndDanger(
    [
      sidebarMenuSection([
        { key: "add-group", label: "添加群组" },
        onOpenCollabAgents ? { key: "collab-agents", label: "添加仓库智能体" } : null,
        onCreateMultiRepoWorkspace ? { key: "create-multi-repo", label: "组建多仓工作区…" } : null,
        joinMultiRepoChildren.length > 0
          ? {
              key: "join-multi-repo",
              label: "加入多仓工作区",
              popupClassName: "app-sidebar-more-menu-submenu",
              children: joinMultiRepoChildren,
            }
          : null,
      ]),
      sidebarMenuSection([
        ...accessItems,
        onRenameRepository ? { key: "rename", label: "重命名" } : null,
        onRebindRepositoryPath ? { key: "rebind-path", label: "重新绑定目录…" } : null,
      ]),
      sessionItems.length > 0 ? sidebarMenuSection(sessionItems) : null,
      sidebarMenuSection(
        repositoryConfigureMenuItems({
          onConfigureRepositoryIconBadge,
          onOpenRepositoryMainOwner,
          mainOwnerLabel: "主 Owner 智能体…",
          onConfigureTerminalPreExec: onConfigureTerminalPreExec && showRepositoryTerminalOpenMenuItem(),
          scopeOpenAppId: repositoryOpenAppId,
          onMainSessionRun,
          runCommandRunning,
          runRowPinned,
          onOpenHarnessEvolution,
          harnessEvolutionEnabled,
          harnessPendingReviewCount,
          trellisRootActionEnabled: trellisEnabled,
          trellisReady,
        }),
      ),
      sidebarMenuSection(
        repositoryTaskMenuItems({
          trellisEnabled,
          onOpenRequirements,
          onOpenScheduledTasks: Boolean(onOpenScheduledTasks),
          onOpenExecutableTasks: Boolean(onOpenExecutableTasks),
        }),
      ),
      sidebarMenuSection([
        onPromoteToNewProject ? { key: "promote", label: "升格为工作区…" } : null,
        onJoinExistingProject && joinChildren.length > 0
          ? {
              key: "join",
              label: "加入工作区",
              popupClassName: "app-sidebar-more-menu-submenu",
              children: joinChildren,
            }
          : null,
      ]),
    ],
    [{ key: "remove", label: "移除仓库", danger: true }],
  );
}
