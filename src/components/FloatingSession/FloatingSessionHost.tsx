import { Suspense, memo } from "react";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { useFloatingSessionOpen } from "../../stores/floatingSessionStore";
import { ErrorBoundary } from "../ErrorBoundary";
import type { FloatingSessionWindowProps } from "./FloatingSessionWindow";

const LazyFloatingSessionWindow = lazyWithRetry(() =>
  import("./FloatingSessionWindow").then((module) => ({
    default: module.FloatingSessionWindow,
  })),
);

/**
 * 浮窗会话懒挂载宿主：未打开时不挂载内部任何重型组件与订阅，零首屏开销；
 * 打开后以独立浮窗悬浮在工作台上方，可自由拖动与缩放。
 */
export const FloatingSessionHost = memo(function FloatingSessionHost(
  props: FloatingSessionWindowProps,
) {
  const open = useFloatingSessionOpen();
  if (!open) return null;
  return (
    <ErrorBoundary type="local" fallbackTitle="浮窗会话出错">
      <Suspense fallback={null}>
        <LazyFloatingSessionWindow {...props} />
      </Suspense>
    </ErrorBoundary>
  );
});
