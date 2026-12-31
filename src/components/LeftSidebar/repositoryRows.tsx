import { createRepositoryGroup } from "../../stores/collabGroupNavigationStore";
import {
  addRepositoriesToMultiRepoWorkspace,
  openCreateMultiRepoWorkspaceModal,
  useMultiRepoWorkspaceStore,
} from "../../stores/multiRepoWorkspaceStore";
import { memo, Suspense, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useRepositoryShortcutHints } from "../../hooks/useRepositoryShortcutHints";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { getKnownOpenAppIcon } from "../OpenAppMenu/openAppIcons";
import { UserOutlined } from "@ant-design/icons";
import { App as AntdApp, Input, Modal, Popconfirm, Popover, Spin } from "antd";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import type { Repository, StandaloneRepo, Workspace } from "../../types";
import { repositoryFolderBasename, repositorySidebarDisplayName } from "../../utils/repositoryType";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import {
  buildEditorContextMenuItems,
  parseGlobalOpenAppMenuKey,
  parseOpenAppConfigureMenuKey,
  repositoryEditorOpenMenuLabel,
  resolveEffectiveOpenAppId,
} from "../../utils/openAppScope";
import { setOpenAppPreference, useOpenAppPreference } from "../../services/openAppPreference";
import { repositoryTerminalOpenAppIcon, repositoryTerminalOpenMenuLabel } from "../../utils/repositoryTerminalOpenMenu";
import {
  clearWorkspaceExternalTerminalPreExecCommand,
  formatPreExecCommandPreview,
  splitPreExecCommandLines,
  useExternalTerminalPreExecCommand,
  writeWorkspaceExternalTerminalPreExecCommand,
} from "../../services/externalTerminalPreExecCommand";
import { tryOpenWorkspaceInDefaultTerminalWithCommand } from "../../services/openWorkspaceWithTerminalPreference";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { reorderRepositoryIdsForDrop } from "./repositoryReorder";
import { useWorkspaceHoverPrefetch } from "./useWorkspaceHoverPrefetch";
import { prefetchRepositoryWorkspace } from "../../services/repositoryWorkspacePrefetch";
import { pickFolder } from "../../services/repository";
import {
  handleRepositoryRowPointerDown,
  isKeyboardRepositoryRowClick,
  isRepositoryRowNestedActionTarget,
} from "./repositoryRowPointerActivate";
import { FLAT_WORKSPACE_DRAG_SOURCE_ID } from "../../utils/workspaceRepositoryOrder";

export interface RepositoryReorderUi {
  dragHandleEnabled: boolean;
  rowReorderEnabled: boolean;
  dropHint: { anchorRepositoryId: number; placement: "before" | "after" } | null;
  foreignDropRowId: number | null;
  onDragStartHandle: (e: React.DragEvent) => void;
  onDragEndHandle: () => void;
  onDragOverRow: (e: React.DragEvent) => void;
  onDragLeaveRow: (e: React.DragEvent) => void;
  onDropRow: (e: React.DragEvent) => void;
}

import {
  buildFloatingRepositoryMoreMenuItems,
  buildProjectRepositoryMoreMenuItems,
} from "./sidebarMoreMenuItems";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import {
  ExecutableTasksIcon,
  MoreIcon,
  OpenInEditorIcon,
  OpenInTerminalIcon,
  SplitPaneIcon,
  RepositorySidebarIcon,
  RepoDragHandleIcon,
  ScheduledTasksIcon,
  RequirementIcon,
} from "./SidebarIcons";
import { ExplorerTreeChevron, ExplorerTreeFolderIcon } from "../GitPanel/explorerTreeChrome";
import { useIsRepositoryRunCommandRunning } from "../../hooks/useIsRepositoryRunCommandRunning";
import {
  toggleRepositoryRunCommandRowPinned,
  type RepositoryRunCommandRowPinnedMap,
} from "../../services/repositoryRunCommandRowActionPreference";
import { RunningMainSessionDot } from "./RunningMainSessionDot";
import { RepositoryGitDirtyIndicator } from "./RepositoryGitDirtyIndicator";
import { openCollabAgentScope, openCollabProjectSharing } from "../../stores/collabUiStore";
import {
  openHarnessEvolutionDrawer,
  useRepoHarnessEvolutionEnabled,
  useRepoPendingReviewCount,
} from "../../stores/harnessEvolutionStore";
import { RepositorySddStackBadge } from "./RepositorySddStackBadge";

function repositoryTrellisEntrypointsEnabled(repository: Repository, trellisReady: boolean): boolean {
  return repository.sddMode !== "off" && (trellisReady || repository.sddMode !== "project_owned");
}

function RunCommandStopIcon() {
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
        fillOpacity="0.12"
      />
    </svg>
  );
}

function RunCommandStartIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <polygon
        points="6 4 19 12 6 20"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="currentColor"
        fillOpacity="0.12"
      />
    </svg>
  );
}

/** 仓库行快捷区：运行指令启动 / 停止（运行菜单内可开启仓库行显示）。 */
function RepositoryRunCommandRowActions({
  repositoryId,
  pinned,
  onStart,
  onStop,
}: {
  repositoryId: number;
  pinned: boolean;
  onStart?: () => void;
  onStop?: () => void;
}) {
  const running = useIsRepositoryRunCommandRunning(repositoryId);

  if (!pinned) {
    if (!running || !onStop) return null;
    return (
      <DeferredHoverTooltip title="停止运行">
        <button
          title="停止运行"
          type="button"
          className="app-repository-action app-repository-action--run-stop"
          aria-label="停止运行"
          onClick={(event) => {
            event.stopPropagation();
            onStop();
          }}
        >
          <RunCommandStopIcon />
        </button>
      </DeferredHoverTooltip>
    );
  }

  if (running) {
    if (!onStop) return null;
    return (
      <DeferredHoverTooltip title="停止运行">
        <button
          title="停止运行"
          type="button"
          className="app-repository-action app-repository-action--run-stop"
          aria-label="停止运行"
          onClick={(event) => {
            event.stopPropagation();
            onStop();
          }}
        >
          <RunCommandStopIcon />
        </button>
      </DeferredHoverTooltip>
    );
  }

  if (!onStart) return null;
  return (
    <DeferredHoverTooltip title="启动">
      <button
        title="启动"
        type="button"
        className="app-repository-action app-repository-action--run-start"
        aria-label="启动"
        onClick={(event) => {
          event.stopPropagation();
          onStart();
        }}
      >
        <RunCommandStartIcon />
      </button>
    </DeferredHoverTooltip>
  );
}

export const SidebarScheduledTasksAction = memo(function SidebarScheduledTasksAction({
  totalCount,
  enabledCount,
  onOpen,
  variant = "repo",
}: {
  totalCount: number;
  enabledCount: number;
  onOpen: () => void;
  variant?: "repo" | "project";
}) {
  if (totalCount <= 0) return null;

  const badgeLabel = enabledCount > 99 ? "99+" : String(enabledCount);
  const tooltipTitle =
    enabledCount > 0
      ? `${enabledCount} 个激活的定时任务（共 ${totalCount} 个）`
      : `已配置 ${totalCount} 个定时任务（均未启用）`;
  const ariaLabel =
    enabledCount > 0
      ? `定时任务（${enabledCount} 个激活，共 ${totalCount} 个）`
      : `定时任务（共 ${totalCount} 个，均未启用）`;

  return (
    <DeferredHoverTooltip title={tooltipTitle}>
      <button
        title={ariaLabel}
        type="button"
        className={`app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--scheduled-tasks${variant === "project" ? " app-repository-action--project-quick" : ""}`}
        aria-label={ariaLabel}
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
      >
        <span className="app-repository-action-icon-wrap">
          <ScheduledTasksIcon />
          {enabledCount > 0 ? (
            <span className="app-repository-action-count-badge">{badgeLabel}</span>
          ) : null}
        </span>
      </button>
    </DeferredHoverTooltip>
  );
});

export const SidebarRequirementAction = memo(function SidebarRequirementAction({
  unsplitCount,
  onOpen,
  variant = "repo",
}: {
  unsplitCount: number;
  onOpen: () => void;
  /** project = 工作区需求（可跨仓下发）；repo = 本仓库需求 */
  variant?: "repo" | "project";
}) {
  if (unsplitCount <= 0) return null;

  const badgeLabel = unsplitCount > 99 ? "99+" : String(unsplitCount);
  const scopeLabel = variant === "project" ? "工作区需求" : "仓库需求";
  const tooltip = `${scopeLabel}：${unsplitCount} 条尚未生成任务`;

  return (
    <DeferredHoverTooltip title={tooltip}>
      <button
        title={`${scopeLabel}（${unsplitCount} 条尚未生成任务）`}
        type="button"
        className={`app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--requirement${variant === "project" ? " app-repository-action--project-quick" : ""}`}
        aria-label={`${scopeLabel}（${unsplitCount} 条尚未生成任务）`}
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
      >
        <span className="app-repository-action-icon-wrap">
          <RequirementIcon />
          <span className="app-repository-action-count-badge app-repository-action-count-badge--requirement">
            {badgeLabel}
          </span>
        </span>
      </button>
    </DeferredHoverTooltip>
  );
});

