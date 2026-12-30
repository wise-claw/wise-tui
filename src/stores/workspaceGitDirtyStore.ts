import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import * as gitService from "../services/git";
import type { GitStatusResponse, GitWorkspaceDirtyStatus } from "../types";
import { startAdaptiveInterval } from "../utils/adaptivePoll";
import { safeUnlisten } from "../utils/safeTauriUnlisten";

export interface WorkspaceGitDirtyState {
  changedCount: number;
  stagedCount: number;
  unstagedCount: number;
  isGitRepo: boolean;
}

const EMPTY_DIRTY_STATE: WorkspaceGitDirtyState = Object.freeze({
  changedCount: 0,
  stagedCount: 0,
  unstagedCount: 0,
  isGitRepo: false,
});

const INITIAL_SYNC_DEBOUNCE_MS = 120;
const GIT_CHANGED_DEBOUNCE_MS = 150;
const FOCUS_REFRESH_DEBOUNCE_MS = 200;
const VISIBLE_POLL_INTERVAL_MS = 12_000;
const HIDDEN_POLL_INTERVAL_MS = 60_000;

type PathEntry = {
  state: WorkspaceGitDirtyState;
  seq: number;
};

type Listener = () => void;
type DirtyStatusFetcher = (paths: readonly string[]) => Promise<GitWorkspaceDirtyStatus[]>;

const entriesByPath = new Map<string, PathEntry>();
const listenersByPath = new Map<string, Set<Listener>>();
const leases = new Map<number, Map<string, string>>();
const rawPathByKey = new Map<string, string>();
const trackedKeyRefCounts = new Map<string, number>();

const pendingInitialKeys = new Set<string>();
const pendingGitChangedKeys = new Set<string>();
let pendingGitChangedAll = false;

let nextLeaseId = 1;
let globalSeq = 0;

let initialSyncTimer: ReturnType<typeof setTimeout> | null = null;
let gitChangedTimer: ReturnType<typeof setTimeout> | null = null;
let focusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let disposePoll: (() => void) | null = null;
let windowFocusCleanup: (() => void) | null = null;
let gitChangedUnlisten: (() => void) | null = null;
let gitChangedListenPromise: Promise<void> | null = null;
let customFetcherForTests: DirtyStatusFetcher | null = null;

export function normalizeWorkspaceGitPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || trimmed;
}

function sameDirtyState(a: WorkspaceGitDirtyState, b: WorkspaceGitDirtyState): boolean {
  return (
    a.changedCount === b.changedCount
    && a.stagedCount === b.stagedCount
    && a.unstagedCount === b.unstagedCount
    && a.isGitRepo === b.isGitRepo
  );
}

function notifyPath(pathKey: string): void {
  const listeners = listenersByPath.get(pathKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function writePathState(pathKey: string, next: WorkspaceGitDirtyState, seq: number): void {
  const existing = entriesByPath.get(pathKey);
  if (existing && existing.seq >= seq) {
    return;
  }
  const normalizedNext: WorkspaceGitDirtyState = Object.freeze({
    changedCount: Math.max(0, next.changedCount || 0),
    stagedCount: Math.max(0, next.stagedCount || 0),
    unstagedCount: Math.max(0, next.unstagedCount || 0),
    isGitRepo: Boolean(next.isGitRepo),
  });
  if (existing) {
    existing.seq = seq;
    if (sameDirtyState(existing.state, normalizedNext)) {
      return;
    }
    existing.state = normalizedNext;
  } else {
    entriesByPath.set(pathKey, { state: normalizedNext, seq });
    if (sameDirtyState(EMPTY_DIRTY_STATE, normalizedNext)) {
      return;
    }
  }
  notifyPath(pathKey);
}

function resolveFetcher(): DirtyStatusFetcher | null {
  if (customFetcherForTests) return customFetcherForTests;
  if (typeof gitService.gitWorkspacesDirtyStatus === "function") {
    return gitService.gitWorkspacesDirtyStatus;
  }
  return null;
}

async function fetchBatchForKeys(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const fetcher = resolveFetcher();
  if (!fetcher) return;

  const uniqueKeys: string[] = [];
  const rawPaths: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    const raw = rawPathByKey.get(key) ?? key;
    if (!raw) continue;
    seen.add(key);
    uniqueKeys.push(key);
    rawPaths.push(raw);
  }
  if (rawPaths.length === 0) return;

  const startSeq = ++globalSeq;
  try {
    const results = await fetcher(rawPaths);
    for (const item of results) {
      const key = normalizeWorkspaceGitPath(item.path);
      if (!key) continue;
      // 仅在没有更新的即时状态/后发请求覆盖时才写回，避免慢批量扫描回滚提交后的结果。
      if ((entriesByPath.get(key)?.seq ?? 0) >= startSeq) continue;
      writePathState(
        key,
        {
          changedCount: item.changedCount,
          stagedCount: item.stagedCount,
          unstagedCount: item.unstagedCount,
          isGitRepo: item.isGitRepo,
        },
        startSeq,
      );
    }
  } catch {
    /* 保留已有状态，等待下一次事件/轮询重试 */
  }
}

function refreshTrackedWorkspaceGitDirtyPaths(): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  if (trackedKeyRefCounts.size === 0) return;
  void fetchBatchForKeys([...trackedKeyRefCounts.keys()]);
}

