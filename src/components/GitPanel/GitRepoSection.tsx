import { RepositoryCardActions } from "./RepositoryCardActions";
import { memo, startTransition, useCallback, useEffect, useRef, useState, type Ref } from "react";
import { useInView, useInViewActive } from "../../hooks/useInView";
import { listen } from "@tauri-apps/api/event";
import { safeUnlistenPromise } from "../../utils/safeTauriUnlisten";
import { Empty, Spin, message } from "antd";
import { DownOutlined, RightOutlined } from "@ant-design/icons";
import {
  gitCommit,
  gitDiscard,
  gitDiscardAll,
  gitFetch,
  gitInit,
  gitPull,
  gitStage,
  gitStagePaths,
  gitStageAll,
  gitStatus,
  gitStatusSummary,
  gitUnstage,
  gitUnstageAll,
} from "../../services/git";
import {
  getResolvedGitStatus,
  peekWarmGitStatus,
  rememberGitStatus,
} from "../../services/gitStatusWarmCache";
import { openRepositoryRemoteInBrowser } from "../../services/openRepositoryRemote";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { WISE_GIT_REPOSITORY_STATUS_REFRESH, type GitRepositoryStatusRefreshDetail } from "../../constants/gitUiEvents";
import {
  commitPullPushRepository,
  gitCommitPullPushNoopMessage,
  gitCommitPullPushSuccessMessage,
  needsPublishBranch,
} from "../../services/gitCommitPullPush";
import { maybeAutoCodeReviewAfterCommit } from "../../services/codeReview";
import { refreshGitRepositoryStats } from "../../stores/gitRepositoryStatsStore";
import { refreshGitRepositoryExplorerStatus } from "../../stores/gitRepositoryExplorerStatusStore";
import { beginGitOperationActivity, endGitOperationActivity } from "../../stores/gitOperationActivityStore";
import type { GitStatusResponse } from "../../types";
import { normalizeConventionalCommitMessage } from "../../utils/conventionalCommitMessage";
import { DiffMode } from "./DiffMode";
import { GitPanelMoreMenu } from "./GitPanelMoreMenu";
import { GitSyncActions } from "./GitSyncActions";
import { InitMode } from "./InitMode";
import { runGitSyncAction, type GitSyncActionKind } from "./gitSyncActionRunner";
import { runGitPanelAction } from "./runGitPanelAction";
import {
  GIT_WATCHER_REFRESH_MS,
  gitStatusHeaderSnapshotEqual,
  gitStatusSnapshotEqual,
  hasUnstagedFilesUnderDirectory,
  type GitStatusHeaderSnapshot,
  workingTreeNeedsCommitMessage,
} from "./gitPanelUtils";
import { startGitPanelPush, type GitCommitDraftHandle } from "./promptGitCommitMessage";
import { createBranchCompareTabPath } from "../../utils/branchCompareTab";
import type { GitPanelOpenFileOptions } from "./types";

export interface GitRepoSectionEntry {
  repositoryId: number;
  path: string;
  name: string;
  executionEngine?: SessionExecutionEngine;
  openAppId?: string | null;
}

interface Props {
  entry: GitRepoSectionEntry;
  defaultExpanded?: boolean;
  /** 多仓模式下错峰加载 header 状态，展开时立即加载。 */
  loadDelayMs?: number;
  /** 多仓面板统一注册 watcher 刷新，避免每仓独立监听。 */
  registerRefresh?: (path: string, refresh: () => void) => () => void;
  /** 多仓面板按可见/展开范围注册 file watcher。 */
  onWatchScopeChange?: (path: string, shouldWatch: boolean) => void;
  /** 多仓面板展开状态变更回调（用于按需加载 diff 详情）。 */
  onExpandedChange?: (path: string, expanded: boolean) => void;
  /** 多仓 lazy 容器注入的视口状态，避免重复 IntersectionObserver。 */
  externalInView?: boolean;
  externalSectionRef?: Ref<HTMLElement | null>;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  onOpenHistory?: () => void;
}