export const SidebarExecutableTasksAction = memo(function SidebarExecutableTasksAction({
  executableCount,
  onOpen,
  variant = "repo",
}: {
  executableCount: number;
  onOpen: () => void;
  variant?: "repo" | "project";
}) {
  if (executableCount <= 0) return null;

  const badgeLabel = executableCount > 99 ? "99+" : String(executableCount);

  return (
    <DeferredHoverTooltip title={`${executableCount} 个可执行任务`}>
      <button
        title={`可执行任务（${executableCount} 个）`}
        type="button"
        className={`app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--executable-tasks${variant === "project" ? " app-repository-action--project-quick" : ""}`}
        aria-label={`可执行任务（${executableCount} 个）`}
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
      >
        <span className="app-repository-action-icon-wrap">
          <ExecutableTasksIcon />
          <span className="app-repository-action-count-badge app-repository-action-count-badge--executable">
            {badgeLabel}
          </span>
        </span>
      </button>
    </DeferredHoverTooltip>
  );
});

export const OpenInEditorAction = memo(function OpenInEditorAction({
  onOpen,
  scopeOpenAppId,
  label,
  onConfigureOpenApp,
  menuOpen,
  onMenuOpenChange,
}: {
  onOpen: () => void;
  scopeOpenAppId?: string | null;
  label?: string;
  onConfigureOpenApp?: (openAppId: string | null) => void;
  menuOpen?: boolean;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const globalOpenAppId = useOpenAppPreference();
  const [internalOpen, setInternalOpen] = useState(false);
  const isMenuControlled = menuOpen !== undefined;
  const dropdownOpen = isMenuControlled ? menuOpen : internalOpen;
  const setDropdownOpen = useCallback(
    (nextOpen: boolean) => {
      if (!isMenuControlled) setInternalOpen(nextOpen);
      onMenuOpenChange?.(nextOpen);
    },
    [isMenuControlled, onMenuOpenChange],
  );
  const canConfigure = Boolean(onConfigureOpenApp);
  const resolvedLabel = label ?? repositoryEditorOpenMenuLabel(scopeOpenAppId);
  const tooltipTitle = canConfigure ? `${resolvedLabel}（右键切换 IDE）` : resolvedLabel;
  const editorIconSrc = getKnownOpenAppIcon(resolveEffectiveOpenAppId(scopeOpenAppId));
  const menuItems = useMemo(
    () => (canConfigure ? buildEditorContextMenuItems(scopeOpenAppId) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- globalOpenAppId 变化时刷新全局默认勾选态
    [canConfigure, scopeOpenAppId, globalOpenAppId],
  );
  const handleMenuClick = useCallback(
    ({ key }: { key: string }) => {
      const globalTargetId = parseGlobalOpenAppMenuKey(key);
      if (globalTargetId) {
        void setOpenAppPreference(globalTargetId);
        return;
      }
      const openAppId = parseOpenAppConfigureMenuKey(key);
      if (openAppId !== undefined) {
        onConfigureOpenApp?.(openAppId);
      }
    },
    [onConfigureOpenApp],
  );

  const buttonNode = (
    <DeferredHoverTooltip title={dropdownOpen ? "" : tooltipTitle}>
      <button
        title={dropdownOpen ? undefined : tooltipTitle}
        type="button"
        className="app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--editor"
        aria-label={tooltipTitle}
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
      >
        {editorIconSrc ? (
          <img className="app-repository-action-open-app-icon" src={editorIconSrc} alt="" aria-hidden />
        ) : (
          <OpenInEditorIcon />
        )}
      </button>
    </DeferredHoverTooltip>
  );

  if (!canConfigure) {
    return buttonNode;
  }

  return (
    <SidebarMoreMenuDropdown
      items={menuItems}
      onMenuClick={handleMenuClick}
      trigger={["contextMenu"]}
      placement="bottomRight"
      open={dropdownOpen}
      onOpenChange={setDropdownOpen}
    >
      {buttonNode}
    </SidebarMoreMenuDropdown>
  );
});

const ExternalTerminalCommandPopoverLazy = lazyWithRetry(() =>
  import("../ClaudeSessions/ExternalTerminalCommandPopover").then((module) => ({
    default: module.ExternalTerminalCommandPopover,
  })),
);
const ExternalTerminalCommandPickerLazy = lazyWithRetry(() =>
  import("../ClaudeSessions/ExternalTerminalCommandPopover").then((module) => ({
    default: module.ExternalTerminalCommandPicker,
  })),
);

export const OpenInTerminalAction = memo(function OpenInTerminalAction({
  onOpen,
  workspacePath,
  label = repositoryTerminalOpenMenuLabel(),
  configOpen,
  onConfigOpenChange,
}: {
  onOpen: () => void;
  workspacePath?: string;
  label?: string;
  configOpen?: boolean;
  onConfigOpenChange?: (open: boolean) => void;
}) {
  const { message } = AntdApp.useApp();
  const terminalIconSrc = repositoryTerminalOpenAppIcon();
  const [internalConfigOpen, setInternalConfigOpen] = useState(false);
  const [choiceOpen, setChoiceOpen] = useState(false);
  const configPopoverOpen = configOpen !== undefined ? configOpen : internalConfigOpen;
  const setConfigPopoverOpen = onConfigOpenChange ?? setInternalConfigOpen;
  const popoverOpen = configPopoverOpen || choiceOpen;
  const trimmedPath = workspacePath?.trim() ?? "";
  const preExec = useExternalTerminalPreExecCommand(trimmedPath);
  const preExecCommands = splitPreExecCommandLines(preExec.command);
  const preview = formatPreExecCommandPreview(preExec.command);
  const hasCommandChoices = preExecCommands.length > 1;
  const closePopover = () => {
    setChoiceOpen(false);
    setConfigPopoverOpen(false);
  };
  const tooltipTitle = !trimmedPath
    ? label
    : preExec.source === "workspace"
      ? `${label} · 预执行：${preview}（${hasCommandChoices ? "左键选择执行，右键配置" : "右键配置"}）`
      : preExec.source === "global"
        ? `${label} · 全局预执行：${preview}（${hasCommandChoices ? "左键选择执行，右键覆盖" : "右键覆盖"}）`
        : `${label}（右键配置预执行命令）`;
  const hasWorkspaceOverride = preExec.source === "workspace";

  const runTerminalCommand = (command: string) => {
    closePopover();
    void tryOpenWorkspaceInDefaultTerminalWithCommand(trimmedPath, command).then((result) => {
      if (!result.ok) message.warning(result.message);
    });
  };

  const buttonNode = (
    <DeferredHoverTooltip title={tooltipTitle} open={popoverOpen ? false : undefined}>
      <button
        title={tooltipTitle}
        type="button"
        className={`app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--terminal${hasWorkspaceOverride ? " app-repository-action--terminal-configured" : ""}`}
        aria-label={tooltipTitle}
        onClick={(e) => {
          e.stopPropagation();
          if (hasCommandChoices) {
            setChoiceOpen(true);
            return;
          }
          onOpen();
        }}
        onContextMenu={(e) => {
          if (!trimmedPath) return;
          e.preventDefault();
          e.stopPropagation();
          setConfigPopoverOpen(true);
        }}
      >
        {terminalIconSrc ? (
          <img className="app-repository-action-open-app-icon" src={terminalIconSrc} alt="" aria-hidden />
        ) : (
          <OpenInTerminalIcon />
        )}
      </button>
    </DeferredHoverTooltip>
  );

  if (!trimmedPath) {
    return buttonNode;
  }

  return (
    <Popover
      trigger={[]}
      placement="rightTop"
      open={popoverOpen}
      onOpenChange={(open) => {
        if (!open) closePopover();
      }}
      destroyOnHidden
      classNames={{ root: "app-run-command-popover" }}
      content={
        popoverOpen ? (
          <Suspense fallback={<Spin size="small" />}>
            {choiceOpen && !configPopoverOpen ? (
              <ExternalTerminalCommandPickerLazy
                workspacePath={trimmedPath}
                command={preExec.command}
                source={preExec.source}
                onRun={runTerminalCommand}
                onConfigure={() => {
                  setChoiceOpen(false);
                  setConfigPopoverOpen(true);
                }}
                onClose={closePopover}
              />
            ) : (
              <ExternalTerminalCommandPopoverLazy
                workspacePath={trimmedPath}
                initialCommand={preExec.workspaceCommand}
                globalDefaultCommand={preExec.globalCommand}
                onSave={(value) => {
                  writeWorkspaceExternalTerminalPreExecCommand(trimmedPath, value);
                }}
                onClear={() => {
                  clearWorkspaceExternalTerminalPreExecCommand(trimmedPath);
                }}
                onClose={closePopover}
              />
            )}
          </Suspense>
        ) : null
      }
    >
      {buttonNode}
    </Popover>
  );
});

/** 仅比较与当前行渲染相关的拖拽排序字段，避免每次父级重渲染新建对象破坏 React.memo。 */
function repositoryReorderEqualForRow(
  prev: RepositoryReorderUi | undefined,
  next: RepositoryReorderUi | undefined,
  repoId: number,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (prev.dragHandleEnabled !== next.dragHandleEnabled) return false;
  if (prev.rowReorderEnabled !== next.rowReorderEnabled) return false;
  const prevDropHere =
    prev.dropHint?.anchorRepositoryId === repoId ? prev.dropHint.placement : null;
  const nextDropHere =
    next.dropHint?.anchorRepositoryId === repoId ? next.dropHint.placement : null;
  if (prevDropHere !== nextDropHere) return false;
  if ((prev.foreignDropRowId === repoId) !== (next.foreignDropRowId === repoId)) return false;
  return true;
}

function repositoryRowPropsEqual(
  prev: Parameters<typeof RepositoryRowInner>[0],
  next: Parameters<typeof RepositoryRowInner>[0],
): boolean {
  if (prev.repository.id !== next.repository.id) return false;
  if (prev.repository !== next.repository) {
    const a = prev.repository;
    const b = next.repository;
    if (
      a.path !== b.path ||
      a.name !== b.name ||
      a.repositoryType !== b.repositoryType ||
      a.iconDisplayName !== b.iconDisplayName ||
      a.displayName !== b.displayName ||
      a.iconColor !== b.iconColor ||
      a.mainOwnerAgentName !== b.mainOwnerAgentName ||
      a.openAppId !== b.openAppId ||
      a.sddMode !== b.sddMode
    ) {
      return false;
    }
  }
  if (prev.project.id !== next.project.id) return false;
  if (prev.project.sddMode !== next.project.sddMode) return false;
  if (prev.showRepositoryIconBadgesInWorkspaceList !== next.showRepositoryIconBadgesInWorkspaceList) {
    return false;
  }
  if (prev.isActiveRepository !== next.isActiveRepository) return false;
  if (prev.trellisReady !== next.trellisReady) return false;
  if (prev.scheduledTasksTotalCount !== next.scheduledTasksTotalCount) return false;
  if (prev.scheduledTasksEnabledCount !== next.scheduledTasksEnabledCount) return false;
  if (prev.requirementUnsplitCount !== next.requirementUnsplitCount) return false;
  if (prev.executableTaskCount !== next.executableTaskCount) return false;
  if (prev.mainSessionRunning !== next.mainSessionRunning) return false;
  if (prev.pinnedRunCommandRowActions !== next.pinnedRunCommandRowActions) return false;
  if (Boolean(prev.onConfigureRepositoryOpenApp) !== Boolean(next.onConfigureRepositoryOpenApp)) {
    return false;
  }
  if (!repositoryReorderEqualForRow(prev.repositoryReorder, next.repositoryReorder, next.repository.id)) {
    return false;
  }
  return true;
}

function RepositoryRowInner({
  project,
  repository,
  showRepositoryIconBadgesInWorkspaceList = false,
  isActiveRepository,
  onRepositorySelect,
  onDetachFromProject,
  onOpenInFinder,
  onOpenInTerminal,
  onOpenRepositoryInBrowser,
  onOpenRepositoryInEditor,
  onConfigureRepositoryOpenApp,
  onOpenRepositoryMainOwner,
  onConfigureRepositoryIconBadge,
  onConfigureSddMode,
  onConfigureRepositoryMainSessionRun,
  onNewPaneSession,
  onOpenSplitSession,
  repositoryReorder,
  trellisReady = false,
  scheduledTasksTotalCount = 0,
  scheduledTasksEnabledCount = 0,
  requirementUnsplitCount = 0,
  executableTaskCount = 0,
  onOpenScheduledTasks,
  onOpenRequirements,
  onOpenExecutableTasks,
  onStartRepositoryRunCommand,
  onStopRepositoryRunCommand,
  mainSessionRunning = false,
  onStopMainSession,
  pinnedRunCommandRowActions = false,
}: {
  project: Workspace;
  repository: Repository;
  showRepositoryIconBadgesInWorkspaceList?: boolean;
  isActiveRepository: boolean;
  onRepositorySelect: (id: number | null) => void;
  onDetachFromProject: (projectId: string, repositoryId: number) => void;
  onOpenInFinder: (repository: Repository) => void;
  onOpenInTerminal?: (repository: Repository) => void;
  onOpenRepositoryInBrowser: (repository: Repository) => void;
  onOpenRepositoryInEditor: (repository: Repository) => void;
  onConfigureRepositoryOpenApp?: (repository: Repository, openAppId: string | null) => void;
  onOpenRepositoryMainOwner?: (repository: Repository) => void;
  onConfigureRepositoryIconBadge?: (repository: Repository) => void;
  onConfigureSddMode?: (repository: Repository) => void;
  onConfigureRepositoryMainSessionRun?: (repository: Repository) => void;
  onNewPaneSession?: (repository: Repository) => void;
  onOpenSplitSession?: (repository: Repository) => void;
  repositoryReorder?: RepositoryReorderUi;
  trellisReady?: boolean;
  scheduledTasksTotalCount?: number;
  scheduledTasksEnabledCount?: number;
  requirementUnsplitCount?: number;
  executableTaskCount?: number;
  onOpenScheduledTasks?: (repository: Repository) => void;
  onOpenRequirements?: (repository: Repository) => void;
  onOpenExecutableTasks?: (repository: Repository) => void;
  onStartRepositoryRunCommand?: (repository: Repository) => void;
  onStopRepositoryRunCommand?: (repository: Repository) => void;
  mainSessionRunning?: boolean;
  onStopMainSession?: () => void;
  pinnedRunCommandRowActions?: boolean;
}) {
  const { copy } = useCopyToClipboard();
  const { message } = AntdApp.useApp();
  const copyRepositoryPath = async () => {
    if (await copy(repository.path)) message.success("仓库路径已复制");
  };
  const runCommandRunning = useIsRepositoryRunCommandRunning(repository.id);
  const hoverPrefetch = useWorkspaceHoverPrefetch(() => prefetchRepositoryWorkspace(repository.path), repository.path);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [terminalPreExecOpen, setTerminalPreExecOpen] = useState(false);
  const harnessEvolutionEnabled = useRepoHarnessEvolutionEnabled(repository.path);
  const harnessPendingReviewCount = useRepoPendingReviewCount(repository.path);
  const workspaceTrellisEnabled = project.sddMode !== "project_owned" || trellisReady;
  const shortcutHints = useRepositoryShortcutHints();
  const moreItems = buildProjectRepositoryMoreMenuItems({
    directoryShortcut: isActiveRepository ? shortcutHints.directory : undefined,
    trellisEnabled: workspaceTrellisEnabled,
    trellisReady,
    trellisRootActionEnabled: false,
    onOpenRepositoryMainOwner: Boolean(onOpenRepositoryMainOwner),
    onOpenCollabAgents: true,
    onConfigureRepositoryIconBadge: Boolean(onConfigureRepositoryIconBadge),
    onConfigureSddMode: Boolean(onConfigureSddMode),
    onMainSessionRun: true,
    runCommandRunning,
    runRowPinned: pinnedRunCommandRowActions,
    onNewPaneSession: Boolean(onNewPaneSession),
    onOpenSplitSession: Boolean(onOpenSplitSession),
    onOpenRepositoryInTerminal: Boolean(onOpenInTerminal),
    onConfigureTerminalPreExec: Boolean(onOpenInTerminal),
    onOpenScheduledTasks: Boolean(onOpenScheduledTasks),
    onOpenRequirements: Boolean(onOpenRequirements),
    onOpenExecutableTasks: Boolean(onOpenExecutableTasks),
    repositoryOpenAppId: repository.openAppId,
    onOpenHarnessEvolution: true,
    harnessEvolutionEnabled,
    harnessPendingReviewCount,
  });

  const dropRowClass =
    repositoryReorder?.rowReorderEnabled && repositoryReorder.dropHint?.anchorRepositoryId === repository.id
      ? repositoryReorder.dropHint.placement === "before"
        ? " app-repository-row--drop-before"
        : " app-repository-row--drop-after"
      : "";
  const foreignDropClass =
    repositoryReorder?.foreignDropRowId === repository.id ? " app-repository-row--foreign-drop" : "";
  const hasMainOwner = Boolean(repository.mainOwnerAgentName?.trim());
  const showActiveRepository = isActiveRepository;

  return (
    <div
      className={`app-repository-row${dropRowClass}${foreignDropClass}`}
      onDragOver={repositoryReorder?.dragHandleEnabled ? repositoryReorder.onDragOverRow : undefined}
      onDragLeave={repositoryReorder?.dragHandleEnabled ? repositoryReorder.onDragLeaveRow : undefined}
      onDrop={repositoryReorder?.dragHandleEnabled ? repositoryReorder.onDropRow : undefined}
    >
      <div
        className={`app-repository-item app-repository-item--repo${showActiveRepository ? " app-repository-item--repo-active" : ""}${terminalPreExecOpen || editorMenuOpen ? " app-repository-item--popover-open" : ""}`}
        {...hoverPrefetch}
        onPointerDown={(event) => {
          handleRepositoryRowPointerDown(event, () => onRepositorySelect(repository.id));
        }}
        onClick={(e) => {
          if (isRepositoryRowNestedActionTarget(e.target) || !isKeyboardRepositoryRowClick(e)) {
            return;
          }
          onRepositorySelect(repository.id);
        }}
      >
        {repositoryReorder?.dragHandleEnabled ? (
          <span
            className="app-repository-drag-handle"
            draggable
            onDragStart={repositoryReorder.onDragStartHandle}
            onDragEnd={repositoryReorder.onDragEndHandle}
            onClick={(e) => e.stopPropagation()}
            title="拖动排序 / 拖入其它工作区"
            role="button"
            aria-label="拖动排序或拖入其它工作区"
          >
            <RepoDragHandleIcon />
          </span>
        ) : null}
        {showRepositoryIconBadgesInWorkspaceList ? (
          <span className="app-repository-icon-wrap">
            <span className="app-repository-icon app-repository-icon--folder">
              <RepositorySidebarIcon
                repository={repository}
                showIconBadgeInWorkspaceList={showRepositoryIconBadgesInWorkspaceList}
              />
            </span>
            {hasMainOwner ? (
              <span
                className="app-repository-main-owner-badge"
                aria-label="已配置仓库"
                title="已配置仓库"
              >
                <UserOutlined />
              </span>
            ) : null}
          </span>
        ) : null}
        <span className="app-repository-name-block">
          <span className="app-repository-name">{repositorySidebarDisplayName(repository)}</span>
          {mainSessionRunning ? (
            <RunningMainSessionDot
              runningTitle="长驻会话运行中"
              stopTitle="结束长驻会话"
              onStop={onStopMainSession}
            />
          ) : null}
        </span>
        <RepositoryGitDirtyIndicator repositoryPath={repository.path} />
        <div
          className="app-repository-row-actions"
          onClick={(e) => e.stopPropagation()}
        >
          <RepositoryRunCommandRowActions
            repositoryId={repository.id}
            pinned={pinnedRunCommandRowActions}
            onStart={
              onStartRepositoryRunCommand ? () => onStartRepositoryRunCommand(repository) : undefined
            }
            onStop={
              onStopRepositoryRunCommand ? () => onStopRepositoryRunCommand(repository) : undefined
            }
          />
          {workspaceTrellisEnabled && onOpenRequirements ? (
            <SidebarRequirementAction
              unsplitCount={requirementUnsplitCount}
              onOpen={() => onOpenRequirements(repository)}
            />
          ) : null}
          {onOpenScheduledTasks ? (
            <SidebarScheduledTasksAction
              totalCount={scheduledTasksTotalCount}
              enabledCount={scheduledTasksEnabledCount}
              onOpen={() => onOpenScheduledTasks(repository)}
            />
          ) : null}
          {workspaceTrellisEnabled && onOpenExecutableTasks ? (
            <SidebarExecutableTasksAction
              executableCount={executableTaskCount}
              onOpen={() => onOpenExecutableTasks(repository)}
            />
          ) : null}
          {onOpenSplitSession ? (
            <DeferredHoverTooltip title="分屏打开会话">
              <button
                title="分屏打开会话"
                type="button"
                className="app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--split"
                aria-label="分屏打开会话"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSplitSession(repository);
                }}
              >
                <SplitPaneIcon />
              </button>
            </DeferredHoverTooltip>
          ) : null}
          <OpenInEditorAction
            scopeOpenAppId={repository.openAppId}
            onOpen={() => onOpenRepositoryInEditor(repository)}
            onConfigureOpenApp={
              onConfigureRepositoryOpenApp
                ? (openAppId) => onConfigureRepositoryOpenApp(repository, openAppId)
                : undefined
            }
            menuOpen={editorMenuOpen}
            onMenuOpenChange={setEditorMenuOpen}
          />
          {onOpenInTerminal ? (
            <OpenInTerminalAction
              workspacePath={repository.path}
              configOpen={terminalPreExecOpen}
              onConfigOpenChange={setTerminalPreExecOpen}
              onOpen={() => onOpenInTerminal(repository)}
            />
          ) : null}
          <RepositorySddStackBadge repository={repository} trellisReady={trellisReady} />
          <SidebarMoreMenuDropdown
            items={moreItems}
            onMenuClick={({ key }) => {
              if (key === "copy-path") void copyRepositoryPath();
              if (key === "finder") onOpenInFinder(repository);
              if (key === "editor") onOpenRepositoryInEditor(repository);
              if (key === "open-terminal") onOpenInTerminal?.(repository);
              if (key === "terminal-pre-exec") setTerminalPreExecOpen(true);
              if (key === "browser") onOpenRepositoryInBrowser(repository);
              if (key === "main-owner") onOpenRepositoryMainOwner?.(repository);
              if (key === "collab-agents") {
                openCollabAgentScope({
                  projectId: project.id,
                  repositoryId: repository.id,
                  title: repositoryFolderBasename(repository),
                });
              }
              if (key === "collab-sharing") {
                openCollabProjectSharing({ projectId: project.id, title: project.name });
              }
              if (key === "detach") onDetachFromProject(project.id, repository.id);
              if (key === "icon-badge") onConfigureRepositoryIconBadge?.(repository);
              if (key === "sdd-mode") onConfigureSddMode?.(repository);
              if (key === "harness-evolution") {
                openHarnessEvolutionDrawer(repository.path, repositorySidebarDisplayName(repository));
              }
              if (key === "run-configure") onConfigureRepositoryMainSessionRun?.(repository);
              if (key === "run-start") onStartRepositoryRunCommand?.(repository);
              if (key === "run-stop") onStopRepositoryRunCommand?.(repository);
              if (key === "run-row-pin") void toggleRepositoryRunCommandRowPinned(repository.id);
              if (key === "new-session") onNewPaneSession?.(repository);
              if (key === "open-split-session") onOpenSplitSession?.(repository);
              if (key === "scheduled-tasks") onOpenScheduledTasks?.(repository);
              if (key === "requirements" && workspaceTrellisEnabled) onOpenRequirements?.(repository);
              if (key === "executable-tasks" && workspaceTrellisEnabled) onOpenExecutableTasks?.(repository);
              if (typeof key === "string") {
                const openAppId = parseOpenAppConfigureMenuKey(key);
                if (openAppId !== undefined) onConfigureRepositoryOpenApp?.(repository, openAppId);
              }
            }}
            trigger={["click"]}
            placement="bottomRight"
          >
            <button
              title="仓库更多操作"
              type="button"
              className="app-repository-action app-repository-action--more"
              aria-label="仓库更多操作"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreIcon />
            </button>
          </SidebarMoreMenuDropdown>
        </div>
      </div>
    </div>
  );
}

