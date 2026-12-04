/** 请求 Git 面板（DiffMode 变更列表）刷新指定仓库的 status。 */
export const WISE_GIT_REPOSITORY_STATUS_REFRESH = "wise:git-repository-status-refresh";

export interface GitRepositoryStatusRefreshDetail {
  path: string;
}

export type GitShortcutAction = "commit" | "push" | "pull" | "review";
export const WISE_GIT_SHORTCUT_ACTION = "wise:git-shortcut-action";
export const GIT_COMMIT_SHORTCUT_LABEL = "⌘⇧C · Ctrl+Shift+C";
export const GIT_PUSH_SHORTCUT_LABEL = "⌘⇧P · Ctrl+Shift+P";
export const GIT_PULL_SHORTCUT_LABEL = "⌘⇧U · Ctrl+Shift+U";
export const GIT_REVIEW_SHORTCUT_LABEL = "⌘⇧R · Ctrl+Shift+R";
export interface GitShortcutActionDetail { path: string; action: GitShortcutAction }

/** 面板可以消费请求来复用草稿、loading 和审查流程；未挂载时由应用执行。 */
export function requestGitShortcutAction(detail: GitShortcutActionDetail): boolean {
  return !window.dispatchEvent(new CustomEvent(WISE_GIT_SHORTCUT_ACTION, { detail, cancelable: true }));
}

/** ⌘G / Ctrl+G：打开 / 收起顶栏 Git 弹窗，detail 指定目标 pane（多屏下仅活动 pane 响应）。 */
export const WISE_TOPBAR_GIT_POPOVER_TOGGLE = "wise:topbar-git-popover-toggle";
export interface TopbarGitPopoverToggleDetail { paneIndex: number }

export function requestTopbarGitPopoverToggle(paneIndex: number): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<TopbarGitPopoverToggleDetail>(WISE_TOPBAR_GIT_POPOVER_TOGGLE, {
      detail: { paneIndex },
    }),
  );
}

/** 与 AppImpl 捕获阶段 keydown 保持一致；排除 ⇧⌘G（HUD 吸附）等组合键。 */
export function matchGitPopoverToggleShortcut(
  event: Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "repeat">,
): boolean {
  if (event.isComposing || event.repeat || event.altKey || event.shiftKey) return false;
  if (event.metaKey === event.ctrlKey) return false;
  return event.code === "KeyG" || event.key === "g" || event.key === "G";
}
