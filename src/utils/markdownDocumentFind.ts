export interface MarkdownFindSegment {
  node: Text;
  start: number;
  end: number;
}

export interface MarkdownFindIndex {
  text: string;
  segments: MarkdownFindSegment[];
}

export interface MarkdownFindMatch {
  start: number;
  end: number;
  startNode: Text;
  startOffset: number;
  endNode: Text;
  endOffset: number;
}

export interface MarkdownFindOptions {
  caseSensitive?: boolean;
  maxMatches?: number;
}

export interface MarkdownFindResult {
  matches: MarkdownFindMatch[];
  truncated: boolean;
}

export const DEFAULT_MARKDOWN_FIND_MAX_MATCHES = 2000;
const MAX_SELECTION_PREFILL_CHARS = 120;

const SKIPPED_TAG_NAMES = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "BUTTON",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "TEMPLATE",
  "SVG",
]);

const SKIPPED_CLASS_NAMES = [
  "app-markdown-code__head",
  "app-markdown-copy-btn",
  "app-markdown-mermaid__toolbar",
  "app-markdown-mermaid__hint",
  "app-md-selection-toolbar",
  "app-md-find-bar",
  "app-md-find-overlay",
];

const BLOCK_BOUNDARY_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DETAILS",
  "DIALOG",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

export function isSkippedFindElement(element: Element): boolean {
  if (SKIPPED_TAG_NAMES.has(element.tagName.toUpperCase())) return true;
  if (element.hasAttribute("hidden")) return true;
  if (element.getAttribute("aria-hidden") === "true") return true;
  if (element instanceof HTMLElement && element.style.display === "none") return true;
  for (const cls of SKIPPED_CLASS_NAMES) {
    if (element.classList.contains(cls)) return true;
  }
  return false;
}

export function isBlockBoundaryElement(element: Element): boolean {
  return BLOCK_BOUNDARY_TAGS.has(element.tagName.toUpperCase());
}

/**
 * 扫描已渲染的 Markdown DOM，建立逻辑文本与各 Text 节点的偏移映射。
 * 跨行内标签（如 strong/code/hljs span）保持连续以便跨节点命中；
 * 跨块级元素（标题/段落/列表项/单元格）插入换行分隔，避免误拼跨块词。
 */
export function buildMarkdownFindIndex(root: HTMLElement): MarkdownFindIndex {
  const parts: string[] = [];
  const segments: MarkdownFindSegment[] = [];
  let cursor = 0;
  let needsBlockSeparator = false;

  const appendSeparator = () => {
    if (cursor > 0 && !needsBlockSeparator) {
      needsBlockSeparator = true;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const value = textNode.nodeValue ?? "";
      if (!value) return;
      if (needsBlockSeparator) {
        parts.push("\n");
        cursor += 1;
        needsBlockSeparator = false;
      }
      const start = cursor;
      const end = start + value.length;
      parts.push(value);
      segments.push({ node: textNode, start, end });
      cursor = end;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element !== root && isSkippedFindElement(element)) return;

    const isBlock = element !== root && isBlockBoundaryElement(element);
    if (isBlock) {
      appendSeparator();
    }
    for (let child = element.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
    if (isBlock) {
      appendSeparator();
    }
  };

  walk(root);

  return {
    text: parts.join(""),
    segments,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function locateOffsetInSegments(
  segments: MarkdownFindSegment[],
  offset: number,
  inclusiveEnd: boolean,
): { node: Text; localOffset: number } | null {
  if (segments.length === 0) return null;
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const seg = segments[mid];
    if (inclusiveEnd) {
      if (offset <= seg.start) {
        high = mid - 1;
      } else if (offset > seg.end) {
        low = mid + 1;
      } else {
        return { node: seg.node, localOffset: offset - seg.start };
      }
    } else {
      if (offset < seg.start) {
        high = mid - 1;
      } else if (offset >= seg.end) {
        low = mid + 1;
      } else {
        return { node: seg.node, localOffset: offset - seg.start };
      }
    }
  }
  return null;
}

/**
 * 在索引中查找所有非重叠匹配，并回溯为 DOM Text 节点起止坐标。
 * 使用转义后的 RegExp("g" / "gi") 直接在原文上求索引，避免大小写折叠导致的 UTF-16 偏移漂移。
 */
export function findMarkdownMatches(
  index: MarkdownFindIndex,
  query: string,
  options?: MarkdownFindOptions,
): MarkdownFindResult {
  if (!query || index.segments.length === 0 || !index.text) {
    return { matches: [], truncated: false };
  }
  const caseSensitive = options?.caseSensitive === true;
  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_MARKDOWN_FIND_MAX_MATCHES);
  const regex = new RegExp(escapeRegExp(query), caseSensitive ? "g" : "gi");
  const matches: MarkdownFindMatch[] = [];
  let truncated = false;

  let hit: RegExpExecArray | null;
  while ((hit = regex.exec(index.text)) !== null) {
    const matchedText = hit[0];
    if (!matchedText) {
      regex.lastIndex += 1;
      continue;
    }
    const start = hit.index;
    const end = start + matchedText.length;
    const startPos = locateOffsetInSegments(index.segments, start, false);
    const endPos = locateOffsetInSegments(index.segments, end, true);
    if (startPos && endPos) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      matches.push({
        start,
        end,
        startNode: startPos.node,
        startOffset: startPos.localOffset,
        endNode: endPos.node,
        endOffset: endPos.localOffset,
      });
    }
  }

  return { matches, truncated };
}

