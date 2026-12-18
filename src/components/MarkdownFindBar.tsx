import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { CloseOutlined, DownOutlined, SearchOutlined, UpOutlined } from "@ant-design/icons";
import {
  buildMarkdownFindIndex,
  createRangeForMarkdownMatch,
  findMarkdownMatches,
  pickInitialMarkdownMatchIndex,
  readDocumentSelectionForFind,
  scrollMarkdownMatchIntoView,
} from "../utils/markdownDocumentFind";
import {
  clearMarkdownFindHighlights,
  setMarkdownFindHighlights,
} from "../utils/markdownFindHighlightRegistry";
import { isKeyShortcutCaptureListening } from "../utils/keyShortcutCaptureLock";
import "./MarkdownFindBar.css";

export interface MarkdownFindTrigger {
  nonce: number;
  mode: "open" | "toggle";
}

export interface MarkdownFindFallbackRect {
  top: number;
  left: number;
  width: number;
  height: number;
  active: boolean;
}

export interface UseMarkdownDocumentFindOptions {
  /** 承载 Markdown 正文的容器（实际用于文本索引与高亮范围定位）。 */
  contentRootRef: RefObject<HTMLElement | null>;
  /** 纵向滚动视口容器（用于把匹配项滚入视野）。 */
  scrollContainerRef: RefObject<HTMLElement | null>;
  /** 快捷键 ⌘F / Esc 作用域容器（包含正文与查找栏）。 */
  scopeRef: RefObject<HTMLElement | null>;
  /** 关闭查找栏后恢复焦点的目标容器，默认回退到 scopeRef。 */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** 仅在渲染内容激活可见时启用查找与高亮。 */
  enabled?: boolean;
  /** 内容或刷新版本键；变化时在保留搜索词的前提下重算匹配与高亮。 */
  contentKey?: string | number;
  /** 外部按钮/快捷键触发器（例如文件标签栏搜索按钮或面板 ⌘F）。 */
  trigger?: MarkdownFindTrigger | null;
}

export interface MarkdownDocumentFindController {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matchCount: number;
  truncated: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  fallbackRects: MarkdownFindFallbackRect[];
  openFind: () => void;
  closeFind: () => void;
  setQuery: (next: string) => void;
  toggleCaseSensitive: () => void;
  goToNext: () => void;
  goToPrevious: () => void;
}

function isEventInsideScope(scope: HTMLElement | null, event: KeyboardEvent): boolean {
  if (!scope) return false;
  const target = event.target;
  const active = document.activeElement;
  return (
    (target instanceof Node && scope.contains(target)) ||
    (active instanceof Node && scope.contains(active))
  );
}

function computeFallbackOverlayRects(
  ranges: Range[],
  activeIndex: number,
  scrollContainer: HTMLElement | null,
): MarkdownFindFallbackRect[] {
  if (!scrollContainer || ranges.length === 0) return [];
  const containerRect = scrollContainer.getBoundingClientRect();
  if (containerRect.width === 0 && containerRect.height === 0) return [];
  const rects: MarkdownFindFallbackRect[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    const clientRects = ranges[i].getClientRects();
    for (let j = 0; j < clientRects.length; j += 1) {
      const r = clientRects[j];
      if (r.width <= 0 || r.height <= 0) continue;
      rects.push({
        top: r.top - containerRect.top + scrollContainer.scrollTop,
        left: r.left - containerRect.left + scrollContainer.scrollLeft,
        width: r.width,
        height: r.height,
        active: i === activeIndex,
      });
    }
  }
  return rects;
}

