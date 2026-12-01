import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LEFT_SIDEBAR_SCROLLING_CLASS } from "../../constants/leftSidebarScrollPerformance";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import { GitHistoryDrawer } from "./GitHistoryDrawer";
import { GitPanelMoreMenu } from "./GitPanelMoreMenu";
import { safeUnlistenPromise } from "../../utils/safeTauriUnlisten";
import { startGitWatcher, stopGitWatcher } from "../../services/git";
import { openRepositoryRemoteInBrowser } from "../../services/openRepositoryRemote";
import {
  pullWorkspaceRepositories,
  summarizeGitWorkspacePullResults,
} from "../../services/gitWorkspaceSync";
import { Button, Empty, message } from "antd";
import {
  ArrowDownOutlined,
  ReloadOutlined,
  SlidersOutlined,
} from "@ant-design/icons";
import type { GitPanelRepositoryEntry } from "../../utils/workspaceRepositoryTreeSelect";
import {
  GIT_MULTI_REPO_LOAD_STAGGER_MS,
  GIT_MULTI_REPO_WATCHER_REFRESH_MS,
  GIT_MULTI_REPO_WATCHER_RESTART_MS,
} from "./gitPanelUtils";
import { GitMultiRepoLazySection } from "./GitMultiRepoLazySection";
import { GitRepoSection } from "./GitRepoSection";
import { GitWorkspaceCommitPush } from "./GitWorkspaceCommitPush";
import { createBranchCompareTabPath } from "../../utils/branchCompareTab";
import type { GitPanelOpenFileOptions } from "./types";

interface Props {
  repositoryEntries: GitPanelRepositoryEntry[];
  headerPrefix?: ReactNode;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  activeRepositoryPath?: string;
  lazyMount?: boolean;
  multiRepoTitle?: string;
  onManageRepositories?: () => void;
}

const MULTI_REPO_EAGER_EXPAND_LIMIT = 4;

