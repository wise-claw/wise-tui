import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Popover, Spin } from "antd";
import { requestGitPanelFocus } from "../../constants/gitPanelEvents";
import { markPaneActive } from "../../stores/activePaneIndexStore";
import { refreshGitRepositoryStats, type GitRepositoryStats } from "../../stores/gitRepositoryStatsStore";
import {
  openEditMultiRepoWorkspaceModal,
  useActiveMultiRepoWorkspace,
} from "../../stores/multiRepoWorkspaceStore";
import type { ProjectItem, Repository } from "../../types";
import type { MultiRepoWorkspace } from "../../types/multiRepoWorkspace";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import { resolveMultiRepoGitPanelEntries } from "../../utils/multiRepoWorkspace";
import {
  resolveGitPanelRepositoryEntries,
  type GitPanelRepositoryEntry,
} from "../../utils/workspaceRepositoryTreeSelect";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";

const GitPanelLazy = lazyWithRetry(() =>
  import("../GitPanel").then((module) => ({ default: module.GitPanel })),
);

const TOPBAR_GIT_POPOVER_OVERLAY_SELECTOR = [
  ".app-topbar-git-popover",
  ".ant-dropdown",
  ".ant-modal-root",
  ".ant-modal-wrap",
  ".ant-drawer",
  ".ant-popover",
  ".ant-select-dropdown",
  ".ant-popconfirm",
].join(", ");

const OPEN_INNER_OVERLAY_SELECTOR = [
  ".ant-modal-wrap:not([style*='display: none'])",
  ".ant-drawer-open",
  ".ant-dropdown:not(.ant-dropdown-hidden)",
  ".ant-select-dropdown:not(.ant-select-dropdown-hidden)",
  ".ant-popconfirm:not(.ant-popover-hidden)",
].join(", ");

export function shouldDismissTopbarGitPopoverOnPointerDown(
  target: EventTarget | null,
  triggerElement: HTMLElement | null,
): boolean {
  if (!(target instanceof Element)) return false;
  if (triggerElement && triggerElement.contains(target)) return false;
  if (target.closest(TOPBAR_GIT_POPOVER_OVERLAY_SELECTOR)) return false;
  return true;
}

export function resolveTopbarGitPanelEntries(input: {
  repositoryPath: string;
  repositoryName?: string;
  activeRepository?: Repository;
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  repositories: readonly Repository[];
  multiRepoWorkspace?: MultiRepoWorkspace | null;
}): GitPanelRepositoryEntry[] {
  const {
    repositoryPath,
    repositoryName,
    activeRepository,
    activeProject,
    activeWorkspaceFocus = "repository",
    repositories,
    multiRepoWorkspace,
  } = input;

  if (multiRepoWorkspace) {
    return resolveMultiRepoGitPanelEntries(multiRepoWorkspace, repositories);
  }

  const normalizedRoot = normalizeRepositoryPathKey(repositoryPath);
  if (normalizedRoot) {
    const childRepos = repositories.filter((repo) => {
      const normalized = normalizeRepositoryPathKey(repo.path);
      const slash = normalized.lastIndexOf("/");
      if (slash <= 0) return false;
      return normalized.slice(0, slash) === normalizedRoot;
    });
    if (childRepos.length >= 2) {
      return childRepos.map((repo) => ({
        repositoryId: repo.id,
        path: repo.path,
        name: repo.name,
        executionEngine: repo.executionEngine,
        openAppId: repo.openAppId,
      }));
    }
  }

  if (activeWorkspaceFocus === "project" && activeProject) {
    return resolveGitPanelRepositoryEntries({
      treeSelection: { kind: "project", projectId: activeProject.id },
      projects: [activeProject],
      repositories,
      fallbackPath: repositoryPath,
      fallbackName: repositoryName,
      fallbackRepositoryId: activeRepository?.id ?? null,
    });
  }

  return resolveGitPanelRepositoryEntries({
    treeSelection: activeRepository ? { kind: "repository", repositoryId: activeRepository.id } : null,
    projects: activeProject ? [activeProject] : [],
    repositories,
    fallbackPath: repositoryPath,
    fallbackName: repositoryName,
    fallbackRepositoryId: activeRepository?.id ?? null,
  });
}

interface TopbarGitPopoverContentProps {
  repositoryPath: string;
  repositoryName?: string;
  activeRepository?: Repository;
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  repositories: readonly Repository[];
  paneIndex: number;
  onClose: () => void;
}

