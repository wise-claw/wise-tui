import { useSyncExternalStore } from "react";
import { requestPaneCenterView } from "./paneCenterViewControlStore";
import { WISE_WORKSPACE_TODOS_OPEN } from "../constants/workspaceTodosEvents";

/**
 * 全局待办事项中栏面板开关（独立 CenterView「todos」slot）。
 * 侧栏入口与 layout 通过本 store 解耦；与需求 / 快捷操作 / 文件 / 终端并列，打开时不互斥关闭。
 * 待办为全局作用域，无需工作区/仓库上下文。
 */

let open = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function getWorkspaceTodosPanelOpen(): boolean {
  return open;
}

export function subscribeWorkspaceTodosPanel(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openWorkspaceTodosPanel(): void {
  if (open) {
    requestPaneCenterView(0, "todos");
    return;
  }
  open = true;
  emit();
  requestPaneCenterView(0, "todos");
}

export function closeWorkspaceTodosPanel(): void {
  if (!open) return;
  open = false;
  emit();
}

export function toggleWorkspaceTodosPanel(): void {
  if (open) {
    closeWorkspaceTodosPanel();
    return;
  }
  openWorkspaceTodosPanel();
}

export function useWorkspaceTodosPanelOpen(): boolean {
  return useSyncExternalStore(
    subscribeWorkspaceTodosPanel,
    getWorkspaceTodosPanelOpen,
    () => false,
  );
}

/**
 * 监听侧栏「更多」菜单等派发的 WISE_WORKSPACE_TODOS_OPEN 事件，打开右栏待办面板。
 * 由全局 bootstrap 挂载一次；返回清理函数。
 */
export function attachWorkspaceTodosOpenListener(): () => void {
  if (typeof window === "undefined") return () => {};
  const onOpen = () => openWorkspaceTodosPanel();
  window.addEventListener(WISE_WORKSPACE_TODOS_OPEN, onOpen);
  return () => window.removeEventListener(WISE_WORKSPACE_TODOS_OPEN, onOpen);
}