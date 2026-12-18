/**
 * 多窗格安全的 Markdown 文档查找高亮注册表。
 * 基于 CSS Custom Highlight API（`CSS.highlights`），无需改写 React 托管的 DOM 节点即可
 * 在任意跨标签/代码块文本上精确绘制高亮；多 pane 同时打开查找时合并各自 Range 互不覆盖。
 */

export const MARKDOWN_FIND_HIGHLIGHT_NAME = "wise-md-find";
export const MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME = "wise-md-find-active";

interface RegisteredEntry {
  others: Range[];
  active: Range | null;
}

const entries = new Map<string, RegisteredEntry>();

export function isCssCustomHighlightSupported(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    Boolean(CSS.highlights) &&
    typeof Highlight !== "undefined"
  );
}

function syncCssHighlights(): boolean {
  if (!isCssCustomHighlightSupported()) return false;

  const allOthers: Range[] = [];
  const allActive: Range[] = [];

  for (const entry of entries.values()) {
    for (const range of entry.others) {
      if (range.startContainer.isConnected && range.endContainer.isConnected) {
        allOthers.push(range);
      }
    }
    if (
      entry.active &&
      entry.active.startContainer.isConnected &&
      entry.active.endContainer.isConnected
    ) {
      allActive.push(entry.active);
    }
  }

  if (allOthers.length > 0) {
    CSS.highlights.set(MARKDOWN_FIND_HIGHLIGHT_NAME, new Highlight(...allOthers));
  } else {
    CSS.highlights.delete(MARKDOWN_FIND_HIGHLIGHT_NAME);
  }

  if (allActive.length > 0) {
    CSS.highlights.set(MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME, new Highlight(...allActive));
  } else {
    CSS.highlights.delete(MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME);
  }

  return true;
}

/**
 * 注册指定文档实例的匹配 Range 列表与当前激活下标。
 * 返回 `true` 表示已由 CSS Custom Highlight API 接管渲染；返回 `false` 时由调用方降级到覆盖层矩形。
 */
export function setMarkdownFindHighlights(
  instanceId: string,
  ranges: Range[],
  activeIndex: number,
): boolean {
  if (ranges.length === 0) {
    entries.delete(instanceId);
    return syncCssHighlights();
  }
  const active = activeIndex >= 0 && activeIndex < ranges.length ? ranges[activeIndex] : null;
  const others: Range[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    if (i !== activeIndex) {
      others.push(ranges[i]);
    }
  }
  entries.set(instanceId, { others, active });
  return syncCssHighlights();
}

export function clearMarkdownFindHighlights(instanceId: string): void {
  if (!entries.has(instanceId)) return;
  entries.delete(instanceId);
  syncCssHighlights();
}