export const RepositoryRow = memo(RepositoryRowInner, repositoryRowPropsEqual);

function floatingRepositoryRowPropsEqual(
  prev: Parameters<typeof FloatingRepositoryRowInner>[0],
  next: Parameters<typeof FloatingRepositoryRowInner>[0],
): boolean {
  if (prev.repository.id !== next.repository.id) return false;
  if (prev.repository !== next.repository) {
    const a = prev.repository;
    const b = next.repository;
    if (
      a.path !== b.path ||
      a.name !== b.name ||
      a.repositoryType !== b.repositoryType ||
      a.iconDisplayName !== b.iconDisplayName ||
      a.displayName !== b.displayName ||
      a.iconColor !== b.iconColor ||
      a.mainOwnerAgentName !== b.mainOwnerAgentName ||
      a.openAppId !== b.openAppId ||
      a.sddMode !== b.sddMode
    ) {
      return false;
    }
  }
  if (prev.repositoryNumber !== next.repositoryNumber) return false;
  if (prev.isActiveRepository !== next.isActiveRepository) return false;
  if (prev.showRepositoryIconBadgesInWorkspaceList !== next.showRepositoryIconBadgesInWorkspaceList) {
    return false;
  }
  if (prev.joinableProjects !== next.joinableProjects) return false;
  if (prev.trellisReady !== next.trellisReady) return false;
  if (prev.scheduledTasksTotalCount !== next.scheduledTasksTotalCount) return false;
  if (prev.scheduledTasksEnabledCount !== next.scheduledTasksEnabledCount) return false;
  if (prev.requirementUnsplitCount !== next.requirementUnsplitCount) return false;
  if (prev.executableTaskCount !== next.executableTaskCount) return false;
  if (prev.mainSessionRunning !== next.mainSessionRunning) return false;
  if (prev.pinnedRunCommandRowActions !== next.pinnedRunCommandRowActions) return false;
  if (Boolean(prev.onConfigureRepositoryOpenApp) !== Boolean(next.onConfigureRepositoryOpenApp)) {
    return false;
  }
  if (prev.expanded !== next.expanded) return false;
  if (next.expanded && prev.children !== next.children) return false;
  if (!repositoryReorderEqualForRow(prev.repositoryReorder, next.repositoryReorder, next.repository.id)) {
    return false;
  }
  return true;
}