export function useMarkdownDocumentFind({
  contentRootRef,
  scrollContainerRef,
  scopeRef,
  returnFocusRef,
  enabled = true,
  contentKey,
  trigger,
}: UseMarkdownDocumentFindOptions): MarkdownDocumentFindController {
  const instanceId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rangesRef = useRef<Range[]>([]);
  const lastTriggerNonceRef = useRef<number>(trigger?.nonce ?? 0);
  const lastSearchSignatureRef = useRef<string>("");

  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [fallbackRects, setFallbackRects] = useState<MarkdownFindFallbackRect[]>([]);

  const focusInputSoon = useCallback(() => {
    const focusNow = () => {
      const input = inputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      input.select();
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(focusNow);
    } else {
      focusNow();
    }
  }, []);

  const openFind = useCallback(() => {
    if (!enabled) return;
    const selected = readDocumentSelectionForFind(contentRootRef.current);
    if (selected) {
      setQueryState(selected);
    }
    setOpen(true);
    focusInputSoon();
  }, [contentRootRef, enabled, focusInputSoon]);

  const closeFind = useCallback(() => {
    setOpen(false);
    rangesRef.current = [];
    clearMarkdownFindHighlights(instanceId);
    setFallbackRects([]);
    const focusTarget = returnFocusRef?.current ?? scopeRef.current;
    focusTarget?.focus({ preventScroll: true });
  }, [instanceId, returnFocusRef, scopeRef]);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
  }, []);

  const toggleCaseSensitive = useCallback(() => {
    setCaseSensitive((prev) => !prev);
  }, []);

  const applyHighlightsAndScroll = useCallback(
    (ranges: Range[], nextIndex: number, shouldScroll: boolean) => {
      const usedNativeHighlight = setMarkdownFindHighlights(instanceId, ranges, nextIndex);
      if (usedNativeHighlight) {
        setFallbackRects((prev) => (prev.length === 0 ? prev : []));
      } else {
        setFallbackRects(computeFallbackOverlayRects(ranges, nextIndex, scrollContainerRef.current));
      }
      if (shouldScroll && nextIndex >= 0 && nextIndex < ranges.length) {
        scrollMarkdownMatchIntoView(ranges[nextIndex], scrollContainerRef.current);
        if (!usedNativeHighlight) {
          setFallbackRects(computeFallbackOverlayRects(ranges, nextIndex, scrollContainerRef.current));
        }
      }
    },
    [instanceId, scrollContainerRef],
  );

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      setActiveIndex((prev) => {
        const base = prev >= 0 && prev < ranges.length ? prev : delta > 0 ? -1 : 0;
        const next = (base + delta + ranges.length) % ranges.length;
        applyHighlightsAndScroll(ranges, next, true);
        return next;
      });
    },
    [applyHighlightsAndScroll],
  );

  const goToNext = useCallback(() => stepMatch(1), [stepMatch]);
  const goToPrevious = useCallback(() => stepMatch(-1), [stepMatch]);

  // 响应外部按钮/面板触发（如标签栏搜索图标或面板 ⌘F）。
  useEffect(() => {
    const nonce = trigger?.nonce ?? 0;
    if (!enabled || nonce <= 0 || nonce === lastTriggerNonceRef.current) return;
    lastTriggerNonceRef.current = nonce;
    if (trigger?.mode === "toggle" && open) {
      closeFind();
    } else {
      openFind();
    }
  }, [closeFind, enabled, open, openFind, trigger?.mode, trigger?.nonce]);

  // 失活或卸载时清理文档高亮。
  useEffect(() => {
    if (!enabled) {
      rangesRef.current = [];
      clearMarkdownFindHighlights(instanceId);
      setFallbackRects([]);
    }
  }, [enabled, instanceId]);

  useEffect(
    () => () => {
      rangesRef.current = [];
      clearMarkdownFindHighlights(instanceId);
    },
    [instanceId],
  );

  // 搜索词、大小写选项、开关态或文档内容变化时重建 DOM 索引并更新高亮。
  useLayoutEffect(() => {
    if (!enabled || !open || !query) {
      rangesRef.current = [];
      setMatchCount(0);
      setActiveIndex(-1);
      setTruncated(false);
      clearMarkdownFindHighlights(instanceId);
      setFallbackRects([]);
      lastSearchSignatureRef.current = "";
      return;
    }

    const root = contentRootRef.current;
    if (!root) {
      rangesRef.current = [];
      setMatchCount(0);
      setActiveIndex(-1);
      setTruncated(false);
      clearMarkdownFindHighlights(instanceId);
      setFallbackRects([]);
      return;
    }

    const index = buildMarkdownFindIndex(root);
    const { matches, truncated: isTruncated } = findMarkdownMatches(index, query, {
      caseSensitive,
    });
    const ranges: Range[] = [];
    for (const match of matches) {
      const range = createRangeForMarkdownMatch(match);
      if (range) ranges.push(range);
    }

    rangesRef.current = ranges;
    setMatchCount(ranges.length);
    setTruncated(isTruncated);

    const searchSignature = `${query}\0${caseSensitive ? "1" : "0"}`;
    const isFreshQuery = searchSignature !== lastSearchSignatureRef.current;
    lastSearchSignatureRef.current = searchSignature;

    if (ranges.length === 0) {
      setActiveIndex(-1);
      clearMarkdownFindHighlights(instanceId);
      setFallbackRects([]);
      return;
    }

    const nextIndex = isFreshQuery
      ? pickInitialMarkdownMatchIndex(ranges, scrollContainerRef.current)
      : Math.min(Math.max(activeIndex, 0), ranges.length - 1);

    setActiveIndex(nextIndex);
    applyHighlightsAndScroll(ranges, nextIndex, isFreshQuery);
    // 刻意不把 activeIndex 放进依赖：上下跳转时由 stepMatch 直接切换高亮与滚动，无需重建整篇 DOM 索引。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, open, query, caseSensitive, contentKey, applyHighlightsAndScroll, contentRootRef, instanceId, scrollContainerRef]);

  // 作用域内监听 ⌘F / Ctrl+F、Esc、F3 / Shift+F3。
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (isKeyShortcutCaptureListening()) return;

      const scope = scopeRef.current;
      if (!isEventInsideScope(scope, event)) return;

      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.shiftKey && !event.altKey && (event.key === "f" || event.key === "F" || event.code === "KeyF")) {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }

      if (!open) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeFind();
        return;
      }

      if (!mod && !event.altKey && (event.key === "F3" || event.code === "F3")) {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          goToPrevious();
        } else {
          goToNext();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [closeFind, enabled, goToNext, goToPrevious, open, openFind, scopeRef]);

  return {
    open,
    query,
    caseSensitive,
    activeIndex,
    matchCount,
    truncated,
    inputRef,
    fallbackRects,
    openFind,
    closeFind,
    setQuery,
    toggleCaseSensitive,
    goToNext,
    goToPrevious,
  };
}

