export const WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED =
  "wise:workspace-expand-running-repositories-requested";

/** 请求工作区侧栏展开包含正在运行会话的仓库，并收起其他仓库（⌥A / Alt+A）。 */
export function requestWorkspaceExpandRunningRepositories(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new CustomEvent(WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED));
}

/**
 * 匹配 `⌥A` / `Alt+A` 快捷键。
 *
 * macOS 下 `Option+A` 通常产生 `code === "KeyA"` 且 `key === "å"`，因此优先匹配物理键码 `code`。
 * 此处故意不过滤 `event.repeat`，以便全局捕获处理器在长按时也能 `preventDefault()` 阻止输入 `å`，
 * 实际触发动作由调用方通过 `!event.repeat` 控制。
 */
export function matchWorkspaceExpandRunningRepositoriesShortcut(
  event: Pick<
    KeyboardEvent,
    "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "defaultPrevented"
  >,
): boolean {
  if (event.defaultPrevented || event.isComposing || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
    return false;
  }
  return event.code === "KeyA" || event.key === "a" || event.key === "A";
}