function TopbarGitPopoverContent({
  repositoryPath,
  repositoryName,
  activeRepository,
  activeProject,
  activeWorkspaceFocus = "repository",
  repositories,
  paneIndex,
  onClose,
}: TopbarGitPopoverContentProps) {
  const openRepositoryFile = useContext(RepositoryFileEditorOpenFileContext);
  const { workspace: activeMultiRepoWorkspace } = useActiveMultiRepoWorkspace(repositories);
  const useMultiRepo = paneIndex === 0 && Boolean(activeMultiRepoWorkspace);

  const repositoryEntries = useMemo(
    () =>
      resolveTopbarGitPanelEntries({
        repositoryPath,
        repositoryName,
        activeRepository,
        activeProject,
        activeWorkspaceFocus,
        repositories,
        multiRepoWorkspace: useMultiRepo ? activeMultiRepoWorkspace : null,
      }),
    [
      repositoryPath,
      repositoryName,
      activeRepository,
      activeProject,
      activeWorkspaceFocus,
      repositories,
      useMultiRepo,
      activeMultiRepoWorkspace,
    ],
  );

  const handleOpenFile = useCallback(
    (path: string, options?: GitPanelOpenFileOptions) => {
      markPaneActive(paneIndex);
      openRepositoryFile?.(path, {
        ...options,
        fromFileTree: true,
        fileRootPath: options?.fileRootPath?.trim() || repositoryPath,
        targetPaneIndex: paneIndex,
      });
      onClose();
    },
    [onClose, openRepositoryFile, paneIndex, repositoryPath],
  );

  const handleManageMultiRepo = useCallback(() => {
    if (!activeMultiRepoWorkspace) return;
    openEditMultiRepoWorkspaceModal(activeMultiRepoWorkspace.id);
  }, [activeMultiRepoWorkspace]);

  return (
    <div className="app-topbar-git-popover__body" role="dialog" aria-label="Git 源代码管理">
      <Suspense
        fallback={
          <div className="app-topbar-git-popover__loading">
            <Spin size="small" />
          </div>
        }
      >
        <GitPanelLazy
          headerPrefix={<span className="app-repo-panel-view-title">源代码管理</span>}
          repositoryPath={repositoryPath}
          repositoryName={repositoryName}
          repositoryEntries={repositoryEntries}
          forceMultiMode={useMultiRepo}
          multiRepoTitle={useMultiRepo ? activeMultiRepoWorkspace?.name : undefined}
          onManageMultiRepoRepositories={useMultiRepo ? handleManageMultiRepo : undefined}
          onOpenFile={handleOpenFile}
          lazyMount
        />
      </Suspense>
    </div>
  );
}

export interface TopbarGitStatsTriggerProps {
  repositoryPath: string;
  repositoryName?: string;
  activeRepository?: Repository;
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  repositories: readonly Repository[];
  gitStats: GitRepositoryStats;
  collapsed?: boolean;
  onToggleSidebar?: () => void;
  paneIndex: number;
}

export function TopbarGitStatsTrigger({
  repositoryPath,
  repositoryName,
  activeRepository,
  activeProject,
  activeWorkspaceFocus = "repository",
  repositories,
  gitStats,
  collapsed = false,
  onToggleSidebar,
  paneIndex,
}: TopbarGitStatsTriggerProps) {
  const usePopover = Boolean(collapsed || !onToggleSidebar);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);

  const closePopover = useCallback(() => {
    setPopoverOpen(false);
  }, []);

  useEffect(() => {
    if (!usePopover && popoverOpen) {
      setPopoverOpen(false);
    }
  }, [popoverOpen, usePopover]);

  useEffect(() => {
    setPopoverOpen(false);
  }, [repositoryPath]);

  useEffect(() => {
    if (wasOpenRef.current && !popoverOpen && repositoryPath) {
      refreshGitRepositoryStats(repositoryPath);
    }
    wasOpenRef.current = popoverOpen;
  }, [popoverOpen, repositoryPath]);

  useEffect(() => {
    if (!popoverOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (shouldDismissTopbarGitPopoverOnPointerDown(event.target, triggerRef.current)) {
        setPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector(OPEN_INNER_OVERLAY_SELECTOR)) return;
      setPopoverOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [popoverOpen]);

  const button = (
    <button
      ref={triggerRef}
      type="button"
      className={`app-chat-topbar-git-stats${popoverOpen ? " app-chat-topbar-git-stats--open" : ""}`}
      aria-label={`Git 变更合计，新增 ${gitStats.additions} 行，删除 ${gitStats.deletions} 行`}
      aria-haspopup={usePopover ? "dialog" : undefined}
      aria-expanded={usePopover ? popoverOpen : undefined}
      title={
        usePopover
          ? "查看并操作 Git 变更（含已暂存和未暂存）"
          : "查看 Git 变更（含已暂存和未暂存）"
      }
      onClick={() => {
        if (usePopover) {
          setPopoverOpen((open) => !open);
          return;
        }
        requestGitPanelFocus(repositoryPath);
      }}
    >
      <span className="app-chat-topbar-git-stats__add">+{gitStats.additions}</span>
      <span className="app-chat-topbar-git-stats__separator" aria-hidden="true">/</span>
      <span className="app-chat-topbar-git-stats__del">−{gitStats.deletions}</span>
    </button>
  );

  if (!usePopover) {
    return button;
  }

  return (
    <Popover
      trigger={[]}
      placement="bottomLeft"
      open={popoverOpen}
      zIndex={950}
      destroyOnHidden
      arrow={false}
      classNames={{ root: "app-topbar-git-popover" }}
      styles={{ container: { padding: 0 }, content: { padding: 0 } }}
      content={
        popoverOpen ? (
          <TopbarGitPopoverContent
            repositoryPath={repositoryPath}
            repositoryName={repositoryName}
            activeRepository={activeRepository}
            activeProject={activeProject}
            activeWorkspaceFocus={activeWorkspaceFocus}
            repositories={repositories}
            paneIndex={paneIndex}
            onClose={closePopover}
          />
        ) : null
      }
    >
      {button}
    </Popover>
  );
}
