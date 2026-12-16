import { prefetchRepositoryExplorer } from "../components/GitPanel/repositoryExplorerEntryCache";
import { scheduleDeferredTask } from "./diskSessionIndexSchedule";
import { prefetchGitStatus } from "./gitStatusWarmCache";
import { neighborRepositoryPaths } from "./neighborRepositoryPaths";
import { prefetchRepositorySession } from "./repositorySessionPrefetch";

/** 切仓首屏结束后再预热两侧邻仓，方便下一次点击直接走缓存。 */
export const NEIGHBOR_WORKSPACE_PREFETCH_DEFER_MS = 2000;

/** 点击时已同步选中并请求目标正文，只需并行预热 Git 和文件树。 */
export function prefetchRepositoryFiles(repositoryPath: string): void {
  const path = repositoryPath.trim();
  if (!path) return;
  prefetchGitStatus(path);
  prefetchRepositoryExplorer(path);
}

export function prefetchRepositoryWorkspace(repositoryPath: string): void {
  prefetchRepositoryFiles(repositoryPath);
  prefetchRepositorySession(repositoryPath);
}

/** 延后预热邻仓；调用方可在切走时取消未触发的预热。 */
export function prefetchNeighborRepositoryWorkspaces(
  repositoryPath: string,
  allPaths: readonly string[],
  delayMs = NEIGHBOR_WORKSPACE_PREFETCH_DEFER_MS,
): () => void {
  const cleanups = neighborRepositoryPaths(repositoryPath, allPaths).map((neighbor) =>
    scheduleDeferredTask(() => prefetchRepositoryWorkspace(neighbor), delayMs),
  );
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