function FloatingRepositoryRowInner({
  repository,
  repositoryNumber,
  showRepositoryIconBadgesInWorkspaceList = false,
  isActiveRepository,
  joinableProjects,
  onRepositorySelect,
  onOpenInFinder,
  onOpenInTerminal,
  onOpenRepositoryInBrowser,
  onOpenRepositoryInEditor,
  onConfigureRepositoryOpenApp,
  onOpenRepositoryMainOwner,
  onConfigureRepositoryIconBadge,
  onConfigureSddMode,
  onConfigureRepositoryMainSessionRun,
  onNewPaneSession,
  onOpenSplitSession,
  onPromoteToNewProject,
  onJoinExistingProject,
  onRemove,
  onRename,
  onRebindPath,
  onHide,
  trellisReady = false,
  scheduledTasksTotalCount = 0,
  scheduledTasksEnabledCount = 0,
  requirementUnsplitCount = 0,
  executableTaskCount = 0,
  onOpenScheduledTasks,
  onOpenRequirements,
  onOpenExecutableTasks,
  onStartRepositoryRunCommand,
  onStopRepositoryRunCommand,
  mainSessionRunning = false,
  onStopMainSession,
  pinnedRunCommandRowActions = false,
  expanded = false,
  onToggleExpand,
  repositoryReorder,
  children,
}: {
  repository: StandaloneRepo;
  repositoryNumber?: number;
  showRepositoryIconBadgesInWorkspaceList?: boolean;
  isActiveRepository: boolean;
  joinableProjects: Workspace[];
  onRepositorySelect: (id: number | null) => void;
  onOpenInFinder: (repository: Repository) => void;
  onOpenInTerminal?: (repository: Repository) => void;
  onOpenRepositoryInBrowser: (repository: Repository) => void;
  onOpenRepositoryInEditor: (repository: Repository) => void;
  onConfigureRepositoryOpenApp?: (repository: Repository, openAppId: string | null) => void;
  onOpenRepositoryMainOwner?: (repository: Repository) => void;
  onConfigureRepositoryIconBadge?: (repository: Repository) => void;
  onConfigureSddMode?: (repository: Repository) => void;
  onConfigureRepositoryMainSessionRun?: (repository: Repository) => void;
  onNewPaneSession?: (repository: Repository) => void;
  onOpenSplitSession?: (repository: Repository) => void;
  onPromoteToNewProject?: (repository: StandaloneRepo) => void;
  onJoinExistingProject?: (repository: StandaloneRepo, projectId: string) => void;
  onRemove: (repository: StandaloneRepo) => void;
  /** 重命名侧栏显示名；null 恢复目录名。 */
  onRename?: (repository: StandaloneRepo, displayName: string | null) => void | Promise<void>;
  /** 重新绑定仓库目录。 */
  onRebindPath?: (repository: StandaloneRepo, newPath: string) => Promise<Repository>;
  onHide?: (repository: StandaloneRepo) => void;
  trellisReady?: boolean;
  scheduledTasksTotalCount?: number;
  scheduledTasksEnabledCount?: number;
  requirementUnsplitCount?: number;
  executableTaskCount?: number;
  onOpenScheduledTasks?: (repository: Repository) => void;
  onOpenRequirements?: (repository: Repository) => void;
  onOpenExecutableTasks?: (repository: Repository) => void;
  onStartRepositoryRunCommand?: (repository: Repository) => void;
  onStopRepositoryRunCommand?: (repository: Repository) => void;
  mainSessionRunning?: boolean;
  onStopMainSession?: () => void;
  pinnedRunCommandRowActions?: boolean;
  /** 仓库即工作区：展开显示会话/运行子树 */
  expanded?: boolean;
  onToggleExpand?: () => void;
  repositoryReorder?: RepositoryReorderUi;
  children?: ReactNode;
}) {
  const { copy } = useCopyToClipboard();
  const { message } = AntdApp.useApp();
  const copyRepositoryPath = async () => {
    if (await copy(repository.path)) message.success("仓库路径已复制");
  };
  const runCommandRunning = useIsRepositoryRunCommandRunning(repository.id);
  const hasMainOwner = Boolean(repository.mainOwnerAgentName?.trim());
  const showActiveRepository = isActiveRepository;

  const trellisEnabled = repositoryTrellisEntrypointsEnabled(repository, trellisReady);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const hoverPrefetch = useWorkspaceHoverPrefetch(() => prefetchRepositoryWorkspace(repository.path), repository.path);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [terminalPreExecOpen, setTerminalPreExecOpen] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renameSubmitting, setRenameSubmitting] = useState(false);
  const removeTriggeredRef = useRef(false);
  const submitRename = async () => {
    if (!onRename || renameSubmitting) return;
    setRenameSubmitting(true);
    try {
      const trimmed = renameValue.trim();
      await onRename(repository, trimmed.length > 0 ? trimmed : null);
      setRenameOpen(false);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRenameSubmitting(false);
    }
  };
  const rebindRepositoryDirectory = async () => {
    if (!onRebindPath) return;
    const picked = await pickFolder(repository.path);
    if (!picked || picked === repository.path) return;
    try {
      await onRebindPath(repository, picked);
      message.success("仓库目录已更新");
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };
  const harnessEvolutionEnabled = useRepoHarnessEvolutionEnabled(repository.path);
  const harnessPendingReviewCount = useRepoPendingReviewCount(repository.path);
  const multiRepoStore = useMultiRepoWorkspaceStore();
  const joinableMultiRepoWorkspaces = multiRepoStore.workspaces
    .filter((ws) => !ws.repositoryIds.includes(repository.id))
    .map((ws) => ({ id: ws.id, name: ws.name }));
  const shortcutHints = useRepositoryShortcutHints();
  const moreItems = buildFloatingRepositoryMoreMenuItems({
    directoryShortcut: isActiveRepository ? shortcutHints.directory : undefined,
    joinableProjects,
    trellisEnabled,
    trellisReady,
    onOpenRepositoryMainOwner: Boolean(onOpenRepositoryMainOwner),
    onConfigureRepositoryIconBadge: Boolean(onConfigureRepositoryIconBadge),
    onConfigureSddMode: Boolean(onConfigureSddMode),
    onMainSessionRun: true,
    runCommandRunning,
    runRowPinned: pinnedRunCommandRowActions,
    onNewPaneSession: Boolean(onNewPaneSession),
    onOpenSplitSession: Boolean(onOpenSplitSession),
    onOpenRepositoryInTerminal: Boolean(onOpenInTerminal),
    onConfigureTerminalPreExec: Boolean(onOpenInTerminal),
    onOpenScheduledTasks: Boolean(onOpenScheduledTasks),
    onOpenRequirements: Boolean(onOpenRequirements),
    onOpenExecutableTasks: Boolean(onOpenExecutableTasks),
    onPromoteToNewProject: Boolean(onPromoteToNewProject),
    onJoinExistingProject: Boolean(onJoinExistingProject),
    onHide: Boolean(onHide),
    onOpenCollabAgents: true,
    onRenameRepository: Boolean(onRename),
    onRebindRepositoryPath: Boolean(onRebindPath),
    repositoryOpenAppId: repository.openAppId,
    onOpenHarnessEvolution: true,
    harnessEvolutionEnabled,
    harnessPendingReviewCount,
    onCreateMultiRepoWorkspace: true,
    joinableMultiRepoWorkspaces,
  });
  // 「移除仓库」菜单项点击后由行内受控 Popconfirm 承接确认（锚点独立于下拉菜单，避免随菜单销毁）。
  const moreItemsWithRemoveConfirm = moreItems;

  const dropRowClass =
    repositoryReorder?.rowReorderEnabled && repositoryReorder.dropHint?.anchorRepositoryId === repository.id
      ? repositoryReorder.dropHint.placement === "before"
        ? " app-repository-row--drop-before"
        : " app-repository-row--drop-after"
      : "";
  const rowDragEnabled = Boolean(repositoryReorder?.dragHandleEnabled);

  return (
    <div
      className={`app-repository-row${dropRowClass}${rowDragEnabled ? " app-repository-row--draggable" : ""}`}
      data-repository-id={repository.id}
      onDragOver={rowDragEnabled ? repositoryReorder?.onDragOverRow : undefined}
      onDragLeave={rowDragEnabled ? repositoryReorder?.onDragLeaveRow : undefined}
      onDrop={rowDragEnabled ? repositoryReorder?.onDropRow : undefined}
    >
      <div
        className={`app-repository-item app-repository-item--repo${showActiveRepository ? " app-repository-item--repo-active" : ""}${terminalPreExecOpen || editorMenuOpen ? " app-repository-item--popover-open" : ""}`}
        draggable={rowDragEnabled}
        onDragStart={
          rowDragEnabled
            ? (e) => {
                const target = e.target as HTMLElement | null;
                if (
                  target?.closest(".app-repository-row-actions") ||
                  target?.closest(".app-repository-expand") ||
                  target?.closest(".app-repository-header-btn") ||
                  target?.closest("button") ||
                  target?.closest("a")
                ) {
                  e.preventDefault();
                  return;
                }
                repositoryReorder?.onDragStartHandle(e);
              }
            : undefined
        }
        onDragEnd={rowDragEnabled ? repositoryReorder?.onDragEndHandle : undefined}
        {...hoverPrefetch}
        onPointerDown={(event) => {
          handleRepositoryRowPointerDown(event, () => onRepositorySelect(repository.id), {
            preserveDefaultForDrag: rowDragEnabled,
          });
        }}
        onClick={(e) => {
          if (isRepositoryRowNestedActionTarget(e.target) || !isKeyboardRepositoryRowClick(e)) {
            return;
          }
          onRepositorySelect(repository.id);
        }}
      >
        {repositoryNumber != null ? (
          <span className="app-repository-number" aria-label={`仓库 ${repositoryNumber}`}
            title={repositoryNumber <= 10 ? `⌘${repositoryNumber === 10 ? 0 : repositoryNumber} 切换仓库` : `仓库 ${repositoryNumber}`}>
            {repositoryNumber}
          </span>
        ) : null}
        {onToggleExpand ? (
          <span
            title={expanded ? "收起会话列表" : "展开会话列表"}
            className={`app-repository-expand${expanded ? " app-repository-expand--expanded" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand();
            }}
            aria-expanded={expanded}
            aria-label={expanded ? "收起会话列表" : "展开会话列表"}
          >
            <ExplorerTreeChevron className="app-repository-expand-chevron" />
          </span>
        ) : null}
        <span className="app-repository-icon-wrap">
          <span className="app-repository-icon app-repository-icon--folder">
            {showRepositoryIconBadgesInWorkspaceList ? (
              <RepositorySidebarIcon
                repository={repository}
                showIconBadgeInWorkspaceList={showRepositoryIconBadgesInWorkspaceList}
              />
            ) : (
              <ExplorerTreeFolderIcon
                name={repositoryFolderBasename(repository)}
                expanded={expanded}
              />
            )}
          </span>
          {hasMainOwner ? (
            <span
              className="app-repository-main-owner-badge"
              aria-label="已配置主 Owner"
              title="已配置主 Owner"
            >
              <UserOutlined />
            </span>
          ) : null}
        </span>
        <span className="app-repository-name-block">
          <span className="app-repository-name">{repositorySidebarDisplayName(repository)}</span>
          {mainSessionRunning ? (
            <RunningMainSessionDot
              runningTitle="长驻会话运行中"
              stopTitle="结束长驻会话"
              onStop={onStopMainSession}
            />
          ) : null}
        </span>
        <RepositoryGitDirtyIndicator repositoryPath={repository.path} />
        <div
          className="app-repository-row-actions"
          onClick={(e) => e.stopPropagation()}
        >
          <RepositoryRunCommandRowActions
            repositoryId={repository.id}
            pinned={pinnedRunCommandRowActions}
            onStart={
              onStartRepositoryRunCommand ? () => onStartRepositoryRunCommand(repository) : undefined
            }
            onStop={
              onStopRepositoryRunCommand ? () => onStopRepositoryRunCommand(repository) : undefined
            }
          />
          {trellisEnabled && onOpenRequirements ? (
            <SidebarRequirementAction
              unsplitCount={requirementUnsplitCount}
              onOpen={() => onOpenRequirements(repository)}
            />
          ) : null}
          {onOpenScheduledTasks ? (
            <SidebarScheduledTasksAction
              totalCount={scheduledTasksTotalCount}
              enabledCount={scheduledTasksEnabledCount}
              onOpen={() => onOpenScheduledTasks(repository)}
            />
          ) : null}
          {trellisEnabled && onOpenExecutableTasks ? (
            <SidebarExecutableTasksAction
              executableCount={executableTaskCount}
              onOpen={() => onOpenExecutableTasks(repository)}
            />
          ) : null}
          {onOpenSplitSession ? (
            <DeferredHoverTooltip title="分屏打开会话">
              <button
                title="分屏打开会话"
                type="button"
                className="app-repository-action app-repository-action--task app-repository-action--primary app-repository-action--split"
                aria-label="分屏打开会话"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSplitSession(repository);
                }}
              >
                <SplitPaneIcon />
              </button>
            </DeferredHoverTooltip>
          ) : null}
          <OpenInEditorAction
            scopeOpenAppId={repository.openAppId}
            onOpen={() => onOpenRepositoryInEditor(repository)}
            onConfigureOpenApp={
              onConfigureRepositoryOpenApp
                ? (openAppId) => onConfigureRepositoryOpenApp(repository, openAppId)
                : undefined
            }
            menuOpen={editorMenuOpen}
            onMenuOpenChange={setEditorMenuOpen}
          />
          {onOpenInTerminal ? (
            <OpenInTerminalAction
              workspacePath={repository.path}
              configOpen={terminalPreExecOpen}
              onConfigOpenChange={setTerminalPreExecOpen}
              onOpen={() => onOpenInTerminal(repository)}
            />
          ) : null}
          <RepositorySddStackBadge repository={repository} trellisReady={trellisReady} />
          <SidebarMoreMenuDropdown
            items={moreItemsWithRemoveConfirm}
            open={moreMenuOpen}
            onOpenChange={(open) => {
              if (open) {
                setMoreMenuOpen(true);
                return;
              }
              if (removeTriggeredRef.current) return;
              setMoreMenuOpen(false);
              setRemoveConfirmOpen(false);
            }}
            onMenuClick={({ key }) => {
              if (key === "remove") {
                removeTriggeredRef.current = true;
                setMoreMenuOpen(false);
                setRemoveConfirmOpen(true);
                return;
              }
              setMoreMenuOpen(false);
              if (key === "add-group") {
                if (!expanded) onToggleExpand?.();
                createRepositoryGroup(repository.id);
              }
              if (key === "copy-path") void copyRepositoryPath();
              if (key === "rename") {
                setRenameValue(repository.displayName?.trim() ?? "");
                setRenameOpen(true);
              }
              if (key === "rebind-path") void rebindRepositoryDirectory();
              if (key === "finder") onOpenInFinder(repository);
              if (key === "editor") onOpenRepositoryInEditor(repository);
              if (key === "open-terminal") onOpenInTerminal?.(repository);
              if (key === "terminal-pre-exec") setTerminalPreExecOpen(true);
              if (key === "browser") onOpenRepositoryInBrowser(repository);
              if (key === "main-owner") onOpenRepositoryMainOwner?.(repository);
              if (key === "collab-agents") {
                openCollabAgentScope({
                  projectId: null,
                  repositoryId: repository.id,
                  title: repositoryFolderBasename(repository),
                });
              }
              if (key === "icon-badge") onConfigureRepositoryIconBadge?.(repository);
              if (key === "sdd-mode") onConfigureSddMode?.(repository);
              if (key === "harness-evolution") {
                openHarnessEvolutionDrawer(repository.path, repositorySidebarDisplayName(repository));
              }
              if (key === "run-configure") onConfigureRepositoryMainSessionRun?.(repository);
              if (key === "run-start") onStartRepositoryRunCommand?.(repository);
              if (key === "run-stop") onStopRepositoryRunCommand?.(repository);
              if (key === "run-row-pin") void toggleRepositoryRunCommandRowPinned(repository.id);
              if (key === "new-session") onNewPaneSession?.(repository);
              if (key === "open-split-session") onOpenSplitSession?.(repository);
              if (key === "scheduled-tasks") onOpenScheduledTasks?.(repository);
              if (key === "requirements" && trellisEnabled) onOpenRequirements?.(repository);
              if (key === "executable-tasks" && trellisEnabled) onOpenExecutableTasks?.(repository);
              if (key === "promote") onPromoteToNewProject?.(repository);
              if (key === "hide") onHide?.(repository);
              if (key === "create-multi-repo") {
                openCreateMultiRepoWorkspaceModal([repository.id]);
              }
              if (typeof key === "string" && key.startsWith("join-multi-repo-")) {
                const wsId = key.slice("join-multi-repo-".length);
                const updated = addRepositoriesToMultiRepoWorkspace(wsId, [repository.id]);
                if (updated) {
                  message.success(`已将「${repositorySidebarDisplayName(repository)}」加入多仓工作区「${updated.name}」`);
                }
              }
              if (typeof key === "string" && key.startsWith("join-")) {
                const projectId = key.slice("join-".length);
                onJoinExistingProject?.(repository, projectId);
              }
              if (typeof key === "string") {
                const openAppId = parseOpenAppConfigureMenuKey(key);
                if (openAppId !== undefined) onConfigureRepositoryOpenApp?.(repository, openAppId);
              }
            }}
            trigger={["click"]}
            placement="bottomRight"
          >
            <button
              title="仓库更多操作"
              type="button"
              className="app-repository-action app-repository-action--more"
              aria-label="仓库更多操作"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreIcon />
            </button>
          </SidebarMoreMenuDropdown>
          <Modal
            title="重命名仓库"
            open={renameOpen}
            okText="保存"
            cancelText="取消"
            confirmLoading={renameSubmitting}
            onOk={() => void submitRename()}
            onCancel={() => setRenameOpen(false)}
            zIndex={1060}
            width={360}
          >
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder={`默认：${repositoryFolderBasename(repository)}`}
              maxLength={64}
              onPressEnter={() => void submitRename()}
              autoFocus
            />
            <div style={{ marginTop: 8, fontSize: 12, color: "var(--ant-color-text-tertiary, #999)" }}>
              仅修改侧栏显示名，不改动磁盘目录；留空恢复目录名。
            </div>
          </Modal>
          <Popconfirm
            classNames={{ root: "app-repository-remove-popconfirm" }}
            title={`移除「${repositorySidebarDisplayName(repository)}」？`}
            description="仅从列表移除，不删磁盘文件。"
            okText="移除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            zIndex={1060}
            placement="leftTop"
            open={removeConfirmOpen}
            onOpenChange={(next) => {
              if (next) return;
              removeTriggeredRef.current = false;
              setRemoveConfirmOpen(false);
            }}
            onConfirm={() => {
              removeTriggeredRef.current = false;
              setRemoveConfirmOpen(false);
              setMoreMenuOpen(false);
              onRemove(repository);
            }}
          >
            <span
              aria-hidden="true"
              className="app-repository-remove-confirm-anchor"
            />
          </Popconfirm>
        </div>
      </div>
      {expanded && children ? (
        <div className="app-repository-children">{children}</div>
      ) : null}
    </div>
  );
}

export const FloatingRepositoryRow = memo(FloatingRepositoryRowInner, floatingRepositoryRowPropsEqual);

export function ProjectRepositoryRows({
  project,
  projectRepos,
  activeRepositoryId,
  activeWorkspaceFocus = "repository",
  showRepositoryIconBadgesInWorkspaceList = false,
  onRepositorySelect,
  onDetachRepositoryFromProject,
  onOpenInFinder,
  onOpenInTerminal,
  onOpenRepositoryInBrowser,
  openRepositoryInPreferredEditor,
  onConfigureRepositoryOpenApp,
  onOpenRepositoryMainOwner,
  onReorderRepositoriesInProject,
  onMoveRepositoryToProject,
  onConfigureSddMode,
  onConfigureRepositoryIconBadge,
  onConfigureRepositoryMainSessionRun,
  onNewPaneSession,
  onOpenSplitSession,
  repoSidebarDragRef,
  onRepoSidebarDragEnd,
  repositoryTrellisReadyById = {},
  scheduledTasksByRepoId = {},
  requirementUnsplitByRepoId = {},
  executableTasksByRepoId = {},
  onOpenScheduledTasks,
  onOpenRepositoryRequirements,
  onOpenRepositoryExecutableTasks,
  onStartRepositoryRunCommand,
  onStopRepositoryRunCommand,
  runningMainSessionByRepositoryId = {},
  onStopRepositoryMainSession,
  runCommandRowPinnedMap = {},
}: {
  project: Workspace;
  projectRepos: Repository[];
  activeRepositoryId: number | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  showRepositoryIconBadgesInWorkspaceList?: boolean;
  onRepositorySelect: (id: number | null) => void;
  onDetachRepositoryFromProject: (projectId: string, repositoryId: number) => void;
  onOpenInFinder: (repository: Repository) => void;
  onOpenInTerminal?: (repository: Repository) => void;
  onOpenRepositoryInBrowser: (repository: Repository) => void;
  openRepositoryInPreferredEditor: (repository: Repository) => void;
  onConfigureRepositoryOpenApp?: (repository: Repository, openAppId: string | null) => void;
  onOpenRepositoryMainOwner?: (repository: Repository) => void;
  onReorderRepositoriesInProject?: (projectId: string, repositoryIds: number[]) => void | Promise<void>;
  onMoveRepositoryToProject?: (targetProjectId: string, repositoryId: number) => void | Promise<void>;
  onConfigureSddMode?: (repository: Repository) => void;
  onConfigureRepositoryIconBadge?: (repository: Repository) => void;
  onConfigureRepositoryMainSessionRun?: (repository: Repository) => void;
  onNewPaneSession?: (repository: Repository) => void;
  onOpenSplitSession?: (repository: Repository) => void;
  repoSidebarDragRef: React.MutableRefObject<{ sourceProjectId: string; repositoryId: number } | null>;
  onRepoSidebarDragEnd: () => void;
  repositoryTrellisReadyById?: Record<number, boolean>;
  scheduledTasksByRepoId?: Record<number, { total: number; enabled: number }>;
  requirementUnsplitByRepoId?: Record<number, number>;
  executableTasksByRepoId?: Record<number, number>;
  onOpenScheduledTasks?: (repository: Repository) => void;
  onOpenRepositoryRequirements?: (repository: Repository) => void;
  onOpenRepositoryExecutableTasks?: (repository: Repository) => void;
  onStartRepositoryRunCommand?: (repository: Repository) => void;
  onStopRepositoryRunCommand?: (repository: Repository) => void;
  runningMainSessionByRepositoryId?: Record<number, boolean>;
  onStopRepositoryMainSession?: (repository: Repository) => void;
  runCommandRowPinnedMap?: RepositoryRunCommandRowPinnedMap;
}) {
  const { message } = AntdApp.useApp();
  const [dropHint, setDropHint] = useState<{ anchorRepositoryId: number; placement: "before" | "after" } | null>(
    null,
  );
  const [foreignDropRowId, setForeignDropRowId] = useState<number | null>(null);
  const rowReorderEnabled = Boolean(onReorderRepositoriesInProject) && projectRepos.length > 1;
  const dragHandleEnabled = Boolean(onMoveRepositoryToProject) || rowReorderEnabled;

  return (
    <>
      {projectRepos.map((repository) => {
        const reorderUi: RepositoryReorderUi | undefined = dragHandleEnabled
          ? buildRepositoryReorderUi({
              project,
              projectRepos,
              repository,
              rowReorderEnabled,
              dropHint,
              foreignDropRowId,
              setDropHint,
              setForeignDropRowId,
              repoSidebarDragRef,
              onRepoSidebarDragEnd,
              onReorderRepositoriesInProject,
              onMoveRepositoryToProject,
              messageError: message.error,
            })
          : undefined;
        return (
          <RepositoryRow
            key={repository.id}
            project={project}
            repository={repository}
            showRepositoryIconBadgesInWorkspaceList={showRepositoryIconBadgesInWorkspaceList}
            isActiveRepository={
              repository.id === activeRepositoryId && activeWorkspaceFocus === "repository"
            }
            onRepositorySelect={onRepositorySelect}
            onDetachFromProject={onDetachRepositoryFromProject}
            onOpenInFinder={onOpenInFinder}
            onOpenInTerminal={onOpenInTerminal}
            onOpenRepositoryInBrowser={onOpenRepositoryInBrowser}
            onOpenRepositoryInEditor={openRepositoryInPreferredEditor}
            onConfigureRepositoryOpenApp={onConfigureRepositoryOpenApp}
            onOpenRepositoryMainOwner={onOpenRepositoryMainOwner}
            onConfigureSddMode={onConfigureSddMode}
            onConfigureRepositoryIconBadge={onConfigureRepositoryIconBadge}
            onConfigureRepositoryMainSessionRun={onConfigureRepositoryMainSessionRun}
            onNewPaneSession={onNewPaneSession}
            onOpenSplitSession={onOpenSplitSession}
            repositoryReorder={reorderUi}
            trellisReady={repositoryTrellisReadyById[repository.id] === true}
            scheduledTasksTotalCount={scheduledTasksByRepoId[repository.id]?.total ?? 0}
            scheduledTasksEnabledCount={scheduledTasksByRepoId[repository.id]?.enabled ?? 0}
            requirementUnsplitCount={requirementUnsplitByRepoId[repository.id] ?? 0}
            executableTaskCount={executableTasksByRepoId[repository.id] ?? 0}
            onOpenScheduledTasks={onOpenScheduledTasks}
            onOpenRequirements={onOpenRepositoryRequirements}
            onOpenExecutableTasks={onOpenRepositoryExecutableTasks}
            onStartRepositoryRunCommand={onStartRepositoryRunCommand}
            onStopRepositoryRunCommand={onStopRepositoryRunCommand}
            mainSessionRunning={runningMainSessionByRepositoryId[repository.id] === true}
            onStopMainSession={
              onStopRepositoryMainSession
                ? () => onStopRepositoryMainSession(repository)
                : undefined
            }
            pinnedRunCommandRowActions={runCommandRowPinnedMap[repository.id] === true}
          />
        );
      })}
    </>
  );
}

function buildRepositoryReorderUi({
  project,
  projectRepos,
  repository,
  rowReorderEnabled,
  dropHint,
  foreignDropRowId,
  setDropHint,
  setForeignDropRowId,
  repoSidebarDragRef,
  onRepoSidebarDragEnd,
  onReorderRepositoriesInProject,
  onMoveRepositoryToProject,
  messageError,
}: {
  project: Workspace;
  projectRepos: Repository[];
  repository: Repository;
  rowReorderEnabled: boolean;
  dropHint: RepositoryReorderUi["dropHint"];
  foreignDropRowId: number | null;
  setDropHint: React.Dispatch<React.SetStateAction<RepositoryReorderUi["dropHint"]>>;
  setForeignDropRowId: React.Dispatch<React.SetStateAction<number | null>>;
  repoSidebarDragRef: React.MutableRefObject<{ sourceProjectId: string; repositoryId: number } | null>;
  onRepoSidebarDragEnd: () => void;
  onReorderRepositoriesInProject?: (projectId: string, repositoryIds: number[]) => void | Promise<void>;
  onMoveRepositoryToProject?: (targetProjectId: string, repositoryId: number) => void | Promise<void>;
  messageError: (content: string) => void;
}): RepositoryReorderUi {
  return {
    dragHandleEnabled: true,
    rowReorderEnabled,
    dropHint,
    foreignDropRowId,
    onDragStartHandle: (e) => {
      repoSidebarDragRef.current = { sourceProjectId: project.id, repositoryId: repository.id };
      e.dataTransfer.setData("text/plain", String(repository.id));
      e.dataTransfer.effectAllowed = "move";
      setDropHint(null);
      setForeignDropRowId(null);
    },
    onDragEndHandle: () => {
      repoSidebarDragRef.current = null;
      setDropHint(null);
      setForeignDropRowId(null);
      onRepoSidebarDragEnd();
    },
    onDragOverRow: (e) => {
      const dragged = repoSidebarDragRef.current;
      if (!dragged) return;
      if (dragged.sourceProjectId === project.id && rowReorderEnabled) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setForeignDropRowId(null);
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const placement = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
        setDropHint({ anchorRepositoryId: repository.id, placement });
        return;
      }
      if (dragged.sourceProjectId !== project.id && onMoveRepositoryToProject) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropHint(null);
        setForeignDropRowId(repository.id);
      }
    },
    onDragLeaveRow: (e) => {
      const related = e.relatedTarget as Node | null;
      if (related && (e.currentTarget as HTMLElement).contains(related)) return;
      setDropHint((prev) => (prev?.anchorRepositoryId === repository.id ? null : prev));
      setForeignDropRowId((cur) => (cur === repository.id ? null : cur));
    },
    onDropRow: (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dragged = repoSidebarDragRef.current;
      repoSidebarDragRef.current = null;
      setDropHint(null);
      setForeignDropRowId(null);
      onRepoSidebarDragEnd();
      if (!dragged) return;

      if (dragged.sourceProjectId === project.id && rowReorderEnabled && onReorderRepositoriesInProject) {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const placement = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
        const baseOrder = projectRepos.map((repo) => repo.id);
        const next = reorderRepositoryIdsForDrop(baseOrder, dragged.repositoryId, repository.id, placement);
        const unchanged = next.every((id, index) => id === baseOrder[index]);
        if (unchanged) return;
        void Promise.resolve(onReorderRepositoriesInProject(project.id, next)).catch((err: unknown) => {
          messageError("调整仓库顺序失败");
          console.error(err);
        });
        return;
      }
      if (dragged.sourceProjectId !== project.id && onMoveRepositoryToProject) {
        void Promise.resolve(onMoveRepositoryToProject(project.id, dragged.repositoryId)).catch((err: unknown) => {
          messageError("移动仓库到工作区失败");
          console.error(err);
        });
      }
    },
  };
}

export function buildFlatWorkspaceReorderUi({
  repository,
  flatRepositories,
  rowReorderEnabled,
  dropHint,
  setDropHint,
  repoSidebarDragRef,
  onRepoSidebarDragEnd,
  onReorderWorkspaceRepositories,
  messageError,
}: {
  repository: Repository;
  flatRepositories: readonly Repository[];
  rowReorderEnabled: boolean;
  dropHint: RepositoryReorderUi["dropHint"];
  setDropHint: React.Dispatch<React.SetStateAction<RepositoryReorderUi["dropHint"]>>;
  repoSidebarDragRef: React.MutableRefObject<{ sourceProjectId: string; repositoryId: number } | null>;
  onRepoSidebarDragEnd?: () => void;
  onReorderWorkspaceRepositories?: (repositoryIds: number[]) => void | Promise<void>;
  messageError: (content: string) => void;
}): RepositoryReorderUi {
  return {
    dragHandleEnabled: rowReorderEnabled,
    rowReorderEnabled,
    dropHint,
    foreignDropRowId: null,
    onDragStartHandle: (e) => {
      repoSidebarDragRef.current = {
        sourceProjectId: FLAT_WORKSPACE_DRAG_SOURCE_ID,
        repositoryId: repository.id,
      };
      e.dataTransfer.setData("text/plain", String(repository.id));
      e.dataTransfer.effectAllowed = "move";
      setDropHint(null);
    },
    onDragEndHandle: () => {
      repoSidebarDragRef.current = null;
      setDropHint(null);
      onRepoSidebarDragEnd?.();
    },
    onDragOverRow: (e) => {
      const dragged = repoSidebarDragRef.current;
      if (!dragged || dragged.sourceProjectId !== FLAT_WORKSPACE_DRAG_SOURCE_ID || !rowReorderEnabled) {
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const placement = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
      setDropHint({ anchorRepositoryId: repository.id, placement });
    },
    onDragLeaveRow: (e) => {
      const related = e.relatedTarget as Node | null;
      if (related && (e.currentTarget as HTMLElement).contains(related)) return;
      setDropHint((prev) => (prev?.anchorRepositoryId === repository.id ? null : prev));
    },
    onDropRow: (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dragged = repoSidebarDragRef.current;
      repoSidebarDragRef.current = null;
      setDropHint(null);
      onRepoSidebarDragEnd?.();
      if (!dragged || dragged.sourceProjectId !== FLAT_WORKSPACE_DRAG_SOURCE_ID) return;
      if (!rowReorderEnabled || !onReorderWorkspaceRepositories) return;
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const placement = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
      const baseOrder = flatRepositories.map((repo) => repo.id);
      const next = reorderRepositoryIdsForDrop(baseOrder, dragged.repositoryId, repository.id, placement);
      const unchanged = next.every((id, index) => id === baseOrder[index]);
      if (unchanged) return;
      void Promise.resolve(onReorderWorkspaceRepositories(next)).catch((err: unknown) => {
        messageError("调整工作区顺序失败");
        console.error(err);
      });
    },
  };
}
