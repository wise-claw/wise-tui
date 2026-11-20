import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { DomScrollSnapshot } from "../stores/fileEditorViewStateStore";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const ASYNC_RESTORE_SETTLE_MS = 1200;

function hasLiveLayoutOrScroll(el: HTMLElement): boolean {
  return (
    el.clientHeight > 0 ||
    el.scrollHeight > 0 ||
    el.scrollTop > 0 ||
    el.scrollLeft > 0
  );
}

/**
 * 为可滚动 DOM 容器提供跨卸载/重挂的滚动位置持久化与恢复。
 *
 * - 挂载时在 `useLayoutEffect`（首次绘制前）立即恢复 `scrollTop` / `scrollLeft`，避免闪回顶部。
 * - 若文档内含异步加载内容（例如 Markdown 内联图片、图表）导致首帧被浏览器钳制，
 *   则通过 `rAF` + `ResizeObserver` 在短时间窗内补恢复，一旦达到目标或用户开始交互即停止。
 * - 滚动过程中实时写入，并在 `useLayoutEffect` 卸载清理（DOM 脱离前）兜底保存一次。
 */
export function usePersistentDomScroll({
  elementRef,
  enabled,
  read,
  write,
  deps = [],
}: {
  elementRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  read: () => DomScrollSnapshot | undefined;
  write: (snapshot: DomScrollSnapshot) => void;
  deps?: ReadonlyArray<unknown>;
}): void {
  const readRef = useRef(read);
  readRef.current = read;
  const writeRef = useRef(write);
  writeRef.current = write;

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    const el = elementRef.current;
    if (!el || typeof el.addEventListener !== "function") return;

    const saved = readRef.current();
    const targetTop = saved?.scrollTop ?? 0;
    const targetLeft = saved?.scrollLeft ?? 0;
    let pendingRestore = Boolean(saved && (targetTop > 0 || targetLeft > 0));
    let rafId: number | null = null;
    let settleTimer: number | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const isTargetReached = () => {
      const topReached = targetTop <= 0 || Math.abs(el.scrollTop - targetTop) <= 1;
      const leftReached = targetLeft <= 0 || Math.abs(el.scrollLeft - targetLeft) <= 1;
      return topReached && leftReached;
    };

    const applyTarget = () => {
      el.scrollTop = targetTop;
      el.scrollLeft = targetLeft;
      return isTargetReached();
    };

    const stopRestore = () => {
      pendingRestore = false;
      if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
    };

    const onUserInteract = () => {
      if (pendingRestore) {
        stopRestore();
      }
    };

    if (pendingRestore) {
      if (applyTarget()) {
        pendingRestore = false;
      } else {
        if (typeof window.requestAnimationFrame === "function") {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            if (!pendingRestore) return;
            if (applyTarget()) {
              stopRestore();
            }
          });
        }
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => {
            if (!pendingRestore) return;
            if (applyTarget()) {
              stopRestore();
            }
          });
          resizeObserver.observe(el);
          if (el.firstElementChild) {
            resizeObserver.observe(el.firstElementChild);
          }
        }
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          if (!pendingRestore) return;
          applyTarget();
          stopRestore();
        }, ASYNC_RESTORE_SETTLE_MS);
      }
    }

    const onScroll = () => {
      if (pendingRestore) return;
      if (!hasLiveLayoutOrScroll(el)) return;
      writeRef.current({ scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onUserInteract, { passive: true });
    el.addEventListener("pointerdown", onUserInteract, { passive: true });
    el.addEventListener("touchstart", onUserInteract, { passive: true });
    el.addEventListener("keydown", onUserInteract, { passive: true });

    return () => {
      const wasRestoring = pendingRestore;
      stopRestore();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onUserInteract);
      el.removeEventListener("pointerdown", onUserInteract);
      el.removeEventListener("touchstart", onUserInteract);
      el.removeEventListener("keydown", onUserInteract);
      if (!wasRestoring && hasLiveLayoutOrScroll(el)) {
        writeRef.current({ scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, elementRef, ...deps]);
}