export function createRangeForMarkdownMatch(match: MarkdownFindMatch): Range | null {
  if (typeof document === "undefined") return null;
  if (!match.startNode.isConnected || !match.endNode.isConnected) return null;
  const startLen = match.startNode.nodeValue?.length ?? 0;
  const endLen = match.endNode.nodeValue?.length ?? 0;
  if (match.startOffset > startLen || match.endOffset > endLen) return null;
  try {
    const range = document.createRange();
    range.setStart(match.startNode, match.startOffset);
    range.setEnd(match.endNode, match.endOffset);
    return range;
  } catch {
    return null;
  }
}

/**
 * 选出最靠近当前视口顶部的第一个匹配项索引；若都在视口上方则返回 0。
 */
export function pickInitialMarkdownMatchIndex(
  ranges: Range[],
  scrollContainer: HTMLElement | null,
  topPaddingPx = 48,
): number {
  if (ranges.length === 0) return -1;
  if (!scrollContainer) return 0;
  const containerRect = scrollContainer.getBoundingClientRect();
  if (containerRect.height <= 0) return 0;
  const visibleTop = containerRect.top + topPaddingPx;
  for (let i = 0; i < ranges.length; i += 1) {
    const rect = ranges[i].getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (rect.bottom >= visibleTop) {
      return i;
    }
  }
  return 0;
}

function findHorizontalScrollAncestor(
  node: Node,
  boundary: HTMLElement | null,
): HTMLElement | null {
  let el = node instanceof Element ? node : node.parentElement;
  while (el && el !== boundary) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 2) {
      const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
      const overflowX = style?.overflowX ?? "";
      if (overflowX === "auto" || overflowX === "scroll" || el.classList.contains("app-markdown-table-wrap") || el.tagName === "PRE") {
        return el;
      }
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * 将命中 Range 滚入视口居中偏上位置（预留顶部浮层查找栏高度），并兼顾宽表格/代码块的横向滚动。
 */
export function scrollMarkdownMatchIntoView(
  range: Range,
  scrollContainer: HTMLElement | null,
  topPaddingPx = 56,
): void {
  const matchRect = range.getBoundingClientRect();
  const hasRect = matchRect.width > 0 || matchRect.height > 0;

  if (scrollContainer && hasRect) {
    const containerRect = scrollContainer.getBoundingClientRect();
    if (containerRect.height > 0) {
      const comfortTop = containerRect.top + topPaddingPx;
      const comfortBottom = containerRect.bottom - 24;
      if (matchRect.top < comfortTop || matchRect.bottom > comfortBottom) {
        const relativeTop = matchRect.top - containerRect.top;
        const targetOffset = Math.max(
          topPaddingPx,
          (containerRect.height - matchRect.height) * 0.4,
        );
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop + relativeTop - targetOffset);
      }
      if (scrollContainer.scrollWidth > scrollContainer.clientWidth + 2) {
        const comfortLeft = containerRect.left + 16;
        const comfortRight = containerRect.right - 16;
        if (matchRect.left < comfortLeft || matchRect.right > comfortRight) {
          const relativeLeft = matchRect.left - containerRect.left;
          scrollContainer.scrollLeft = Math.max(
            0,
            scrollContainer.scrollLeft + relativeLeft - containerRect.width * 0.25,
          );
        }
      }
    }
    const hAncestor = findHorizontalScrollAncestor(range.startContainer, scrollContainer);
    if (hAncestor) {
      const hRect = hAncestor.getBoundingClientRect();
      if (matchRect.left < hRect.left + 12 || matchRect.right > hRect.right - 12) {
        const relLeft = matchRect.left - hRect.left;
        hAncestor.scrollLeft = Math.max(0, hAncestor.scrollLeft + relLeft - hRect.width * 0.25);
      }
    }
    return;
  }

  const fallbackEl =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  fallbackEl?.scrollIntoView?.({ block: "center", inline: "nearest" });
}

/**
 * 若用户在文档内选中了一小段单行文字，按 ⌘F 时自动带入查找框（对齐浏览器 / VS Code 习惯）。
 */
export function readDocumentSelectionForFind(root: HTMLElement | null): string | null {
  if (!root || typeof window === "undefined") return null;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const text = selection.toString().trim();
  if (!text || text.length > MAX_SELECTION_PREFILL_CHARS || /[\r\n]/.test(text)) {
    return null;
  }
  return text;
}
