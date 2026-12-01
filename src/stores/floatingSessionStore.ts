import { useSyncExternalStore } from "react";
import {
  FLOATING_SESSION_DEFAULT_HEIGHT,
  FLOATING_SESSION_DEFAULT_WIDTH,
  loadFloatingSessionGeometry,
  saveFloatingSessionGeometry,
  type FloatingSessionPoint,
  type FloatingSessionRect,
  type FloatingSessionSize,
} from "../utils/floatingSessionGeometry";

export interface FloatingSessionState {
  open: boolean;
  minimized: boolean;
  sessionId: string | null;
  repositoryId: number | null;
  position: FloatingSessionPoint | null;
  size: FloatingSessionSize;
  focusRequestNonce: number;
}

function createInitialState(): FloatingSessionState {
  const stored = loadFloatingSessionGeometry();
  return {
    open: false,
    minimized: false,
    sessionId: null,
    repositoryId: null,
    position: stored.position,
    size: stored.size,
    focusRequestNonce: 0,
  };
}

let state: FloatingSessionState = createInitialState();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

function updateState(next: FloatingSessionState): void {
  state = next;
  emit();
}

export function getFloatingSessionState(): FloatingSessionState {
  return state;
}

export function getFloatingSessionOpen(): boolean {
  return state.open;
}

export function getFloatingSessionId(): string | null {
  return state.sessionId;
}

export function subscribeFloatingSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openFloatingSession(options?: {
  sessionId?: string | null;
  repositoryId?: number | null;
}): void {
  const nextSessionId = options && "sessionId" in options
    ? (options.sessionId?.trim() || null)
    : state.sessionId;
  const nextRepositoryId = options && "repositoryId" in options
    ? (options.repositoryId ?? null)
    : state.repositoryId;
  updateState({
    ...state,
    open: true,
    minimized: false,
    sessionId: nextSessionId,
    repositoryId: nextRepositoryId,
    focusRequestNonce: state.focusRequestNonce + 1,
  });
}

export function closeFloatingSession(): void {
  if (!state.open) return;
  updateState({
    ...state,
    open: false,
    minimized: false,
  });
}

export function toggleFloatingSession(): void {
  if (!state.open) {
    openFloatingSession();
    return;
  }
  if (state.minimized) {
    updateState({
      ...state,
      minimized: false,
      focusRequestNonce: state.focusRequestNonce + 1,
    });
    return;
  }
  closeFloatingSession();
}

export function setFloatingSessionMinimized(minimized: boolean): void {
  if (!state.open || state.minimized === minimized) return;
  updateState({
    ...state,
    minimized,
    focusRequestNonce: minimized ? state.focusRequestNonce : state.focusRequestNonce + 1,
  });
}

export function setFloatingSessionBinding(binding: {
  sessionId?: string | null;
  repositoryId?: number | null;
}): void {
  const nextSessionId = "sessionId" in binding ? (binding.sessionId?.trim() || null) : state.sessionId;
  const nextRepositoryId = "repositoryId" in binding ? (binding.repositoryId ?? null) : state.repositoryId;
  if (nextSessionId === state.sessionId && nextRepositoryId === state.repositoryId) return;
  updateState({
    ...state,
    sessionId: nextSessionId,
    repositoryId: nextRepositoryId,
  });
}

export function migrateFloatingSessionId(fromTabId: string, toClaudeSessionId: string): void {
  const from = fromTabId.trim();
  const to = toClaudeSessionId.trim();
  if (!from || !to || from === to) return;
  if (state.sessionId !== from) return;
  updateState({
    ...state,
    sessionId: to,
  });
}

export function setFloatingSessionPosition(
  position: FloatingSessionPoint,
  options?: { persist?: boolean },
): void {
  const nextPos = { x: Math.round(position.x), y: Math.round(position.y) };
  if (state.position && state.position.x === nextPos.x && state.position.y === nextPos.y) {
    if (options?.persist) {
      saveFloatingSessionGeometry({ position: nextPos, size: state.size });
    }
    return;
  }
  const next: FloatingSessionState = {
    ...state,
    position: nextPos,
  };
  updateState(next);
  if (options?.persist) {
    saveFloatingSessionGeometry({ position: nextPos, size: next.size });
  }
}

export function setFloatingSessionRect(
  rect: FloatingSessionRect,
  options?: { persist?: boolean },
): void {
  const nextPos = { x: Math.round(rect.x), y: Math.round(rect.y) };
  const nextSize = { width: Math.round(rect.width), height: Math.round(rect.height) };
  const unchanged =
    state.position?.x === nextPos.x &&
    state.position?.y === nextPos.y &&
    state.size.width === nextSize.width &&
    state.size.height === nextSize.height;
  if (unchanged) {
    if (options?.persist) {
      saveFloatingSessionGeometry({ position: nextPos, size: nextSize });
    }
    return;
  }
  const next: FloatingSessionState = {
    ...state,
    position: nextPos,
    size: nextSize,
  };
  updateState(next);
  if (options?.persist) {
    saveFloatingSessionGeometry({ position: nextPos, size: nextSize });
  }
}

export function resetFloatingSessionGeometry(): void {
  const next: FloatingSessionState = {
    ...state,
    position: null,
    size: {
      width: FLOATING_SESSION_DEFAULT_WIDTH,
      height: FLOATING_SESSION_DEFAULT_HEIGHT,
    },
  };
  updateState(next);
  saveFloatingSessionGeometry({ position: null, size: next.size });
}

export function resetFloatingSessionStoreForTest(): void {
  state = {
    open: false,
    minimized: false,
    sessionId: null,
    repositoryId: null,
    position: null,
    size: {
      width: FLOATING_SESSION_DEFAULT_WIDTH,
      height: FLOATING_SESSION_DEFAULT_HEIGHT,
    },
    focusRequestNonce: 0,
  };
  emit();
}

export function useFloatingSessionState(): FloatingSessionState {
  return useSyncExternalStore(
    subscribeFloatingSession,
    getFloatingSessionState,
    getFloatingSessionState,
  );
}

export function useFloatingSessionOpen(): boolean {
  return useSyncExternalStore(
    subscribeFloatingSession,
    getFloatingSessionOpen,
    getFloatingSessionOpen,
  );
}

export function useFloatingSessionId(): string | null {
  return useSyncExternalStore(
    subscribeFloatingSession,
    getFloatingSessionId,
    getFloatingSessionId,
  );
}
