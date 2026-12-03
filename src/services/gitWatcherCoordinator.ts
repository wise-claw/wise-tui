import * as gitService from "./git";

const SYNC_DEBOUNCE_MS = 120;

type WatcherLease = {
  id: number;
  paths: Set<string>;
};

export interface GitWatcherCoordinator {
  acquire(paths: string | readonly string[]): () => void;
  /** @internal test helper */
  flush(): void;
  /** @internal test helper */
  reset(): void;
}

export function createGitWatcherCoordinator(
  startWatcher: (paths: string[]) => Promise<void>,
  stopWatcher: () => Promise<void>,
  debounceMs = SYNC_DEBOUNCE_MS,
): GitWatcherCoordinator {
  let nextLeaseId = 1;
  const leases = new Map<number, WatcherLease>();
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSyncedKey = "";

  const computeMergedPaths = (): string[] => {
    const merged = new Set<string>();
    for (const lease of leases.values()) {
      for (const path of lease.paths) {
        merged.add(path);
      }
    }
    return [...merged].sort();
  };

  const syncWatcherNow = (): void => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    const paths = computeMergedPaths();
    const nextKey = paths.join("\0");
    if (nextKey === lastSyncedKey) return;
    lastSyncedKey = nextKey;
    if (paths.length === 0) {
      void stopWatcher().catch(() => {});
      return;
    }
    void startWatcher(paths).catch(() => {});
  };

  const scheduleSync = (): void => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
    }
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncWatcherNow();
    }, debounceMs);
  };

  return {
    acquire(paths) {
      const normalized = (Array.isArray(paths) ? paths : [paths])
        .map((item) => item.trim())
        .filter(Boolean);
      if (normalized.length === 0) return () => {};
      const id = nextLeaseId++;
      leases.set(id, { id, paths: new Set(normalized) });
      scheduleSync();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (leases.delete(id)) {
          scheduleSync();
        }
      };
    },
    flush() {
      syncWatcherNow();
    },
    reset() {
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      leases.clear();
      lastSyncedKey = "";
    },
  };
}

const defaultCoordinator = createGitWatcherCoordinator(
  async (paths) => {
    if (typeof gitService.startGitWatcher === "function") {
      await gitService.startGitWatcher(paths);
    }
  },
  async () => {
    if (typeof gitService.stopGitWatcher === "function") {
      await gitService.stopGitWatcher();
    }
  },
);

/**
 * 共享 Git 文件监听租约：合并顶栏统计、文件树与 GitPanel 的监听路径，
 * 避免关闭 Git 弹层或切换面板时误杀其他消费者依赖的 `git-changed` 实时推送。
 */
export function acquireGitWatcherPaths(paths: string | readonly string[]): () => void {
  return defaultCoordinator.acquire(paths);
}