export function GitMultiRepoPanel({
  repositoryEntries,
  headerPrefix,
  onOpenFile,
  activeRepositoryPath = "",
  lazyMount = true,
  multiRepoTitle,
  onManageRepositories,
}: Props) {
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [historyRepositoryPath, setHistoryRepositoryPath] = useState("");
  const [openingRemote, setOpeningRemote] = useState(false);
  const [pullingAll, setPullingAll] = useState(false);
  const refreshByPathRef = useRef(new Map<string, () => void>());
  const watchedPathsRef = useRef(new Set<string>());
  const [watchedPathsVersion, setWatchedPathsVersion] = useState(0);
  const watcherRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watcherRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRefreshPathsRef = useRef(new Set<string>());
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const setScrollBodyRef = useCallback((node: HTMLDivElement | null) => {
    scrollBodyRef.current = node;
    setScrollRoot(node);
  }, []);
  useScrollEndClass(scrollBodyRef, LEFT_SIDEBAR_SCROLLING_CLASS, 220, {
    relieveSidePanelPriority: true,
  });

  useEffect(() => {
    const validPaths = new Set(repositoryEntries.map((entry) => entry.path).filter(Boolean));
    for (const path of [...refreshByPathRef.current.keys()]) {
      if (!validPaths.has(path)) {
        refreshByPathRef.current.delete(path);
      }
    }
  }, [repositoryEntries]);

  const registerRefresh = useCallback((path: string, refresh: () => void) => {
    refreshByPathRef.current.set(path, refresh);
    return () => {
      refreshByPathRef.current.delete(path);
    };
  }, []);

  const refreshAllRepositories = useCallback(() => {
    for (const refresh of refreshByPathRef.current.values()) {
      refresh();
    }
  }, []);

  const handleWatchScopeChange = useCallback((path: string, shouldWatch: boolean) => {
    const trimmed = path.trim();
    if (!trimmed) return;
    const watched = watchedPathsRef.current;
    const had = watched.has(trimmed);
    if (shouldWatch) {
      if (had) return;
      watched.add(trimmed);
      setWatchedPathsVersion((version) => version + 1);
      return;
    }
    if (!had) return;
    watched.delete(trimmed);
    setWatchedPathsVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    const validPaths = new Set(repositoryEntries.map((entry) => entry.path).filter(Boolean));
    for (const path of [...watchedPathsRef.current]) {
      if (!validPaths.has(path)) {
        watchedPathsRef.current.delete(path);
      }
    }

    if (watcherRestartTimerRef.current) {
      clearTimeout(watcherRestartTimerRef.current);
    }

    watcherRestartTimerRef.current = setTimeout(() => {
      watcherRestartTimerRef.current = null;
      const paths = [...watchedPathsRef.current].filter((path) => validPaths.has(path));
      if (paths.length === 0) {
        void stopGitWatcher().catch(() => {});
        return;
      }
      void startGitWatcher(paths).catch(() => {});
    }, GIT_MULTI_REPO_WATCHER_RESTART_MS);

    return () => {
      if (watcherRestartTimerRef.current) {
        clearTimeout(watcherRestartTimerRef.current);
        watcherRestartTimerRef.current = null;
      }
      void stopGitWatcher().catch(() => {});
    };
  }, [repositoryEntries, watchedPathsVersion]);

  useEffect(() => {
    const unlisten = listen<{ path?: string }>("git-changed", (event) => {
      const changedPath = event.payload?.path?.trim();
      if (changedPath) {
        pendingRefreshPathsRef.current.add(changedPath);
      } else {
        for (const path of watchedPathsRef.current) {
          pendingRefreshPathsRef.current.add(path);
        }
      }
      if (watcherRefreshTimerRef.current) {
        clearTimeout(watcherRefreshTimerRef.current);
      }
      watcherRefreshTimerRef.current = setTimeout(() => {
        watcherRefreshTimerRef.current = null;
        const paths = [...pendingRefreshPathsRef.current];
        pendingRefreshPathsRef.current.clear();
        const watched = watchedPathsRef.current;
        for (const path of paths) {
          if (!watched.has(path)) continue;
          refreshByPathRef.current.get(path)?.();
        }
      }, GIT_MULTI_REPO_WATCHER_REFRESH_MS);
    });

    return () => {
      if (watcherRefreshTimerRef.current) {
        clearTimeout(watcherRefreshTimerRef.current);
        watcherRefreshTimerRef.current = null;
      }
      pendingRefreshPathsRef.current.clear();
      safeUnlistenPromise(unlisten);
    };
  }, []);

  useEffect(
    () => () => {
      if (watcherRefreshTimerRef.current) {
        clearTimeout(watcherRefreshTimerRef.current);
        watcherRefreshTimerRef.current = null;
      }
      if (watcherRestartTimerRef.current) {
        clearTimeout(watcherRestartTimerRef.current);
        watcherRestartTimerRef.current = null;
      }
      pendingRefreshPathsRef.current.clear();
      refreshByPathRef.current.clear();
      watchedPathsRef.current.clear();
    },
    [],
  );

  const historyRepoOptions = repositoryEntries.map((entry) => ({
    label: entry.name,
    value: entry.path,
  }));

  const openHistoryForRepository = useCallback((path: string) => {
    if (!path.trim()) {
      return;
    }
    setHistoryRepositoryPath(path.trim());
    setHistoryDrawerOpen(true);
  }, []);

  const handleOpenActiveRepoInBrowser = useCallback(() => {
    const path = activeRepositoryPath.trim() || repositoryEntries[0]?.path || "";
    if (!path || openingRemote) {
      return;
    }
    setOpeningRemote(true);
    void openRepositoryRemoteInBrowser(path)
      .then((result) => {
        if (!result.ok) {
          message.warning(result.message);
        }
      })
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        message.error(`打开失败: ${msg}`);
      })
      .finally(() => {
        setOpeningRemote(false);
      });
  }, [activeRepositoryPath, openingRemote, repositoryEntries]);

  const handlePullAllRepositories = useCallback(async () => {
    if (pullingAll || repositoryEntries.length === 0) return;
    setPullingAll(true);
    try {
      const results = await pullWorkspaceRepositories(
        repositoryEntries.map((entry) => ({ path: entry.path, name: entry.name })),
      );
      refreshAllRepositories();
      const summary = summarizeGitWorkspacePullResults(results);
      if (summary.failed.length > 0) {
        const detail = summary.failed
          .map((item) => `${item.name}：${item.error ?? "未知错误"}`)
          .join("；");
        message.error(`部分仓库拉取失败：${detail}`);
        return;
      }
      message.success(`已拉取 ${summary.succeededCount} 个仓库`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      message.error(`批量拉取失败：${errMsg}`);
    } finally {
      setPullingAll(false);
    }
  }, [pullingAll, refreshAllRepositories, repositoryEntries]);

  const activePathKey = activeRepositoryPath.trim();
  const moreMenuRepository =
    (activePathKey
      ? repositoryEntries.find((entry) => entry.path.trim() === activePathKey)
      : undefined) ?? repositoryEntries[0];
  const eagerExpand = repositoryEntries.length <= MULTI_REPO_EAGER_EXPAND_LIMIT || !lazyMount;

  return (
    <div className="app-git-panel app-git-panel--multi">
      <div className="git-panel-header">
        {headerPrefix ? <div className="git-panel-header-prefix">{headerPrefix}</div> : null}
        <div className="git-panel-header-left">
          {onManageRepositories ? (
            <button
              type="button"
              className="git-panel-multi-count git-panel-multi-count--interactive"
              title={
                multiRepoTitle
                  ? `多仓工作区「${multiRepoTitle}」：${repositoryEntries.length} 个仓库（点击调整仓库）`
                  : `${repositoryEntries.length} 个仓库（点击调整）`
              }
              onClick={(event) => {
                event.stopPropagation();
                onManageRepositories();
              }}
            >
              <span>{repositoryEntries.length} 仓</span>
              <SlidersOutlined className="git-panel-multi-count__icon" />
            </button>
          ) : (
            <span className="git-panel-multi-count">{repositoryEntries.length} 个仓库</span>
          )}
        </div>
        <div className="git-panel-header-right">
          {repositoryEntries.length > 0 ? (
            <>
              <Button
                type="text"
                size="small"
                className="git-workspace-sync-btn"
                icon={<ReloadOutlined />}
                aria-label="刷新全部仓库 Git 状态"
                title="刷新全部仓库状态"
                onClick={(event) => {
                  event.stopPropagation();
                  refreshAllRepositories();
                }}
              />
              <Button
                type="text"
                size="small"
                className="git-workspace-sync-btn"
                icon={<ArrowDownOutlined />}
                loading={pullingAll}
                aria-label="拉取全部仓库"
                title="拉取全部仓库 (git pull)"
                onClick={(event) => {
                  event.stopPropagation();
                  void handlePullAllRepositories();
                }}
              />
            </>
          ) : null}
          <GitWorkspaceCommitPush
            repositoryEntries={repositoryEntries}
            onAfterSync={refreshAllRepositories}
          />
          {moreMenuRepository ? (
            <GitPanelMoreMenu
              repositoryPath={moreMenuRepository.path}
              repositoryName={moreMenuRepository.name}
              executionEngine={moreMenuRepository.executionEngine}
              historyActive={historyDrawerOpen}
              onOpenHistory={() => openHistoryForRepository(moreMenuRepository.path)}
              onOpenBranchCompare={
                onOpenFile
                  ? () =>
                      onOpenFile(createBranchCompareTabPath(moreMenuRepository.path), {
                        fileRootPath: moreMenuRepository.path,
                        branchCompare: { repositoryName: moreMenuRepository.name },
                      })
                  : undefined
              }
              onOpenInBrowser={handleOpenActiveRepoInBrowser}
              openingBrowser={openingRemote}
            />
          ) : null}
        </div>
      </div>
      <div ref={setScrollBodyRef} className="git-panel-multi-body">
        {repositoryEntries.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="当前多仓工作区暂无成员仓库"
            style={{ padding: "28px 12px" }}
          >
            {onManageRepositories ? (
              <Button type="primary" size="small" onClick={onManageRepositories}>
                添加仓库
              </Button>
            ) : null}
          </Empty>
        ) : (
          repositoryEntries.map((entry, index) => {
            const sectionProps = {
              entry,
              defaultExpanded: eagerExpand,
              loadDelayMs: lazyMount && !eagerExpand ? index * GIT_MULTI_REPO_LOAD_STAGGER_MS : 0,
              registerRefresh,
              onWatchScopeChange: handleWatchScopeChange,
              onOpenFile,
              onOpenHistory: () => openHistoryForRepository(entry.path),
            };
            if (lazyMount && !eagerExpand) {
              return (
                <GitMultiRepoLazySection key={entry.path} scrollRoot={scrollRoot} {...sectionProps} />
              );
            }
            return (
              <GitRepoSection
                key={entry.path}
                {...sectionProps}
                externalInView
              />
            );
          })
        )}
      </div>
      <GitHistoryDrawer
        open={historyDrawerOpen}
        repositoryOptions={historyRepoOptions}
        defaultRepositoryPath={
          historyRepositoryPath || activeRepositoryPath.trim() || repositoryEntries[0]?.path || ""
        }
        onClose={() => setHistoryDrawerOpen(false)}
        onOpenFile={onOpenFile}
        onRepositoryRefresh={refreshAllRepositories}
      />
    </div>
  );
}
