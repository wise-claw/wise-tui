import {
  createElement,
  forwardRef,
  type ComponentType,
  type LazyExoticComponent,
} from "react";

/** 模块拉取失败的退避重试间隔：覆盖 dev server 重启 / 依赖重优化的短暂窗口。 */
const MODULE_RETRY_DELAYS_MS = [300, 900, 2000];

/** 各引擎动态 import 网络层失败的文案（WKWebView / Chromium / Firefox）。 */
const MODULE_FETCH_ERROR_RE =
  /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS|Load failed|NetworkError|network error/i;

export function isModuleFetchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return MODULE_FETCH_ERROR_RE.test(message);
}

/** 仅对网络层拉取失败重试；模块求值错误（语法/运行时）立即抛出，不做无谓等待。 */
export async function loadModuleWithRetry<T>(
  factory: () => Promise<T>,
  delaysMs: readonly number[] = MODULE_RETRY_DELAYS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await factory();
    } catch (error) {
      if (!isModuleFetchError(error) || attempt >= delaysMs.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
  }
}

interface LazyAttempt<T> {
  status: "pending" | "resolved" | "rejected";
  promise: Promise<void>;
  component?: T;
  error?: unknown;
}

/**
 * React.lazy 的替换件，修复两类故障：
 * - 拉取失败按退避重试，dev server 短暂重启期间停留在 Suspense fallback 而非错误卡片；
 * - 终态失败不缓存：ErrorBoundary「重试板块」重置后重新挂载即发起全新尝试。
 *   （React.lazy 永久缓存拒绝态，重试按钮对其无效。）
 *
 *  attempt 必须挂在闭包而非 hook 上：React 19 对首次挂载即悬浮的组件会在重试时重新挂载、
 *  丢弃 hook 状态；若每次渲染新建 attempt 会形成「抛 promise → 解析 → 重挂载」无限循环。
 *  成功态永久缓存（与 React.lazy 一致）；进行中共享给并发挂载；拒绝态在抛出时清空。
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  let resolved: LazyAttempt<T> | null = null;
  let inflight: LazyAttempt<T> | null = null;

  const LazyWithRetry = forwardRef<any, any>((props, ref) => {
    if (resolved) {
      return createElement(resolved.component as ComponentType<any>, { ...props, ref });
    }
    if (!inflight) {
      const attempt: LazyAttempt<T> = { status: "pending", promise: Promise.resolve() };
      attempt.promise = loadModuleWithRetry(factory).then(
        (module) => {
          attempt.component = module.default;
          attempt.status = "resolved";
          resolved = attempt;
        },
        (error) => {
          attempt.error = error;
          attempt.status = "rejected";
        },
      );
      inflight = attempt;
    }
    const attempt = inflight;
    if (attempt.status === "pending") throw attempt.promise;
    if (attempt.status === "rejected") {
      // 清空后抛出：边界重置重挂载时发起全新尝试，而不是复演缓存的拒绝。
      inflight = null;
      throw attempt.error;
    }
    return createElement(attempt.component as ComponentType<any>, { ...props, ref });
  });
  LazyWithRetry.displayName = "LazyWithRetry";
  return LazyWithRetry as unknown as LazyExoticComponent<T>;
}