import { listen } from "@tauri-apps/api/event";
import {
  buildExplorerGitStatusIndex,
  EMPTY_EXPLORER_GIT_STATUS_INDEX,
  explorerGitStatusIndexEqual,
  type ExplorerGitStatusIndex,
} from "../components/GitPanel/repositoryExplorerGitStatus";
import { gitStatus } from "../services/git";
import { acquireGitWatcherPaths } from "../services/gitWatcherCoordinator";
import {
  getResolvedGitStatus,
  peekWarmGitStatus,
  rememberGitStatus,
} from "../services/gitStatusWarmCache";
import type { GitStatusResponse } from "../types";
import { startAdaptiveInterval } from "../utils/adaptivePoll";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import {
  applyGitRepositoryStatsEmpty,
  applyGitRepositoryStatsFromStatus,
  registerGitRepositoryStatsExplorerBridge,
} from "./gitRepositoryStatsStore";
import { applyWorkspaceGitDirtyFromGitStatus } from "./workspaceGitDirtyStore";

const VISIBLE_POLL_INTERVAL_MS = 5000;
const HIDDEN_POLL_INTERVAL_MS = 30000;
/** Rust watcher 已有 250ms 固定窗口防抖，前端只需短防抖合并并发推送。 */
const EXPLORER_GIT_CHANGED_DEBOUNCE_MS = 100;
/** 切仓命中热缓存后尽快在后台补一次最新状态，避免长时间停留旧数字。 */
const WARM_BACKGROUND_REFRESH_MS = 250;

type PathEntry = {
  index: ExplorerGitStatusIndex;
  generation: number;
  /** 每次发起 refresh 递增；await 后仅最新 seq 可写回，防止慢请求覆盖快请求。 */
  refreshSeq: number;
  consumers: number;
  backgroundRefreshTimer: ReturnType<typeof setTimeout> | null;
  releaseWatcher: () => void;
};

type Listener = () => void;

const entriesByPath = new Map<string, PathEntry>();
const listenersByPath = new Map<string, Set<Listener>>();
const pendingGitChangedPaths = new Set<string>();
let pendingGitChangedAll = false;
let disposePoll: (() => void) | null = null;
let pollConsumerPaths = 0;
let gitChangedUnlisten: (() => void) | null = null;
let gitChangedListenPromise: Promise<void> | null = null;
let gitChangedListenerConsumers = 0;
let gitChangedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let windowFocusCleanup: (() => void) | null = null;

function normalizePath(path: string): string {
  return path.trim();
}

function publish(pathKey: string): void {
  const listeners = listenersByPath.get(pathKey);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

async function refreshPath(pathKey: string, force = false): Promise<void> {
  const entry = entriesByPath.get(pathKey);
  if (!entry || entry.consumers <= 0) return;
  const seq = ++entry.refreshSeq;
  try {
    const warm = force ? null : peekWarmGitStatus(pathKey);
    const status = warm ? await warm : await gitStatus(pathKey);
    rememberGitStatus(pathKey, status);
    const current = entriesByPath.get(pathKey);
    // 路径已释放重建、或有更新的 refresh 在途时，丢弃本轮结果。
    if (!current || current !== entry || current.consumers <= 0 || current.refreshSeq !== seq) {
      return;
    }
    if (!applyStatusToEntry(pathKey, current, status)) {
      return;
    }
    publish(pathKey);
  } catch {
    const current = entriesByPath.get(pathKey);
    if (!current || current !== entry || current.consumers <= 0 || current.refreshSeq !== seq) {
      return;
    }
    applyGitRepositoryStatsEmpty(pathKey);
    if (
      current.index.fileStatusByPath.size === 0 &&
      current.index.dirsWithChanges.size === 0
    ) {
      return;
    }
    current.index = EMPTY_EXPLORER_GIT_STATUS_INDEX;
    current.generation += 1;
    publish(pathKey);
  }
}

function refreshAllPaths(): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  for (const pathKey of entriesByPath.keys()) {
    // 轮询 / watcher 刷新必须绕过热缓存，否则外部文件变更可能在 TTL 内不可见。
    void refreshPath(pathKey, true);
  }
}