function formatBranchLabel(
  status: GitStatusResponse | null,
  header: GitStatusHeaderSnapshot | null,
): string {
  const branch = status?.branch?.trim() ?? header?.branch?.trim();
  if (!branch) return "Git";
  const ahead = status?.ahead ?? header?.ahead ?? 0;
  const behind = status?.behind ?? header?.behind ?? 0;
  const publishNeeded = needsPublishBranch({
    branch: status?.branch ?? header?.branch ?? null,
    upstream: status?.upstream ?? header?.upstream ?? null,
  });
  let suffix = "";
  if (ahead > 0 || behind > 0 || publishNeeded) suffix += "+";
  return `${branch}${suffix}`;
}

function emptyGitSyncStatus(): GitStatusResponse {
  return {
    branch: "",
    ahead: 0,
    behind: 0,
    additions: 0,
    deletions: 0,
    upstream: null,
    staged: [],
    unstaged: [],
  };
}

function GitRepoSectionInner({
  entry,
  defaultExpanded = true,
  loadDelayMs = 0,
  registerRefresh,
  onWatchScopeChange,
  onExpandedChange,
  externalInView,
  externalSectionRef,
  onOpenFile,
  onOpenHistory,
}: Props) {
  const repositoryPath = entry.path;
  const isMultiRepo = Boolean(registerRefresh);
  const useExternalInView = externalInView !== undefined;
  const [sectionRefSticky, inViewSticky] = useInView("160px", !isMultiRepo && !useExternalInView);
  const [sectionRefActive, inViewActive] = useInViewActive("160px", isMultiRepo && !useExternalInView);
  const sectionRef = externalSectionRef ?? (isMultiRepo ? sectionRefActive : sectionRefSticky);
  const inView = useExternalInView ? externalInView : isMultiRepo ? inViewActive : inViewSticky;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [headerReady, setHeaderReady] = useState(false);
  const shouldLoadHeader = expanded || inView || (isMultiRepo && headerReady);
  const [status, setStatus] = useState<GitStatusResponse | null>(null);
  const [headerSnapshot, setHeaderSnapshot] = useState<GitStatusHeaderSnapshot | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [openingRemote, setOpeningRemote] = useState(false);
  const [loading, setLoading] = useState<Record<string, boolean>>({
    status: false,
    stage: false,
    unstage: false,
    commit: false,
    push: false,
    pull: false,
    fetch: false,
    discard: false,
    stageAll: false,
    unstageAll: false,
    discardAll: false,
    init: false,
  });

  const statusRef = useRef<GitStatusResponse | null>(null);
  const commitDraftHandleRef = useRef<GitCommitDraftHandle | null>(null);
  const headerSnapshotRef = useRef<GitStatusHeaderSnapshot | null>(null);
  const runningActions = useRef(new Set<string>());
  const gitSyncActiveRef = useRef<GitSyncActionKind | null>(null);
  const lastActionTime = useRef(new Map<string, number>());
  const watcherRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncOpsInFlightRef = useRef(0);
  const pendingSilentRefreshRef = useRef(false);
  const loadRequestIdRef = useRef(0);
  const shouldLoadHeaderRef = useRef(shouldLoadHeader);
  shouldLoadHeaderRef.current = shouldLoadHeader;
  const silentRefreshRef = useRef<() => void>(() => {});
  const mountedRef = useRef(true);
  const DEBOUNCE_MS = 400;

  const handleOpenRepoFile = useCallback(
    (path: string, options?: GitPanelOpenFileOptions) => {
      onOpenFile?.(path, {
        ...options,
        fileRootPath: options?.fileRootPath?.trim() || repositoryPath,
      });
    },
    [onOpenFile, repositoryPath],
  );

  const handleOpenBranchCompare = useCallback(
    (opts?: { baseRef?: string; headRef?: string }) => {
      if (!repositoryPath || !onOpenFile) return;
      handleOpenRepoFile(createBranchCompareTabPath(repositoryPath), {
        branchCompare: {
          repositoryName: entry.name,
          baseRef: opts?.baseRef,
          headRef: opts?.headRef,
        },
      });
    },
    [entry.name, handleOpenRepoFile, onOpenFile, repositoryPath],
  );

  useEffect(() => {
    mountedRef.current = true;
    setHeaderReady(false);
    gitSyncActiveRef.current = null;
    runningActions.current.clear();
    return () => {
      mountedRef.current = false;
      loadRequestIdRef.current += 1;
    };
  }, [repositoryPath]);

  const loadStatus = useCallback(async (opts?: { silent?: boolean }) => {
    if (!repositoryPath) return;
    const silent = opts?.silent ?? false;
    const requestId = ++loadRequestIdRef.current;
    if (!silent) {
      setLoading((prev) => ({ ...prev, status: true }));
    }
    try {
      const warm = peekWarmGitStatus(repositoryPath);
      const result = warm ? await warm : await gitStatus(repositoryPath);
      rememberGitStatus(repositoryPath, result);
      if (requestId !== loadRequestIdRef.current || !mountedRef.current) return;
      const apply = () => {
        if (!mountedRef.current) return;
        if (gitStatusSnapshotEqual(statusRef.current, result)) {
          return;
        }
        statusRef.current = result;
        setStatus(result);
        setHeaderReady(true);
        setErrors((prev) => {
          if (!prev.status) return prev;
          const next = { ...prev };
          delete next.status;
          return next;
        });
      };
      if (silent) {
        startTransition(apply);
      } else {
        apply();
      }
    } catch (e) {
      if (requestId !== loadRequestIdRef.current || !mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      const applyErr = () => {
        if (!mountedRef.current) return;
        statusRef.current = null;
        setErrors((prev) => ({ ...prev, status: msg }));
        setStatus(null);
      };
      if (silent) {
        startTransition(applyErr);
      } else {
        applyErr();
      }
    } finally {
      if (requestId === loadRequestIdRef.current && !silent && mountedRef.current) {
        setLoading((prev) => ({ ...prev, status: false }));
      }
    }
  }, [repositoryPath]);

  const loadSummary = useCallback(async (opts?: { silent?: boolean }) => {
    if (!repositoryPath) return;
    const silent = opts?.silent ?? false;
    const requestId = ++loadRequestIdRef.current;
    if (!silent) {
      setLoading((prev) => ({ ...prev, status: true }));
    }
    try {
      const result = await gitStatusSummary(repositoryPath);
      if (requestId !== loadRequestIdRef.current || !mountedRef.current) return;
      const snapshot: GitStatusHeaderSnapshot = {
        additions: result.additions,
        deletions: result.deletions,
        branch: result.branch,
        ahead: result.ahead,
        behind: result.behind,
        stagedCount: result.stagedCount,
        unstagedCount: result.unstagedCount,
        upstream: result.upstream ?? null,
      };
      const apply = () => {
        if (!mountedRef.current) return;
        if (gitStatusHeaderSnapshotEqual(headerSnapshotRef.current, snapshot)) {
          return;
        }
        headerSnapshotRef.current = snapshot;
        setHeaderSnapshot(snapshot);
        setHeaderReady(true);
        setErrors((prev) => {
          if (!prev.status) return prev;
          const next = { ...prev };
          delete next.status;
          return next;
        });
      };
      if (silent) {
        startTransition(apply);
      } else {
        apply();
      }
    } catch (e) {
      if (requestId !== loadRequestIdRef.current || !mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      const applyErr = () => {
        if (!mountedRef.current) return;
        headerSnapshotRef.current = null;
        setErrors((prev) => ({ ...prev, status: msg }));
        setHeaderSnapshot(null);
      };
      if (silent) {
        startTransition(applyErr);
      } else {
        applyErr();
      }
    } finally {
      if (requestId === loadRequestIdRef.current && !silent && mountedRef.current) {
        setLoading((prev) => ({ ...prev, status: false }));
      }
    }
  }, [repositoryPath]);

  const silentRefresh = useCallback(() => {
    if (!shouldLoadHeaderRef.current) return;
    if (syncOpsInFlightRef.current > 0) {
      pendingSilentRefreshRef.current = true;
      return;
    }
    if (expanded) {
      void loadStatus({ silent: true });
      return;
    }
    if (isMultiRepo) {
      void loadSummary({ silent: true });
      return;
    }
    void loadStatus({ silent: true });
  }, [expanded, isMultiRepo, loadStatus, loadSummary]);

  silentRefreshRef.current = silentRefresh;

  const silentRefreshForRegistry = useCallback(() => {
    silentRefreshRef.current();
  }, []);

  const beginGitSyncOperation = useCallback(() => {
    syncOpsInFlightRef.current += 1;
    if (repositoryPath) beginGitOperationActivity(repositoryPath);
  }, [repositoryPath]);

  const endGitSyncOperation = useCallback(() => {
    syncOpsInFlightRef.current = Math.max(0, syncOpsInFlightRef.current - 1);
    if (repositoryPath) endGitOperationActivity(repositoryPath);
    if (syncOpsInFlightRef.current === 0 && pendingSilentRefreshRef.current) {
      pendingSilentRefreshRef.current = false;
      void loadStatus({ silent: true });
    }
  }, [loadStatus, repositoryPath]);

  useEffect(() => {
    const resolved = repositoryPath ? getResolvedGitStatus(repositoryPath) : null;
    statusRef.current = resolved;
    setStatus(resolved);
    headerSnapshotRef.current = null;
    setHeaderSnapshot(null);
  }, [repositoryPath]);

  useEffect(() => {
    if (!shouldLoadHeader) return;
    if (expanded) {
      if (statusRef.current) return;
    } else if (isMultiRepo) {
      if (headerSnapshotRef.current) return;
    } else if (statusRef.current) {
      return;
    }
    let cancelled = false;
    const delay = expanded ? 0 : loadDelayMs;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      if (expanded || !isMultiRepo) {
        void loadStatus({ silent: delay > 0 });
      } else {
        void loadSummary({ silent: delay > 0 });
      }
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [shouldLoadHeader, expanded, isMultiRepo, loadDelayMs, loadStatus, loadSummary]);

  useEffect(() => {
    if (shouldLoadHeader) return;
    if (isMultiRepo) return;
    loadRequestIdRef.current += 1;
    statusRef.current = null;
    headerSnapshotRef.current = null;
    setStatus(null);
    setHeaderSnapshot(null);
    setHeaderReady(false);
    setErrors({});
  }, [isMultiRepo, shouldLoadHeader]);

  useEffect(() => {
    if (!isMultiRepo || !expanded || inView) return;
    setExpanded(false);
    onExpandedChange?.(repositoryPath, false);
  }, [isMultiRepo, expanded, inView, onExpandedChange, repositoryPath]);

  useEffect(() => {
    if (!onWatchScopeChange) return;
    onWatchScopeChange(repositoryPath, shouldLoadHeader);
    return () => {
      onWatchScopeChange(repositoryPath, false);
    };
  }, [onWatchScopeChange, repositoryPath, shouldLoadHeader]);

  useEffect(() => {
    if (expanded) return;
    if (!statusRef.current) return;
    const current = statusRef.current;
    const snapshot: GitStatusHeaderSnapshot = {
      additions: current.additions,
      deletions: current.deletions,
      branch: current.branch,
      ahead: current.ahead,
      behind: current.behind,
      stagedCount: current.staged.length,
      unstagedCount: current.unstaged.length,
      upstream: current.upstream ?? null,
    };
    headerSnapshotRef.current = snapshot;
    setHeaderSnapshot(snapshot);
    statusRef.current = null;
    setStatus(null);
  }, [expanded]);

  useEffect(() => {
    if (registerRefresh) {
      return registerRefresh(repositoryPath, silentRefreshForRegistry);
    }

    const unlisten = listen<{ path?: string }>("git-changed", (event) => {
      const changedPath = event.payload?.path?.trim();
      if (changedPath && changedPath !== repositoryPath) return;
      if (syncOpsInFlightRef.current > 0) {
        pendingSilentRefreshRef.current = true;
        return;
      }
      if (watcherRefreshTimer.current) {
        clearTimeout(watcherRefreshTimer.current);
      }
      watcherRefreshTimer.current = setTimeout(() => {
        watcherRefreshTimer.current = null;
        if (syncOpsInFlightRef.current > 0) {
          pendingSilentRefreshRef.current = true;
          return;
        }
        void loadStatus({ silent: true });
      }, GIT_WATCHER_REFRESH_MS);
    });

    return () => {
      if (watcherRefreshTimer.current) {
        clearTimeout(watcherRefreshTimer.current);
        watcherRefreshTimer.current = null;
      }
      safeUnlistenPromise(unlisten);
    };
  }, [loadStatus, registerRefresh, repositoryPath, silentRefreshForRegistry]);

  useEffect(() => {
    const onPanelRefresh = (event: Event) => {
      const path = (event as CustomEvent<GitRepositoryStatusRefreshDetail>).detail?.path?.trim();
      if (path && path !== repositoryPath) return;
      void loadStatus({ silent: true });
    };
    window.addEventListener(WISE_GIT_REPOSITORY_STATUS_REFRESH, onPanelRefresh);
    return () => {
      window.removeEventListener(WISE_GIT_REPOSITORY_STATUS_REFRESH, onPanelRefresh);
    };
  }, [loadStatus, repositoryPath]);

  const runAction = useCallback(
    (action: string, fn: () => Promise<void>) =>
      runGitPanelAction({
        action,
        debounceMs: DEBOUNCE_MS,
        lastActionTime: lastActionTime.current,
        runningActions: runningActions.current,
        setLoading,
        setErrors,
        beginGitSyncOperation,
        endGitSyncOperation,
        refreshStatus: () => loadStatus({ silent: true }),
        fn,
      }),
    [beginGitSyncOperation, endGitSyncOperation, loadStatus],
  );

  const handleStage = useCallback(
    (filePath: string) =>
      void runAction("stage", async () => {
        if (!repositoryPath) return;
        if (status && hasUnstagedFilesUnderDirectory(status.unstaged, filePath)) {
          await gitStagePaths(repositoryPath, [filePath]);
          return;
        }
        await gitStage(repositoryPath, filePath);
      }),
    [repositoryPath, status, runAction],
  );

  const handleUnstage = useCallback(
    (filePath: string) => runAction("unstage", () => gitUnstage(repositoryPath!, filePath)),
    [repositoryPath, runAction],
  );

  const handleDiscard = useCallback(
    (filePath: string) => runAction("discard", () => gitDiscard(repositoryPath!, filePath)),
    [repositoryPath, runAction],
  );

  const handleStageAll = useCallback(() => {
    void runAction("stageAll", async () => {
      if (!repositoryPath) return;
      await gitStageAll(repositoryPath);
    });
  }, [repositoryPath, runAction]);

  const handleUnstageAll = useCallback(() => {
    void runAction("unstageAll", async () => {
      if (!repositoryPath) return;
      await gitUnstageAll(repositoryPath);
    });
  }, [repositoryPath, runAction]);

  const handleDiscardAll = useCallback(
    () =>
      void runAction("discardAll", async () => {
        if (!repositoryPath) return;
        await gitDiscardAll(repositoryPath);
      }),
    [repositoryPath, runAction],
  );

  const handleCommit = useCallback(
    (msg: string) =>
      void runAction("commit", async () => {
        if (!repositoryPath) return;
        const trimmed = msg.trim();
        if (!trimmed) return;
        let latest = await gitStatus(repositoryPath);
        if (latest.staged.length === 0 && latest.unstaged.length > 0) {
          await gitStageAll(repositoryPath);
          latest = await gitStatus(repositoryPath);
        }
        if (latest.staged.length === 0) {
          throw new Error("没有可提交的改动");
        }
        await gitCommit(repositoryPath, trimmed);
        void maybeAutoCodeReviewAfterCommit({
          repositoryPath,
          repositoryName: entry.name,
          executionEngine: entry.executionEngine,
        });
      }),
    [entry.executionEngine, entry.name, repositoryPath, runAction],
  );

  const handleCommitAndPush = useCallback(
    (msg: string) =>
      void runAction("commitAndPush", async () => {
        if (!repositoryPath) return;
        const raw = msg.trim();
        const trimmed = raw ? normalizeConventionalCommitMessage(raw) : "";
        const outcome = await commitPullPushRepository(repositoryPath, trimmed);
        if (outcome === "noop") {
          message.info(gitCommitPullPushNoopMessage());
          return;
        }
        refreshGitRepositoryStats(repositoryPath);
        refreshGitRepositoryExplorerStatus(repositoryPath);
        const successMsg = gitCommitPullPushSuccessMessage(outcome);
        if (successMsg) message.success(successMsg);
      }),
    [repositoryPath, runAction],
  );

  const refreshAfterGitSync = useCallback(async () => {
    if (isMultiRepo && !expanded) {
      await loadSummary({ silent: true });
      return;
    }
    await loadStatus({ silent: true });
  }, [expanded, isMultiRepo, loadStatus, loadSummary]);

  const runGitSync = useCallback(
    (kind: GitSyncActionKind, work: () => Promise<void>, onErrorMessage: (msg: string) => void) => {
      void runGitSyncAction({
        kind,
        activeKindRef: gitSyncActiveRef,
        runningActions,
        setLoading,
        beginGitSyncOperation,
        endGitSyncOperation,
        refresh: refreshAfterGitSync,
        work,
        onError: onErrorMessage,
        onSuccess:
          kind === "fetch"
            ? () => {
                setErrors((prev) => {
                  if (!prev.fetch) return prev;
                  const next = { ...prev };
                  delete next.fetch;
                  return next;
                });
              }
            : undefined,
      });
    },
    [beginGitSyncOperation, endGitSyncOperation, refreshAfterGitSync],
  );

  const pushPreparingActivityRef = useRef(false);
  const setPushPreparing = useCallback(
    (preparing: boolean) => {
      if (repositoryPath && preparing !== pushPreparingActivityRef.current) {
        pushPreparingActivityRef.current = preparing;
        if (preparing) beginGitOperationActivity(repositoryPath);
        else endGitOperationActivity(repositoryPath);
      }
      setLoading((prev) => ({ ...prev, push: preparing }));
    },
    [repositoryPath],
  );

  const handlePush = useCallback(() => {
    if (!repositoryPath) return;
    void startGitPanelPush({
      repositoryPath,
      needsCommitMessage: workingTreeNeedsCommitMessage(status, headerSnapshot),
      commitDraft: commitDraftHandleRef.current,
      executionEngine: entry.executionEngine,
      status,
      setPreparing: setPushPreparing,
      runGitSync,
    });
  }, [entry.executionEngine, headerSnapshot, repositoryPath, runGitSync, setPushPreparing, status]);

  const handlePull = useCallback(() => {
    if (!repositoryPath) return;
    runGitSync("pull", () => gitPull(repositoryPath), (msg) => message.error(`拉取失败: ${msg}`));
  }, [repositoryPath, runGitSync]);

  const handleFetch = useCallback(() => {
    if (!repositoryPath) return;
    runGitSync("fetch", () => gitFetch(repositoryPath), (msg) =>
      setErrors((prev) => ({ ...prev, fetch: msg })),
    );
  }, [repositoryPath, runGitSync]);

  const handleInit = useCallback(() => {
    void runAction("init", async () => {
      if (!repositoryPath) return;
      await gitInit(repositoryPath);
    });
  }, [repositoryPath, runAction]);

  const handleOpenRemoteInBrowser = useCallback(() => {
    if (!repositoryPath || openingRemote) return;
    setOpeningRemote(true);
    void openRepositoryRemoteInBrowser(repositoryPath)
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
  }, [openingRemote, repositoryPath]);

  const handleDismissError = useCallback((key: string) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const isMissingRepo = errors.status?.includes("Failed to open git repo");
  const changeCount =
    (status?.staged.length ?? headerSnapshot?.stagedCount ?? 0) +
    (status?.unstaged.length ?? headerSnapshot?.unstagedCount ?? 0);
  const syncStatus: GitStatusResponse | null =
    status ??
    (headerSnapshot
      ? {
          branch: headerSnapshot.branch,
          ahead: headerSnapshot.ahead,
          behind: headerSnapshot.behind,
          additions: 0,
          deletions: 0,
          upstream: headerSnapshot.upstream,
          staged: [],
          unstaged: [],
        }
      : null);

  return (
    <section
      ref={sectionRef}
      className={`git-repo-section${expanded ? " git-repo-section--expanded" : ""}`}
      data-repository-path={repositoryPath}
    >
      <div className="git-repo-section__header">
        <button
          title={`${entry.name} ${formatBranchLabel(status, headerSnapshot)}`}
          type="button"
          className="git-repo-section__toggle"
          aria-expanded={expanded}
          aria-label={`${entry.name} ${formatBranchLabel(status, headerSnapshot)}`}
          onClick={() => {
            const next = !expanded;
            setExpanded(next);
            onExpandedChange?.(repositoryPath, next);
          }}
        >
          <span className="git-repo-section__chevron" aria-hidden>
            {expanded ? <DownOutlined /> : <RightOutlined />}
          </span>
          <span className="git-repo-section__name" title={entry.name}>
            {entry.name}
          </span>
          <span className="git-repo-section__branch">{formatBranchLabel(status, headerSnapshot)}</span>
          {changeCount > 0 ? (
            <span className="git-repo-section__change-count">{changeCount}</span>
          ) : null}
          {status && (status.additions > 0 || status.deletions > 0) ? (
            <span className="git-repo-section__diff-stat" aria-label={`新增 ${status.additions} 行，删除 ${status.deletions} 行`}>
              {status.additions > 0 ? <span className="git-repo-section__diff-add">+{status.additions}</span> : null}
              {status.deletions > 0 ? <span className="git-repo-section__diff-del">-{status.deletions}</span> : null}
            </span>
          ) : null}
        </button>
        <div
          className="git-repo-section__actions"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {(syncStatus || loading.fetch || loading.pull || loading.push) ? (
            <GitSyncActions
              status={syncStatus ?? emptyGitSyncStatus()}
              loading={loading}
              hideStagedCount
              compact
              onFetch={handleFetch}
              onPull={handlePull}
              onPush={handlePush}
            />
          ) : null}
          <GitPanelMoreMenu
            repositoryPath={repositoryPath}
            repositoryName={entry.name}
            executionEngine={entry.executionEngine}
            onOpenHistory={onOpenHistory}
            onOpenBranchCompare={onOpenFile ? () => handleOpenBranchCompare() : undefined}
            onOpenInBrowser={handleOpenRemoteInBrowser}
            openingBrowser={openingRemote}
          />
        </div>
      </div>

      <RepositoryCardActions entry={entry} />
      {expanded ? (
        <div className="git-repo-section__body">
          {loading.status && !status && !isMissingRepo ? (
            <div style={{ padding: 16, textAlign: "center" }}>
              <Spin size="small" description="加载中..." />
            </div>
          ) : isMissingRepo ? (
            <InitMode onInit={handleInit} loading={loading.init} />
          ) : errors.status && !status ? (
            <Empty
              description={`Git 状态加载失败：${errors.status}`}
              style={{ padding: "16px 0" }}
              image={Empty.PRESENTED_IMAGE_SIMPLE}
            />
          ) : (
            status && (
              <DiffMode
                repositoryPath={repositoryPath}
                executionEngine={entry.executionEngine}
                status={status}
                loading={loading}
                errors={errors}
                onStage={handleStage}
                onUnstage={handleUnstage}
                onDiscard={handleDiscard}
                onStageAll={handleStageAll}
                onUnstageAll={handleUnstageAll}
                onDiscardAll={handleDiscardAll}
                onCommit={handleCommit}
                onCommitAndPush={handleCommitAndPush}
                onPull={handlePull}
                commitDraftHandleRef={commitDraftHandleRef}
                onOpenFile={handleOpenRepoFile}
                onBranchChanged={() => void loadStatus({ silent: true })}
                onOpenHistory={onOpenHistory}
                onOpenBranchCompare={onOpenFile ? handleOpenBranchCompare : undefined}
                onDismissError={handleDismissError}
              />
            )
          )}
        </div>
      ) : null}
    </section>
  );
}

export const GitRepoSection = memo(GitRepoSectionInner);
