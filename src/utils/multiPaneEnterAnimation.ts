const ENTER_DURATION_MS = 260;
const ENTER_STAGGER_MS = 55;
const ENTER_STAGGER_MAX_MS = 330;
const ENTER_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";

/**
 * 打开多屏 / 改变屏数时网格会瞬间重排：让直接子窗格级联淡入，把硬切掩盖成一次有序落位。
 * 用 WAAPI 而非 CSS 类，屏数连续变化时动画可立即重放；懒占位格后续 swap 不触发。
 * 返回清理函数取消未完成动画；环境不支持动画或用户要求减弱动效时返回 undefined。
 */
export function animatePaneGridEntrance(container: HTMLElement): (() => void) | undefined {
  if (typeof container.animate !== "function") return undefined;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined;
  const panes = container.querySelectorAll<HTMLElement>(":scope > .app-claude-sessions__pane");
  const animations = Array.from(panes, (pane, index) =>
    pane.animate(
      [
        { opacity: 0, transform: "translateY(10px) scale(0.985)" },
        { opacity: 1, transform: "translateY(0) scale(1)" },
      ],
      {
        duration: ENTER_DURATION_MS,
        delay: Math.min(index * ENTER_STAGGER_MS, ENTER_STAGGER_MAX_MS),
        easing: ENTER_EASING,
        fill: "backwards",
      },
    ),
  );
  return () => animations.forEach((animation) => animation.cancel());
}