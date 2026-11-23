import { useSyncExternalStore } from "react";
import { requestPaneCenterView } from "./paneCenterViewControlStore";
import { WISE_WORKSPACE_TODOS_OPEN } from "../constants/workspaceTodosEvents";

/**
 * 全局待办事项中栏面板开关（独立 CenterView「todos」slot）。
 * 侧栏入口与 layout 通过本 store 解耦；与需求 / 快捷操作 / 文件 / 终端并列，打开时不互斥关闭。
 * 待办为全局作用域，无需工作区/仓库上下文。
 * 「新增待办」弹窗可独立于待办 tab 打开（供全局快捷键 ⌘⇧T / Ctrl+Shift+T 使用）。
 */

type TodosPanelState = {
  open: boolean;
  createModalOpen: boolean;
  createModalEpoch: number;
  listeners: Set<() => void>;
  createModalListeners: Set<() => void>;
};

const STATE_KEY = "__wise_workspace_todos_panel_state__";

function getState(): TodosPanelState {
  const g = globalThis as typeof globalThis & {
    [STATE_KEY]?: TodosPanelState;
  };
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      open: false,
      createModalOpen: false,
      createModalEpoch: 0,
      listeners: new Set(),
      createModalListeners: new Set(),
    };
  }
  return g[STATE_KEY]!;
}

function emit(): void {
  for (const listener of getState().listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function emitCreateModal(): void {
  for (const listener of getState().createModalListeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function getWorkspaceTodosPanelOpen(): boolean {
  return getState().open;
}

export function subscribeWorkspaceTodosPanel(listener: () => void): () => void {
  const { listeners } = getState();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openWorkspaceTodosPanel(): void {
  const state = getState();
  if (state.open) {
    requestPaneCenterView(0, "todos");
    return;
  }
  state.open = true;
  emit();
  requestPaneCenterView(0, "todos");
}

export function closeWorkspaceTodosPanel(): void {
  const state = getState();
  if (!state.open) return;
  state.open = false;
  emit();
}

export function toggleWorkspaceTodosPanel(): void {
  if (getState().open) {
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

/** 仅弹出「新增待办」弹窗，不打开 / 不切换待办 tab。供全局快捷键 ⌘⇧T / Ctrl+Shift+T 使用。 */
export function requestWorkspaceTodoCreate(): void {
  const state = getState();
  state.createModalOpen = true;
  state.createModalEpoch += 1;
  emitCreateModal();
}

export function closeWorkspaceTodoCreateModal(): void {
  const state = getState();
  if (!state.createModalOpen) return;
  state.createModalOpen = false;
  emitCreateModal();
}

export function getWorkspaceTodoCreateModalOpen(): boolean {
  return getState().createModalOpen;
}

export function getWorkspaceTodoCreateModalEpoch(): number {
  return getState().createModalEpoch;
}

export function subscribeWorkspaceTodoCreateModal(listener: () => void): () => void {
  const { createModalListeners } = getState();
  createModalListeners.add(listener);
  return () => {
    createModalListeners.delete(listener);
  };
}

export function useWorkspaceTodoCreateModalOpen(): boolean {
  return useSyncExternalStore(
    subscribeWorkspaceTodoCreateModal,
    getWorkspaceTodoCreateModalOpen,
    () => false,
  );
}

export function useWorkspaceTodoCreateModalEpoch(): number {
  return useSyncExternalStore(
    subscribeWorkspaceTodoCreateModal,
    getWorkspaceTodoCreateModalEpoch,
    () => 0,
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
