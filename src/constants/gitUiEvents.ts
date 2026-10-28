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
