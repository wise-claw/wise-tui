import { useCallback, useEffect, useRef, type PointerEvent } from "react";

export function useWorkspaceHoverPrefetch(prefetch: () => void, key: string) {
  const timer = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  useEffect(() => cancel, [cancel, key]);
  return {
    onPointerEnter(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      cancel();
      // 快速扫过列表时不为每个仓库启动 Git、文件树和历史记录读取。
      timer.current = window.setTimeout(prefetch, 80);
    },
    onPointerLeave: cancel,
    onPointerDownCapture: cancel,
  };
}