function scheduleInitialSyncForKeys(keys: readonly string[]): void {
  let added = false;
  for (const key of keys) {
    if (!key) continue;
    pendingInitialKeys.add(key);
    added = true;
  }
  if (!added || initialSyncTimer !== null) return;
  initialSyncTimer = setTimeout(() => {
    initialSyncTimer = null;
    const batch = [...pendingInitialKeys];
    pendingInitialKeys.clear();
    void fetchBatchForKeys(batch);
  }, INITIAL_SYNC_DEBOUNCE_MS);
}

function scheduleGitChangedRefresh(changedPath?: string): void {
  const key = changedPath ? normalizeWorkspaceGitPath(changedPath) : "";
  if (key) {
    if (!trackedKeyRefCounts.has(key)) return;
    pendingGitChangedKeys.add(key);
  } else {
    pendingGitChangedAll = true;
  }
  if (gitChangedTimer !== null) {
    clearTimeout(gitChangedTimer);
  }
  gitChangedTimer = setTimeout(() => {
    gitChangedTimer = null;
    const refreshAll = pendingGitChangedAll;
    const keys = [...pendingGitChangedKeys];
    pendingGitChangedAll = false;
    pendingGitChangedKeys.clear();
    if (refreshAll) {
      refreshTrackedWorkspaceGitDirtyPaths();
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const trackedKeys = keys.filter((k) => trackedKeyRefCounts.has(k));
    if (trackedKeys.length > 0) {
      void fetchBatchForKeys(trackedKeys);
    }
  }, GIT_CHANGED_DEBOUNCE_MS);
}

function scheduleFocusRefresh(): void {
  if (focusRefreshTimer !== null) {
    clearTimeout(focusRefreshTimer);
  }
  focusRefreshTimer = setTimeout(() => {
    focusRefreshTimer = null;
    refreshTrackedWorkspaceGitDirtyPaths();
  }, FOCUS_REFRESH_DEBOUNCE_MS);
}

function ensureActiveMonitoring(): void {
  if (trackedKeyRefCounts.size === 0) return;

  if (!disposePoll) {
    disposePoll = startAdaptiveInterval(
      refreshTrackedWorkspaceGitDirtyPaths,
      VISIBLE_POLL_INTERVAL_MS,
      HIDDEN_POLL_INTERVAL_MS,
    );
  }

  if (
    !windowFocusCleanup
    && typeof window !== "undefined"
    && typeof window.addEventListener === "function"
  ) {
    const handleFocus = () => {
      scheduleFocusRefresh();
    };
    window.addEventListener("focus", handleFocus);
    windowFocusCleanup = () => {
      window.removeEventListener("focus", handleFocus);
    };
  }

  if (!gitChangedUnlisten && !gitChangedListenPromise) {
    gitChangedListenPromise = listen<{ path?: string }>("git-changed", (event) => {
      scheduleGitChangedRefresh(event?.payload?.path);
    })
      .then((unlisten) => {
        gitChangedListenPromise = null;
        if (trackedKeyRefCounts.size === 0) {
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
}

function stopMonitoringIfIdle(): void {
  if (trackedKeyRefCounts.size > 0) return;
  if (initialSyncTimer !== null) {
    clearTimeout(initialSyncTimer);
    initialSyncTimer = null;
  }
  pendingInitialKeys.clear();
  if (gitChangedTimer !== null) {
    clearTimeout(gitChangedTimer);
    gitChangedTimer = null;
  }
  pendingGitChangedAll = false;
  pendingGitChangedKeys.clear();
  if (focusRefreshTimer !== null) {
    clearTimeout(focusRefreshTimer);
    focusRefreshTimer = null;
  }
  if (disposePoll) {
    disposePoll();
    disposePoll = null;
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

export function acquireWorkspaceGitDirtyPaths(paths: readonly string[]): () => void {
  const leaseMap = new Map<string, string>();
  for (const path of paths) {
    const trimmed = path.trim();
    const key = normalizeWorkspaceGitPath(trimmed);
    if (!key) continue;
    if (!leaseMap.has(key)) {
      leaseMap.set(key, trimmed);
    }
  }
  if (leaseMap.size === 0) {
    return () => {};
  }

  const leaseId = nextLeaseId++;
  leases.set(leaseId, leaseMap);

  const newlyTrackedKeys: string[] = [];
  for (const [key, raw] of leaseMap) {
    const prevCount = trackedKeyRefCounts.get(key) ?? 0;
    trackedKeyRefCounts.set(key, prevCount + 1);
    rawPathByKey.set(key, raw);
    if (prevCount === 0) {
      newlyTrackedKeys.push(key);
    }
  }

  ensureActiveMonitoring();
  if (newlyTrackedKeys.length > 0) {
    scheduleInitialSyncForKeys(newlyTrackedKeys);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const owned = leases.get(leaseId);
    if (!owned) return;
    leases.delete(leaseId);
    for (const key of owned.keys()) {
      const nextCount = (trackedKeyRefCounts.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        trackedKeyRefCounts.delete(key);
        pendingInitialKeys.delete(key);
        pendingGitChangedKeys.delete(key);
      } else {
        trackedKeyRefCounts.set(key, nextCount);
      }
    }
    stopMonitoringIfIdle();
  };
}

/** 从完整 `git_status` 结果即时同步工作区变更数（共享轮询/面板操作/热缓存写入）。 */
export function applyWorkspaceGitDirtyFromGitStatus(
  path: string,
  status: GitStatusResponse,
): void {
  const key = normalizeWorkspaceGitPath(path);
  if (!key) return;
  const trimmed = path.trim();
  if (trimmed) {
    rawPathByKey.set(key, trimmed);
  }
  const uniquePaths = new Set<string>();
  for (const item of status.staged) {
    if (item.path) uniquePaths.add(item.path);
  }
  for (const item of status.unstaged) {
    if (item.path) uniquePaths.add(item.path);
  }
  writePathState(
    key,
    {
      changedCount: uniquePaths.size,
      stagedCount: status.staged.length,
      unstagedCount: status.unstaged.length,
      isGitRepo: true,
    },
    ++globalSeq,
  );
}

/** 本地文件变更后定向刷新单仓变更角标（仅当该仓已被追踪或缓存）。 */
export function refreshWorkspaceGitDirtyPath(path: string): void {
  const key = normalizeWorkspaceGitPath(path);
  if (!key) return;
  if (!trackedKeyRefCounts.has(key) && !entriesByPath.has(key)) return;
  const trimmed = path.trim();
  if (trimmed && !rawPathByKey.has(key)) {
    rawPathByKey.set(key, trimmed);
  }
  void fetchBatchForKeys([key]);
}

function subscribeWorkspaceGitDirty(pathKey: string, listener: Listener): () => void {
  if (!pathKey) return () => {};
  let set = listenersByPath.get(pathKey);
  if (!set) {
    set = new Set();
    listenersByPath.set(pathKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByPath.delete(pathKey);
    }
  };
}

function getWorkspaceGitDirtySnapshot(pathKey: string): WorkspaceGitDirtyState {
  if (!pathKey) return EMPTY_DIRTY_STATE;
  return entriesByPath.get(pathKey)?.state ?? EMPTY_DIRTY_STATE;
}

export function useSyncWorkspaceGitDirtyPaths(paths: readonly string[]): void {
  const stableKey = useMemo(() => {
    const normalized = new Set<string>();
    for (const path of paths) {
      const key = normalizeWorkspaceGitPath(path);
      if (key) normalized.add(key);
    }
    return [...normalized].sort().join("\n");
  }, [paths]);

  useEffect(() => {
    if (!stableKey) return undefined;
    return acquireWorkspaceGitDirtyPaths(stableKey.split("\n"));
  }, [stableKey]);
}

export function useWorkspaceGitDirty(path: string | null | undefined): WorkspaceGitDirtyState {
  const key = useMemo(() => normalizeWorkspaceGitPath(path ?? ""), [path]);
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeWorkspaceGitDirty(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => getWorkspaceGitDirtySnapshot(key), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useMultiRepoGitDirty(paths: readonly string[]): WorkspaceGitDirtyState {
  const stableKey = useMemo(() => {
    const normalized = new Set<string>();
    for (const path of paths) {
      const key = normalizeWorkspaceGitPath(path);
      if (key) normalized.add(key);
    }
    return [...normalized].sort().join("\n");
  }, [paths]);

  const memberKeys = useMemo(
    () => (stableKey ? stableKey.split("\n") : []),
    [stableKey],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (memberKeys.length === 0) return () => {};
      const unsubs = memberKeys.map((key) => subscribeWorkspaceGitDirty(key, onStoreChange));
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [memberKeys],
  );

  const getSnapshot = useCallback(() => {
    if (memberKeys.length === 0) return "0:0:0:0";
    let changedCount = 0;
    let stagedCount = 0;
    let unstagedCount = 0;
    let isGitRepo = false;
    for (const key of memberKeys) {
      const state = getWorkspaceGitDirtySnapshot(key);
      changedCount += state.changedCount;
      stagedCount += state.stagedCount;
      unstagedCount += state.unstagedCount;
      if (state.isGitRepo) isGitRepo = true;
    }
    return `${changedCount}:${stagedCount}:${unstagedCount}:${isGitRepo ? 1 : 0}`;
  }, [memberKeys]);

  const packed = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return useMemo(() => {
    const [changedRaw, stagedRaw, unstagedRaw, isGitRaw] = packed.split(":");
    const changedCount = Number(changedRaw) || 0;
    const stagedCount = Number(stagedRaw) || 0;
    const unstagedCount = Number(unstagedRaw) || 0;
    const isGitRepo = isGitRaw === "1";
    if (changedCount === 0 && stagedCount === 0 && unstagedCount === 0 && !isGitRepo) {
      return EMPTY_DIRTY_STATE;
    }
    return { changedCount, stagedCount, unstagedCount, isGitRepo };
  }, [packed]);
}

/** 清理不再被追踪且无活跃订阅者的缓存条目，释放后台窗口内存。 */
export function pruneUntrackedWorkspaceGitDirtyEntries(): number {
  let removed = 0;
  for (const key of [...entriesByPath.keys()]) {
    if (trackedKeyRefCounts.has(key)) continue;
    const listeners = listenersByPath.get(key);
    if (listeners && listeners.size > 0) continue;
    entriesByPath.delete(key);
    rawPathByKey.delete(key);
    removed += 1;
  }
  return removed;
}

/** @internal test helper */
export function setWorkspaceGitDirtyFetcherForTests(fetcher: DirtyStatusFetcher | null): void {
  customFetcherForTests = fetcher;
}

/** @internal test helper */
export function resetWorkspaceGitDirtyStoreForTests(): void {
  customFetcherForTests = null;
  leases.clear();
  rawPathByKey.clear();
  trackedKeyRefCounts.clear();
  entriesByPath.clear();
  listenersByPath.clear();
  globalSeq = 0;
  stopMonitoringIfIdle();
  gitChangedListenPromise = null;
}
