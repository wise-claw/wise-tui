const COMPACT_SINGLE_ROW_TIERS = ["left", "engine", "all"] as const;

export type ComposerFooterCompactTier = (typeof COMPACT_SINGLE_ROW_TIERS)[number] | "wrap";

function measureFooterAvailableWidth(footer: HTMLElement): number {
  const view = footer.ownerDocument.defaultView;
  const style = view ? view.getComputedStyle(footer) : null;
  return (
    footer.clientWidth -
    parseFloat(style?.paddingLeft || "0") -
    parseFloat(style?.paddingRight || "0") -
    (parseFloat(style?.columnGap || "0") || 0)
  );
}

export function updateComposerFooterLayout(root: HTMLElement): void {
  const footer = root.querySelector<HTMLElement>(".semi-aiChatInput-footer");
  const left = root.querySelector<HTMLElement>(".app-claude-semi-footer-toolbar-left");
  const right = root.querySelector<HTMLElement>(".app-claude-semi-footer-toolbar-right");
  if (!footer || !left || !right || footer.clientWidth <= 0) return;

  // 同步按最宽松到最紧凑逐档测量，在浏览器绘制前落定能完整容纳的档位。
  root.removeAttribute("data-footer-labels-compact");
  root.setAttribute("data-footer-labels-measuring", "");
  try {
    const fitsCurrentState = (): boolean => {
      const requiredWidth =
        left.getBoundingClientRect().width + right.getBoundingClientRect().width;
      return requiredWidth <= measureFooterAvailableWidth(footer);
    };

    if (fitsCurrentState()) {
      return;
    }

    for (const tier of COMPACT_SINGLE_ROW_TIERS) {
      root.setAttribute("data-footer-labels-compact", tier);
      if (fitsCurrentState()) {
        return;
      }
    }

    root.setAttribute("data-footer-labels-compact", "wrap");
  } finally {
    root.removeAttribute("data-footer-labels-measuring");
  }
}