function scheduleGitChangedRefresh(changedPath?: string): void {
  const normalized = changedPath ? normalizePath(changedPath) : "";
  if (normalized) {
    pendingGitChangedPaths.add(normalized);
  } else {
    pendingGitChangedAll = true;
  }
  if (gitChangedRefreshTimer) {
    clearTimeout(gitChangedRefreshTimer);
  }
  gitChangedRefreshTimer = setTimeout(() => {
    gitChangedRefreshTimer = null;
    const refreshAll = pendingGitChangedAll;
    const paths = [...pendingGitChangedPaths];
    pendingGitChangedAll = false;
    pendingGitChangedPaths.clear();
    if (refreshAll) {
      refreshAllPaths();
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    for (const pathKey of paths) {
      if (entriesByPath.has(pathKey)) {
        void refreshPath(pathKey, true);
      }
    }
  }, EXPLORER_GIT_CHANGED_DEBOUNCE_MS);
}

function ensurePollLoop(): void {
  if (disposePoll || pollConsumerPaths <= 0) return;
  // 首次订阅已由 acquirePath 拉 status；这里不要立刻 refreshAllPaths，否则切仓会双打 git_status。
  disposePoll = startAdaptiveInterval(
    refreshAllPaths,
    VISIBLE_POLL_INTERVAL_MS,
    HIDDEN_POLL_INTERVAL_MS,
  );
}

function stopPollLoopIfIdle(): void {
  if (pollConsumerPaths > 0) return;
  if (disposePoll) {
    disposePoll();
    disposePoll = null;
  }
}

function ensureGitChangedListener(): void {
  if (!windowFocusCleanup && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const handleFocus = () => {
      refreshAllPaths();
    };
    window.addEventListener("focus", handleFocus);
    windowFocusCleanup = () => {
      window.removeEventListener("focus", handleFocus);
    };
  }
  if (gitChangedUnlisten || gitChangedListenPromise) return;
  gitChangedListenPromise = listen<{ path?: string }>("git-changed", (event) => {
    scheduleGitChangedRefresh(event?.payload?.path);
  })
    .then((unlisten) => {
      gitChangedListenPromise = null;
      // await 期间消费者可能已全部释放：勿把孤儿 listener 挂上。
      if (gitChangedListenerConsumers <= 0) {
        safeUnlisten(unlisten);
        return;
      }
      gitChangedUnlisten = () => {
        safeUnlisten(unlisten);
      };
    })
    .catch(() => {
      gitChangedListenPromise = null;
    });
}

function releaseGitChangedListener(): void {
  if (gitChangedListenerConsumers > 0) return;
  pendingGitChangedAll = false;
  pendingGitChangedPaths.clear();
  if (gitChangedRefreshTimer) {
    clearTimeout(gitChangedRefreshTimer);
    gitChangedRefreshTimer = null;
  }
  if (windowFocusCleanup) {
    windowFocusCleanup();
    windowFocusCleanup = null;
  }
  if (gitChangedUnlisten) {
    gitChangedUnlisten();
    gitChangedUnlisten = null;
  }
}

function applyStatusToEntry(pathKey: string, entry: PathEntry, status: GitStatusResponse): boolean {
  applyGitRepositoryStatsFromStatus(pathKey, {
    additions: status.additions,
    deletions: status.deletions,
    ahead: status.ahead,
    behind: status.behind,
    branch: status.branch,
  });
  applyWorkspaceGitDirtyFromGitStatus(pathKey, status);
  const nextIndex = buildExplorerGitStatusIndex(status);
  if (explorerGitStatusIndexEqual(entry.index, nextIndex)) {
    return false;
  }
  entry.index = nextIndex;
  entry.generation += 1;
  return true;
}

function clearBackgroundRefreshTimer(entry: PathEntry): void {
  if (entry.backgroundRefreshTimer == null) return;
  clearTimeout(entry.backgroundRefreshTimer);
  entry.backgroundRefreshTimer = null;
}

function acquirePath(pathKey: string): PathEntry {
  const existing = entriesByPath.get(pathKey);
  if (existing) {
    existing.consumers += 1;
    return existing;
  }
  const created: PathEntry = {
    index: EMPTY_EXPLORER_GIT_STATUS_INDEX,
    generation: 0,
    refreshSeq: 0,
    consumers: 1,
    backgroundRefreshTimer: null,
    releaseWatcher: acquireGitWatcherPaths(pathKey),
  };
  const resolved = getResolvedGitStatus(pathKey);
  if (resolved) {
    applyStatusToEntry(pathKey, created, resolved);
  }
  entriesByPath.set(pathKey, created);
  pollConsumerPaths += 1;
  gitChangedListenerConsumers += 1;
  ensurePollLoop();
  ensureGitChangedListener();
  if (resolved) {
    created.backgroundRefreshTimer = setTimeout(() => {
      created.backgroundRefreshTimer = null;
      void refreshPath(pathKey, true);
    }, WARM_BACKGROUND_REFRESH_MS);
  } else {
    void refreshPath(pathKey);
  }
  return created;
}

function releasePath(pathKey: string): void {
  const entry = entriesByPath.get(pathKey);
  if (!entry) return;
  entry.consumers = Math.max(0, entry.consumers - 1);
  if (entry.consumers > 0) return;
  clearBackgroundRefreshTimer(entry);
  entry.releaseWatcher();
  entriesByPath.delete(pathKey);
  listenersByPath.delete(pathKey);
  pollConsumerPaths = Math.max(0, pollConsumerPaths - 1);
  gitChangedListenerConsumers = Math.max(0, gitChangedListenerConsumers - 1);
  stopPollLoopIfIdle();
  releaseGitChangedListener();
}

export function subscribeGitRepositoryExplorerStatus(path: string, listener: Listener): () => void {
  const pathKey = normalizePath(path);
  if (!pathKey) return () => {};
  acquirePath(pathKey);
  let set = listenersByPath.get(pathKey);
  if (!set) {
    set = new Set();
    listenersByPath.set(pathKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    releasePath(pathKey);
  };
}

export function getGitRepositoryExplorerStatusSnapshot(path: string): ExplorerGitStatusIndex {
  const pathKey = normalizePath(path);
  if (!pathKey) return EMPTY_EXPLORER_GIT_STATUS_INDEX;
  return entriesByPath.get(pathKey)?.index ?? EMPTY_EXPLORER_GIT_STATUS_INDEX;
}

export function getGitRepositoryExplorerStatusGeneration(path: string): number {
  const pathKey = normalizePath(path);
  if (!pathKey) return 0;
  return entriesByPath.get(pathKey)?.generation ?? 0;
}

export function refreshGitRepositoryExplorerStatus(path: string): void {
  const pathKey = normalizePath(path);
  if (!pathKey) return;
  void refreshPath(pathKey, true);
}

registerGitRepositoryStatsExplorerBridge({
  refresh: refreshGitRepositoryExplorerStatus,
  subscribe: subscribeGitRepositoryExplorerStatus,
});

/** @internal test helper */
export function resetGitRepositoryExplorerStatusStoreForTests(): void {
  if (disposePoll) {
    disposePoll();
    disposePoll = null;
  }
  pendingGitChangedAll = false;
  pendingGitChangedPaths.clear();
  if (gitChangedRefreshTimer) {
    clearTimeout(gitChangedRefreshTimer);
    gitChangedRefreshTimer = null;
  }
  if (windowFocusCleanup) {
    windowFocusCleanup();
    windowFocusCleanup = null;
  }
  if (gitChangedUnlisten) {
    gitChangedUnlisten();
    gitChangedUnlisten = null;
  }
  gitChangedListenPromise = null;
  for (const entry of entriesByPath.values()) {
    clearBackgroundRefreshTimer(entry);
    entry.releaseWatcher();
  }
  entriesByPath.clear();
  listenersByPath.clear();
  pollConsumerPaths = 0;
  gitChangedListenerConsumers = 0;
}
