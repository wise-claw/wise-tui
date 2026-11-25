import { useSyncExternalStore } from "react";

/**
 * 秒级共享心跳：为后台任务耗时、会话计时、起始页时钟等复用单一 1s interval，
 * 避免 N 张卡片/窗格各自挂载独立定时器与 visibilitychange 监听器。
 * 无订阅者或窗口不可见时自动停表，回到前台立即补发一次。
 */
export const SECOND_TICK_INTERVAL_MS = 1_000;

const listeners = new Set<() => void>();
let nowMs = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;

function documentRef(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function isHidden(): boolean {
  const doc = documentRef();
  return doc != null && doc.visibilityState !== "visible";
}

function emit(): void {
  nowMs = Date.now();
  for (const listener of [...listeners]) listener();
}

function startTimer(): void {
  if (timer != null || isHidden()) return;
  nowMs = Date.now();
  timer = setInterval(() => {
    if (!isHidden()) emit();
  }, SECOND_TICK_INTERVAL_MS);
}

function stopTimer(): void {
  if (timer == null) return;
  clearInterval(timer);
  timer = null;
}

function handleVisibilityChange(): void {
  if (isHidden()) {
    stopTimer();
    return;
  }
  emit();
  startTimer();
}

const noopSubscribe = (): (() => void) => () => {};
const getDisabledSnapshot = (): number => 0;

/** 外部订阅契约（React 之外也可直接用）。 */
export function subscribeSecondTick(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    startTimer();
    documentRef()?.addEventListener("visibilitychange", handleVisibilityChange);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTimer();
      documentRef()?.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}

export function getSecondTickNow(): number {
  return nowMs;
}

/**
 * 订阅秒级共享时钟；`enabled` 为 false 时不订阅、不启动定时器。
 * 返回当前毫秒时间戳（`enabled` 为 false 时返回 0）。
 */
export function useSecondTickNow(enabled: boolean = true): number {
  return useSyncExternalStore(
    enabled ? subscribeSecondTick : noopSubscribe,
    enabled ? getSecondTickNow : getDisabledSnapshot,
    enabled ? getSecondTickNow : getDisabledSnapshot,
  );
}

/** 仅测试使用：探测是否仍有活动定时器。 */
export function isSecondTickTimerActiveForTests(): boolean {
  return timer != null;
}

/** 仅测试使用：重置模块级状态。 */
export function resetSecondTickStoreForTests(): void {
  listeners.clear();
  stopTimer();
  nowMs = Date.now();
  documentRef()?.removeEventListener("visibilitychange", handleVisibilityChange);
}
