import { useSyncExternalStore } from "react";
import { requestPaneCenterView } from "./paneCenterViewControlStore";
import { WISE_WORKSPACE_TODOS_OPEN } from "../constants/workspaceTodosEvents";

/**
 * 全局待办事项中栏面板开关（独立 CenterView「todos」slot）。
 * 侧栏入口与 layout 通过本 store 解耦；与需求 / 快捷操作 / 文件 / 终端并列，打开时不互斥关闭。
 * 待办为全局作用域，无需工作区/仓库上下文。
 * 全局快捷键 ⌘⇧T / Ctrl+Shift+T 会打开待办 tab 并请求进入内联「新增待办」。
 */

type TodosPanelState = {
  open: boolean;
  createRequestEpoch: number;
  pendingCreateRequest: boolean;
  listeners: Set<() => void>;
  createRequestListeners: Set<() => void>;
};

const STATE_KEY = "__wise_workspace_todos_panel_state__";

function getState(): TodosPanelState {
  const g = globalThis as typeof globalThis & {
    [STATE_KEY]?: TodosPanelState;
  };
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      open: false,
      createRequestEpoch: 0,
      pendingCreateRequest: false,
      listeners: new Set(),
      createRequestListeners: new Set(),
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

function emitCreateRequest(): void {
  for (const listener of getState().createRequestListeners) {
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

/** 打开待办 tab 并请求进入内联「新增待办」。供全局快捷键 ⌘⇧T / Ctrl+Shift+T 使用。 */
export function requestWorkspaceTodoCreate(): void {
  openWorkspaceTodosPanel();
  const state = getState();
  state.pendingCreateRequest = true;
  state.createRequestEpoch += 1;
  emitCreateRequest();
}

/** 待办面板消费一次待处理的新增请求；返回 true 表示应进入内联新增。 */
export function consumeWorkspaceTodoCreateRequest(): boolean {
  const state = getState();
  if (!state.pendingCreateRequest) return false;
  state.pendingCreateRequest = false;
  return true;
}

export function getWorkspaceTodoCreateRequestEpoch(): number {
  return getState().createRequestEpoch;
}

export function subscribeWorkspaceTodoCreateRequest(listener: () => void): () => void {
  const { createRequestListeners } = getState();
  createRequestListeners.add(listener);
  return () => {
    createRequestListeners.delete(listener);
  };
}

export function useWorkspaceTodoCreateRequestEpoch(): number {
  return useSyncExternalStore(
    subscribeWorkspaceTodoCreateRequest,
    getWorkspaceTodoCreateRequestEpoch,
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
