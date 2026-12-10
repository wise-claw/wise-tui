import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import {
  endOverlayWindowDrag,
  setOverlayDragCursor,
  startOverlayWindowDrag,
  toggleOverlayWindowMaximize,
} from "../../services/windowChromeDrag";
import { suppressTextSelectionUntilMouseUp } from "../../utils/suppressTextSelectionUntilMouseUp";

/**
 * Overlay 顶栏拖区。
 * 在 `mousedown`（不要用 pointermove）里 startDragging，抓取点由后端按当前光标窗口坐标校正。
 * 按下时暂时禁止划选；不要 preventDefault，以免 macOS Overlay 拖窗口抓取点错位。
 */
export function WindowChromeDragUnderlay({ className }: { className: string }) {
  const stopSelectionRef = useRef<(() => void) | null>(null);
  const stopDragWatchRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      stopSelectionRef.current?.();
      stopSelectionRef.current = null;
      stopDragWatchRef.current?.();
      stopDragWatchRef.current = null;
    },
    [],
  );

  const onPointerEnter = useCallback(() => {
    void setOverlayDragCursor("grab");
  }, []);

  const onPointerLeave = useCallback(() => {
    void setOverlayDragCursor("reset");
  }, []);

  const onMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // 不要 preventDefault：会改掉 NSApp currentEvent，startDragging 抓取点错位导致窗口漂移。
    const isRapidSecondPress = event.detail >= 2;
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const startWinX = window.screenX;
    const startWinY = window.screenY;
    let dragRequested = !isRapidSecondPress;
    let retriedOnMove = false;

    const beginDrag = () => {
      stopSelectionRef.current?.();
      stopSelectionRef.current = suppressTextSelectionUntilMouseUp();
      // 先发 start_overlay_window_drag，确保在 LeftMouseDown / LeftMouseDragged 期间第一时间到达主线程。
      void startOverlayWindowDrag();
      void setOverlayDragCursor("grabbing");
    };

    stopDragWatchRef.current?.();
    const finishDrag = () => {
      stopDragWatchRef.current?.();
      stopDragWatchRef.current = null;
      if (dragRequested) {
        void endOverlayWindowDrag();
      }
    };
    const onWindowMouseMove = (moveEvent: MouseEvent) => {
      if ((moveEvent.buttons & 1) === 0) {
        finishDrag();
        return;
      }
      const movedPx = Math.hypot(
        moveEvent.clientX - startClientX,
        moveEvent.clientY - startClientY,
      );
      if (!dragRequested) {
        // 连续第二次点击（如刚点完聚焦又立刻拖）：未移动时保留双击最大化，移动 >= 4px 立即转为拖动。
        if (movedPx >= 4) {
          dragRequested = true;
          beginDrag();
        }
        return;
      }
      // 首次 mousedown IPC 若与窗口激活竞态导致未接管，移动 >= 6px 且窗口未动时补发一次接管。
      if (
        !retriedOnMove &&
        movedPx >= 6 &&
        window.screenX === startWinX &&
        window.screenY === startWinY
      ) {
        retriedOnMove = true;
        void startOverlayWindowDrag();
      }
    };
    window.addEventListener("mousemove", onWindowMouseMove, true);
    window.addEventListener("mouseup", finishDrag, true);
    window.addEventListener("blur", finishDrag);
    stopDragWatchRef.current = () => {
      window.removeEventListener("mousemove", onWindowMouseMove, true);
      window.removeEventListener("mouseup", finishDrag, true);
      window.removeEventListener("blur", finishDrag);
    };

    if (!isRapidSecondPress) {
      beginDrag();
    }
  }, []);

  const onMouseUp = useCallback(() => {
    stopSelectionRef.current?.();
    stopSelectionRef.current = null;
    stopDragWatchRef.current?.();
    stopDragWatchRef.current = null;
    void endOverlayWindowDrag();
    void setOverlayDragCursor("grab");
  }, []);

  const onDoubleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    void toggleOverlayWindowMaximize();
  }, []);

  return (
    <div
      className={className}
      aria-hidden
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
      onDoubleClick={onDoubleClick}
    />
  );
}
