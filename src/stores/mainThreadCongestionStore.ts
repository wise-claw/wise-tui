import { congestionCheckRef } from "../utils/adaptivePoll";

/** 主线程拥塞探测：优先使用零空转的 PerformanceObserver(longtask)，不支持时退回按可见性启停的 rAF 探测。 */
let congested = false;
let congestedUntilMs = 0;
let lastFrameAt = 0;
let probeRaf = 0;
let clearCongestionTimer: ReturnType<typeof setTimeout> | null = null;
let visibilityCleanup: (() => void) | null = null;
let probeStarted = false;
let longTaskObserver: PerformanceObserver | null = null;
const listeners = new Set<() => void>();

/** 单帧耗时超过此值视为卡顿（约 20fps）。 */
const SLOW_FRAME_MS = 48;
/** Long Task 超过此值也视为卡顿。 */
const LONG_TASK_MS = 50;
/** 最后一帧慢速后保持拥塞标记的时长。 */
const CONGESTION_HOLD_MS = 650;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setCongested(next: boolean): void {
  if (congested === next) return;
  congested = next;
  notify();
}

function scheduleClearCongested(): void {
  if (clearCongestionTimer !== null) {
    clearTimeout(clearCongestionTimer);
  }
  clearCongestionTimer = setTimeout(() => {
    clearCongestionTimer = null;
    if (performance.now() >= congestedUntilMs) {
      setCongested(false);
    } else {
      scheduleClearCongested();
    }
  }, CONGESTION_HOLD_MS);
}

function markCongested(now = performance.now()): void {
  congestedUntilMs = now + CONGESTION_HOLD_MS;
  setCongested(true);
  // 若未运行 rAF 探测（例如由 longtask observer 驱动），用一次性 timeout 负责回落，避免常驻 60/120Hz rAF 耗电。
  if (!probeRaf) {
    scheduleClearCongested();
  }
}

function stopRafProbe(): void {
  if (probeRaf) {
    cancelAnimationFrame(probeRaf);
    probeRaf = 0;
  }
  lastFrameAt = 0;
}

function probeFrame(now: number): void {
  probeRaf = 0;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    lastFrameAt = 0;
    return;
  }
  if (lastFrameAt > 0) {
    const delta = now - lastFrameAt;
    if (delta > SLOW_FRAME_MS) {
      markCongested(now);
    } else if (congested && now >= congestedUntilMs) {
      setCongested(false);
    }
  }
  lastFrameAt = now;
  probeRaf = requestAnimationFrame(probeFrame);
}

function startRafProbeIfVisible(): void {
  if (probeRaf) return;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  lastFrameAt = 0;
  probeRaf = requestAnimationFrame(probeFrame);
}

function ensureLongTaskObserver(): boolean {
  if (longTaskObserver) return true;
  if (typeof PerformanceObserver === "undefined") return false;
  try {
    const supported = PerformanceObserver.supportedEntryTypes;
    if (Array.isArray(supported) && !supported.includes("longtask")) {
      return false;
    }
    longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= LONG_TASK_MS) {
          markCongested(performance.now());
          break;
        }
      }
    });
    longTaskObserver.observe({ type: "longtask", buffered: true });
    return true;
  } catch {
    longTaskObserver = null;
    return false;
  }
}

congestionCheckRef.current = isMainThreadCongested;

/** 启动全局帧探测（幂等，首屏后调用一次即可）。 */
export function ensureMainThreadCongestionProbe(): void {
  if (probeStarted || typeof window === "undefined") return;
  probeStarted = true;
  if (ensureLongTaskObserver()) {
    return;
  }
  // 仅在 WebView 不支持 PerformanceObserver("longtask") 时启用 rAF 兜底，并在窗口隐藏时停转。
  startRafProbeIfVisible();
  if (typeof document !== "undefined" && !visibilityCleanup) {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        startRafProbeIfVisible();
      } else {
        stopRafProbe();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    visibilityCleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      visibilityCleanup = null;
    };
  }
}

export function isMainThreadCongested(): boolean {
  return congested;
}

export function subscribeMainThreadCongestion(onStoreChange: () => void): () => void {
  ensureMainThreadCongestionProbe();
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

/** 测试专用：重置探测状态。 */
export function resetMainThreadCongestionStoreForTests(): void {
  congested = false;
  congestedUntilMs = 0;
  stopRafProbe();
  if (clearCongestionTimer !== null) {
    clearTimeout(clearCongestionTimer);
    clearCongestionTimer = null;
  }
  if (visibilityCleanup) {
    visibilityCleanup();
  }
  if (longTaskObserver) {
    longTaskObserver.disconnect();
    longTaskObserver = null;
  }
  probeStarted = false;
  listeners.clear();
}
