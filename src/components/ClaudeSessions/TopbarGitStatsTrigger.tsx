import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover, Spin } from "antd";
import { LoadingOutlined } from "@ant-design/icons";
import { markPaneActive } from "../../stores/activePaneIndexStore";
import { refreshGitRepositoryStats, type GitRepositoryStats } from "../../stores/gitRepositoryStatsStore";
import {
  getGitOperationActivitySnapshot,
  subscribeGitOperationActivity,
} from "../../stores/gitOperationActivityStore";
import {
  openEditMultiRepoWorkspaceModal,
  useActiveMultiRepoWorkspace,
} from "../../stores/multiRepoWorkspaceStore";
import {
  WISE_TOPBAR_GIT_POPOVER_TOGGLE,
  type TopbarGitPopoverToggleDetail,
} from "../../constants/gitUiEvents";
import type { ProjectItem, Repository } from "../../types";
import type { MultiRepoWorkspace } from "../../types/multiRepoWorkspace";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import { resolveMultiRepoGitPanelEntries } from "../../utils/multiRepoWorkspace";
import {
  resolveGitPanelRepositoryEntries,
  type GitPanelRepositoryEntry,
} from "../../utils/workspaceRepositoryTreeSelect";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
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
  ".ant-notification",
  ".ant-message",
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
  executionEngine?: SessionExecutionEngine;
  model?: string;
  paneIndex: number;
}

function TopbarGitPopoverContent({
  repositoryPath,
  repositoryName,
  activeRepository,
  activeProject,
  activeWorkspaceFocus = "repository",
  repositories,
  executionEngine,
  model,
  paneIndex,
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
    },
    [openRepositoryFile, paneIndex, repositoryPath],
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
          executionEngine={useMultiRepo ? undefined : executionEngine}
          model={useMultiRepo ? undefined : model}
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
  executionEngine?: SessionExecutionEngine;
  model?: string;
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
  executionEngine,
  model,
  paneIndex,
}: TopbarGitStatsTriggerProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);
  const wasBusyRef = useRef(false);

  const subscribeActivity = useCallback(
    (onStoreChange: () => void) => subscribeGitOperationActivity(repositoryPath, onStoreChange),
    [repositoryPath],
  );
  const getActivity = useCallback(
    () => getGitOperationActivitySnapshot(repositoryPath),
    [repositoryPath],
  );
  const busy = useSyncExternalStore(subscribeActivity, getActivity, getActivity);

  // stats 里的分支来自共享 git_status 轮询；首帧未就绪时退回仓库元数据。
  const branchLabel =
    (gitStats.branch === undefined ? activeRepository?.branch : gitStats.branch)
      ?.trim()
      .replace(/^refs\/heads\//, "") || null;


  useEffect(() => {
    setPopoverOpen(false);
  }, [repositoryPath]);

  // ⌘G / Ctrl+G：只切换当前活动 pane 的弹层；其它 pane 收到事件时收起，避免多个弹层同时展开。
  useEffect(() => {
    const handleToggle = (event: Event) => {
      const detail = (event as CustomEvent<TopbarGitPopoverToggleDetail>).detail;
      if (!detail || detail.paneIndex !== paneIndex) {
        setPopoverOpen(false);
        return;
      }
      setPopoverOpen((open) => !open);
    };
    window.addEventListener(WISE_TOPBAR_GIT_POPOVER_TOGGLE, handleToggle);
    return () => window.removeEventListener(WISE_TOPBAR_GIT_POPOVER_TOGGLE, handleToggle);
  }, [paneIndex]);

  useEffect(() => {
    if (wasOpenRef.current && !popoverOpen && repositoryPath) {
      refreshGitRepositoryStats(repositoryPath);
    }
    wasOpenRef.current = popoverOpen;
  }, [popoverOpen, repositoryPath]);

  // 弹层关闭后操作才结束时，补一次刷新让徽标数字/分支跟上结果。
  useEffect(() => {
    if (wasBusyRef.current && !busy && !popoverOpen && repositoryPath) {
      refreshGitRepositoryStats(repositoryPath);
    }
    wasBusyRef.current = busy;
  }, [busy, popoverOpen, repositoryPath]);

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
      className={`app-chat-topbar-git-stats${popoverOpen ? " app-chat-topbar-git-stats--open" : ""}${busy ? " app-chat-topbar-git-stats--busy" : ""}`}
      aria-label={`Git 变更合计${branchLabel ? `，分支 ${branchLabel}` : ""}，新增 ${gitStats.additions} 行，删除 ${gitStats.deletions} 行${busy ? "，Git 操作进行中" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={popoverOpen}
      aria-busy={busy}
      title={busy ? "Git 操作进行中…" : "查看并操作 Git 变更（含已暂存和未暂存）"}
      onClick={() => {
        setPopoverOpen((open) => !open);
      }}
    >
      {branchLabel ? (
        <span className="app-chat-topbar-git-stats__branch" title={branchLabel}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <line x1="6" y1="3" x2="6" y2="19" />
            <circle cx="18" cy="6" r="3" />
            <circle cx="6" cy="18" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
          </svg>
          <span className="app-chat-topbar-git-stats__branch-name">{branchLabel}</span>
        </span>
      ) : null}
      <span className="app-chat-topbar-git-stats__add">+{gitStats.additions}</span>
      <span className="app-chat-topbar-git-stats__separator" aria-hidden="true">/</span>
      <span className="app-chat-topbar-git-stats__del">−{gitStats.deletions}</span>
      {busy ? (
        <LoadingOutlined className="app-chat-topbar-git-stats__busy" aria-hidden="true" />
      ) : null}
    </button>
  );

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
            executionEngine={executionEngine}
            model={model}
            paneIndex={paneIndex}
          />
        ) : null
      }
    >
      {button}
    </Popover>
  );
}
