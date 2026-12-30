import { trimRepositoryExplorerCache } from "../components/GitPanel/repositoryExplorerEntryCache";
import { clearGitShowRevisionCache } from "./git";
import { trimGitStatusWarmCache } from "./gitStatusWarmCache";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "./mainWindow";
import { reclaimMonacoTypeScriptMemory } from "./monacoTypeScriptEnvironment";
import { trimWarmGitRepositoryStats } from "../stores/gitRepositoryStatsStore";
import { pruneUntrackedWorkspaceGitDirtyEntries } from "../stores/workspaceGitDirtyStore";

export type MemoryReclaimLevel = "background" | "hidden";

type MemoryReclaimListener = (level: MemoryReclaimLevel) => void;

const listeners = new Set<MemoryReclaimListener>();

export function subscribeWindowMemoryReclaim(listener: MemoryReclaimListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function runWindowMemoryReclaim(level: MemoryReclaimLevel): void {
  clearGitShowRevisionCache();
  trimGitStatusWarmCache(level === "hidden" ? 0 : 4);
  trimRepositoryExplorerCache(level === "hidden" ? 2 : 4);
  trimWarmGitRepositoryStats(level === "hidden" ? 4 : 8);
  pruneUntrackedWorkspaceGitDirtyEntries();
  reclaimMonacoTypeScriptMemory(level === "hidden");

  for (const listener of listeners) {
    try {
      listener(level);
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export interface WindowMemoryReclaimerOptions {
  hiddenDelayMs?: number;
  blurDelayMs?: number;
}

/**
 * 监听窗口隐藏与失焦（含多窗口切换），按级联策略回收可再生的缓存与非活跃正文。
 */
export function startWindowMemoryReclaimer(
  options: WindowMemoryReclaimerOptions = {},
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const hiddenDelayMs = options.hiddenDelayMs ?? 3_000;
  const blurDelayMs =
    options.blurDelayMs ?? (isCurrentPrimaryMainWorkspaceWindowSync() ? 60_000 : 25_000);

  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHiddenTimer = () => {
    if (hiddenTimer !== null) {
      clearTimeout(hiddenTimer);
      hiddenTimer = null;
    }
  };
  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      clearBlurTimer();
      clearHiddenTimer();
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null;
        if (document.hidden) {
          runWindowMemoryReclaim("hidden");
        }
      }, hiddenDelayMs);
    } else {
      clearHiddenTimer();
      clearBlurTimer();
    }
  };

  const onBlur = () => {
    if (document.hidden) return;
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (!document.hidden) {
        runWindowMemoryReclaim("background");
      }
    }, blurDelayMs);
  };

  const onFocus = () => {
    clearBlurTimer();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);

  return () => {
    clearHiddenTimer();
    clearBlurTimer();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
  };
}
