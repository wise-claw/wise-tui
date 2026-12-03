import type { ExplorerRevealTarget } from "../utils/explorerRevealTarget";

export const WISE_EXPLORER_FOCUS_REQUESTED = "wise:explorer-focus-requested";

export interface ExplorerFocusRequestedDetail {
  target: ExplorerRevealTarget;
}

/** 请求侧栏切换到文件树 Tab 并展开（不打开独立的文件树侧栏）。 */
export function requestExplorerFocus(target: ExplorerRevealTarget): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<ExplorerFocusRequestedDetail>(WISE_EXPLORER_FOCUS_REQUESTED, {
      detail: { target },
    }),
  );
}

export const WISE_EXPLORER_COLLAPSE_TOGGLE_REQUESTED = "wise:explorer-collapse-toggle-requested";

/** 请求收起 / 展开左栏文件树（⌘E / Ctrl+E）；Tab 模式下展开时同时切到「文件」Tab。 */
export function requestExplorerCollapseToggle(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new CustomEvent(WISE_EXPLORER_COLLAPSE_TOGGLE_REQUESTED));
}
