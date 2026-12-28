import {
  getCurrentMainWorkspaceWindowLabel,
  isMainWorkspaceWindowLabel,
  isPrimaryMainWorkspaceWindowLabel,
} from "../services/mainWindow";

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* ignore restricted storage */
  }
  return null;
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis.sessionStorage !== "undefined" && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    /* ignore restricted storage */
  }
  return null;
}

/** 当前窗口是否为多开辅助主工作区窗口（`main-dock-*`）。非 Tauri / 单测环境返回 false。 */
export function isAuxMainWorkspaceWindow(
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): boolean {
  if (!windowLabel) return false;
  return (
    isMainWorkspaceWindowLabel(windowLabel) &&
    !isPrimaryMainWorkspaceWindowLabel(windowLabel)
  );
}

/**
 * 读取窗口级 UI 偏好：
 * - 主窗（`main`）及非 Tauri 环境直接读写 `localStorage`；
 * - 辅助主窗（`main-dock-*`）优先读本窗 `sessionStorage`，缺失时回落 `localStorage` 作为初始默认值，
 *   写入时只落本窗 `sessionStorage`，避免拖拽侧栏/折叠面板污染主窗或其它窗口的持久化布局。
 */
export function readWindowScopedUiStorage(
  key: string,
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): string | null {
  try {
    if (isAuxMainWorkspaceWindow(windowLabel)) {
      const scoped = getSessionStorage()?.getItem(key);
      if (scoped != null) return scoped;
    }
    return getLocalStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeWindowScopedUiStorage(
  key: string,
  value: string,
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): void {
  try {
    if (isAuxMainWorkspaceWindow(windowLabel)) {
      getSessionStorage()?.setItem(key, value);
      return;
    }
    getLocalStorage()?.setItem(key, value);
  } catch {
    /* ignore quota / private mode */
  }
}
