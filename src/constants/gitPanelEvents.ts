export const WISE_GIT_PANEL_FOCUS_REQUESTED = "wise:git-panel-focus-requested";

export function requestGitPanelFocus(repositoryPath: string): void {
  window.dispatchEvent(new CustomEvent(WISE_GIT_PANEL_FOCUS_REQUESTED, {
    detail: { repositoryPath },
  }));
}
