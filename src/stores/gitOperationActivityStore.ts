/**
 * 按仓库路径记录「正在进行的 Git 操作」（stage/commit/push/pull/checkout 等）。
 *
 * 顶栏 Git 徽标订阅此 store：即使发起操作的 Git 弹层已关闭（组件卸载），
 * 仍在途的 mutation 也会让徽标保持处理态，直到操作真正结束。
 */

import { normalizeRepositoryPathKey } from "../utils/repositoryMainSessionBinding";

type Listener = () => void;

const countsByPath = new Map<string, number>();
const listenersByPath = new Map<string, Set<Listener>>();

function normalizePath(path: string): string {
  return normalizeRepositoryPathKey(path);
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

export function beginGitOperationActivity(path: string): void {
  const pathKey = normalizePath(path);
  if (!pathKey) return;
  countsByPath.set(pathKey, (countsByPath.get(pathKey) ?? 0) + 1);
  publish(pathKey);
}

export function endGitOperationActivity(path: string): void {
  const pathKey = normalizePath(path);
  if (!pathKey) return;
  const next = Math.max(0, (countsByPath.get(pathKey) ?? 0) - 1);
  if (next === 0) {
    countsByPath.delete(pathKey);
  } else {
    countsByPath.set(pathKey, next);
  }
  publish(pathKey);
}

export function subscribeGitOperationActivity(path: string, listener: Listener): () => void {
  const pathKey = normalizePath(path);
  if (!pathKey) return () => {};
  let set = listenersByPath.get(pathKey);
  if (!set) {
    set = new Set();
    listenersByPath.set(pathKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listenersByPath.delete(pathKey);
  };
}

export function getGitOperationActivitySnapshot(path: string): boolean {
  const pathKey = normalizePath(path);
  if (!pathKey) return false;
  return (countsByPath.get(pathKey) ?? 0) > 0;
}

/** @internal test helper */
export function resetGitOperationActivityStoreForTests(): void {
  countsByPath.clear();
  listenersByPath.clear();
}