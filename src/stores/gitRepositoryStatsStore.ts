import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";

const EMPTY_STATS = { additions: 0, deletions: 0, ahead: 0, behind: 0 } as const;

export type GitRepositoryStats = {
  additions: number;
  deletions: number;
  ahead: number;
  behind: number;
  /** 当前分支名；未知/detached 时缺省。 */
  branch?: string | null;
};

type PathEntry = {
  stats: GitRepositoryStats;
  generation: number;
  consumers: number;
};

type Listener = () => void;

type ExplorerBridge = {
  refresh: (path: string) => void;
  subscribe: (path: string, listener: Listener) => () => void;
};

const entriesByPath = new Map<string, PathEntry>();
const listenersByPath = new Map<string, Set<Listener>>();
let explorerBridge: ExplorerBridge | null = null;
const maxWarmPaths = () => (isCurrentPrimaryMainWorkspaceWindowSync() ? 16 : 8);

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

function acquirePath(pathKey: string): PathEntry {
  const existing = entriesByPath.get(pathKey);
  if (existing) {
    existing.consumers += 1;
    return existing;
  }
  const created: PathEntry = {
    stats: { ...EMPTY_STATS },
    generation: 0,
    consumers: 1,
  };
  entriesByPath.set(pathKey, created);
  return created;
}

function releasePath(pathKey: string): void {
  const entry = entriesByPath.get(pathKey);
  if (!entry) return;
  entry.consumers = Math.max(0, entry.consumers - 1);
  if (entry.consumers > 0) return;
  listenersByPath.delete(pathKey);
  // 保留零消费者条目作为 LRU 热缓存，切回仓库时首帧立即可见上次统计值而不闪 +0/-0。
  entriesByPath.delete(pathKey);
  entriesByPath.set(pathKey, entry);
  trimWarmPaths();
}

function trimWarmPaths(limitOverride?: number): number {
  const limit =
    limitOverride !== undefined ? Math.max(0, Math.floor(limitOverride)) : maxWarmPaths();
  let warmCount = 0;
  for (const entry of entriesByPath.values()) {
    if (entry.consumers === 0) warmCount += 1;
  }
  if (warmCount <= limit) return 0;
  let removed = 0;
  for (const [pathKey, entry] of entriesByPath) {
    if (entry.consumers > 0) continue;
    entriesByPath.delete(pathKey);
    listenersByPath.delete(pathKey);
    warmCount -= 1;
    removed += 1;
    if (warmCount <= limit) break;
  }
  return removed;
}

export function trimWarmGitRepositoryStats(maxWarm: number): number {
  return trimWarmPaths(maxWarm);
}

/** Wired by gitRepositoryExplorerStatusStore to share one git_status poll. */
export function registerGitRepositoryStatsExplorerBridge(bridge: ExplorerBridge): void {
  explorerBridge = bridge;
}

/** Apply stats derived from a full `git_status` payload (shared poll path). */
export function applyGitRepositoryStatsFromStatus(
  path: string,
  next: GitRepositoryStats,
): void {
  const pathKey = normalizePath(path);
  if (!pathKey) return;
  let entry = entriesByPath.get(pathKey);
  if (!entry) {
    // Keep derived values even when only explorer consumers are active, so a later
    // stats subscriber sees a warm snapshot without an extra IPC.
    entry = {
      stats: { ...EMPTY_STATS },
      generation: 0,
      consumers: 0,
    };
    entriesByPath.set(pathKey, entry);
    trimWarmPaths();
  } else if (entry.consumers === 0) {
    // 零消费者条目是供稍后订阅复用的 LRU 热缓存，更新时刷新热度。
    entriesByPath.delete(pathKey);
    entriesByPath.set(pathKey, entry);
  }
  const nextBranch = next.branch?.trim() || null;
  if (
    entry.stats.additions === next.additions
    && entry.stats.deletions === next.deletions
    && entry.stats.ahead === next.ahead
    && entry.stats.behind === next.behind
    && (entry.stats.branch ?? null) === nextBranch
  ) {
    return;
  }
  entry.stats = {
    additions: Math.max(0, next.additions || 0),
    deletions: Math.max(0, next.deletions || 0),
    ahead: Math.max(0, next.ahead || 0),
    behind: Math.max(0, next.behind || 0),
    ...(nextBranch ? { branch: nextBranch } : {}),
  };
  entry.generation += 1;
  publish(pathKey);
}

export function applyGitRepositoryStatsEmpty(path: string): void {
  applyGitRepositoryStatsFromStatus(path, { ...EMPTY_STATS });
}

export function subscribeGitRepositoryStats(path: string, listener: Listener): () => void {
  const pathKey = normalizePath(path);
  if (!pathKey) return () => {};
  acquirePath(pathKey);
  let set = listenersByPath.get(pathKey);
  if (!set) {
    set = new Set();
    listenersByPath.set(pathKey, set);
  }
  set.add(listener);
  // Keep the shared explorer git_status poll alive for this path.
  const unsubExplorer = explorerBridge?.subscribe(pathKey, () => {}) ?? (() => {});
  return () => {
    set?.delete(listener);
    unsubExplorer();
    releasePath(pathKey);
  };
}

export function getGitRepositoryStatsSnapshot(path: string): GitRepositoryStats {
  const pathKey = normalizePath(path);
  if (!pathKey) return { ...EMPTY_STATS };
  return entriesByPath.get(pathKey)?.stats ?? { ...EMPTY_STATS };
}

export function refreshGitRepositoryStats(path: string): void {
  const pathKey = normalizePath(path);
  if (!pathKey) return;
  explorerBridge?.refresh(pathKey);
}

export function getGitRepositoryStatsGeneration(path: string): number {
  const pathKey = normalizePath(path);
  if (!pathKey) return 0;
  return entriesByPath.get(pathKey)?.generation ?? 0;
}

/** @internal test helper */
export function resetGitRepositoryStatsStoreForTests(): void {
  entriesByPath.clear();
  listenersByPath.clear();
}
