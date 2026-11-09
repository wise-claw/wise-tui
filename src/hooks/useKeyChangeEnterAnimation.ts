import { useLayoutEffect, useRef, type RefObject } from "react";

const ENTER_DURATION_MS = 180;
const ENTER_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";

/**
 * 切换会话 / 仓库时给容器补一段入场动画（淡入 + 轻微上移）。
 * 只做视觉过渡，不 remount 子树，也不改布局与滚动位置。
 */
export function useKeyChangeEnterAnimation(
  ref: RefObject<HTMLElement | null>,
  key: string | number | null | undefined,
  durationMs = ENTER_DURATION_MS,
): void {
  const previousKeyRef = useRef(key);
  useLayoutEffect(() => {
    if (previousKeyRef.current === key) return;
    previousKeyRef.current = key;
    const element = ref.current;
    if (!element || typeof element.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const animation = element.animate(
      [
        { opacity: 0.55, transform: "translateY(6px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration: durationMs, easing: ENTER_EASING },
    );
    return () => animation.cancel();
  }, [ref, key, durationMs]);
}