export function MarkdownFindFallbackOverlay({
  rects,
}: {
  rects: MarkdownFindFallbackRect[];
}) {
  if (rects.length === 0) return null;
  return (
    <div className="app-md-find-overlay" aria-hidden="true">
      {rects.map((rect, index) => (
        <span
          key={index}
          className={`app-md-find-overlay__rect${rect.active ? " app-md-find-overlay__rect--active" : ""}`}
          style={{
            top: `${rect.top}px`,
            left: `${rect.left}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          }}
        />
      ))}
    </div>
  );
}

export function MarkdownFindBar({
  controller,
  offsetTop,
}: {
  controller: MarkdownDocumentFindController;
  /** 当上方已有独立工具栏（如画布弹窗）时下移避让。 */
  offsetTop?: number;
}) {
  if (!controller.open) return null;

  const hasQuery = controller.query.length > 0;
  const noResults = hasQuery && controller.matchCount === 0;
  const countText = !hasQuery
    ? ""
    : noResults
      ? "无结果"
      : `${controller.activeIndex + 1}/${controller.matchCount}${controller.truncated ? "+" : ""}`;

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) {
        controller.goToPrevious();
      } else {
        controller.goToNext();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      controller.closeFind();
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey && (event.key === "c" || event.key === "C" || event.code === "KeyC")) {
      event.preventDefault();
      controller.toggleCaseSensitive();
    }
  };

  return (
    <div
      className={`app-md-find-bar${noResults ? " app-md-find-bar--empty" : ""}`}
      style={offsetTop != null ? { top: `${offsetTop}px` } : undefined}
      role="search"
      aria-label="文档内容搜索"
    >
      <div className="app-md-find-bar__input-wrap">
        <SearchOutlined className="app-md-find-bar__icon" aria-hidden="true" />
        <input
          ref={controller.inputRef}
          type="text"
          className="app-md-find-bar__input"
          value={controller.query}
          placeholder="搜索文档内容…"
          aria-label="搜索文档内容"
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => controller.setQuery(event.target.value)}
          onKeyDown={handleInputKeyDown}
        />
        {countText ? (
          <span
            className={`app-md-find-bar__count${noResults ? " app-md-find-bar__count--empty" : ""}`}
            aria-live="polite"
          >
            {countText}
          </span>
        ) : null}
      </div>
      <div className="app-md-find-bar__actions">
        <button
          type="button"
          className={`app-md-find-bar__btn app-md-find-bar__btn--toggle${controller.caseSensitive ? " app-md-find-bar__btn--active" : ""}`}
          title="区分大小写（Alt+C）"
          aria-label="区分大小写"
          aria-pressed={controller.caseSensitive}
          onClick={controller.toggleCaseSensitive}
        >
          Aa
        </button>
        <span className="app-md-find-bar__divider" aria-hidden="true" />
        <button
          type="button"
          className="app-md-find-bar__btn"
          title="上一个匹配（Shift+Enter）"
          aria-label="上一个匹配"
          disabled={controller.matchCount === 0}
          onClick={controller.goToPrevious}
        >
          <UpOutlined />
        </button>
        <button
          type="button"
          className="app-md-find-bar__btn"
          title="下一个匹配（Enter）"
          aria-label="下一个匹配"
          disabled={controller.matchCount === 0}
          onClick={controller.goToNext}
        >
          <DownOutlined />
        </button>
        <button
          type="button"
          className="app-md-find-bar__btn"
          title="关闭搜索（Esc）"
          aria-label="关闭搜索"
          onClick={controller.closeFind}
        >
          <CloseOutlined />
        </button>
      </div>
    </div>
  );
}
