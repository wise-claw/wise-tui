import { useSyncExternalStore } from "react";

let leftSidebarFilesActive = false;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

/** 左栏当前是否展开并停留在「文件」视图（用于顶栏切换会话选择器）。 */
export function setLeftSidebarFilesActive(active: boolean): void {
  if (leftSidebarFilesActive === active) return;
  leftSidebarFilesActive = active;
  notify();
}

export function getLeftSidebarFilesActive(): boolean {
  return leftSidebarFilesActive;
}

export function useLeftSidebarFilesActive(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getLeftSidebarFilesActive,
    () => false,
  );
}
