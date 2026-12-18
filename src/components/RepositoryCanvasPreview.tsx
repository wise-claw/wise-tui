import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { Button, Select, Spin } from "antd";
import { ReloadOutlined, ExpandOutlined, CompressOutlined } from "@ant-design/icons";
import { buildRepositoryCanvasDocument, isHtmlCanvasPath, repositoryCanvasKeydownFromMessage } from "../utils/repositoryCanvas";
import { loadRepositoryCanvasAssets } from "../services/repositoryCanvasAssets";
import { usePersistentDomScroll } from "../hooks/usePersistentDomScroll";
import {
  getFileEditorTabViewState,
  updateFileEditorTabViewState,
} from "../stores/fileEditorViewStateStore";
import "./RepositoryCanvasPreview.css";

export function RepositoryCanvasPreview({
  content,
  path,
  root,
  children,
  toolbarStart,
  toolbarActionsStart,
  overlay,
  viewportOverlay,
  sectionRefExternal,
  viewportRefExternal,
  documentRefExternal,
  onRevisionChange,
  viewStateKey,
  chromeMode = "toolbar",
  showExpand = true,
}: {
  content: string;
  path: string;
  root?: string;
  children?: ReactNode;
  toolbarStart?: ReactNode;
  /** 独立顶栏右侧操作区前置扩展（如文档搜索按钮）。 */
  toolbarActionsStart?: ReactNode;
  /** 挂在画布根容器内的悬浮叠层（如文档查找栏）。 */
  overlay?: ReactNode;
  /** 挂在滚动视口内的叠层（如降级高亮层）。 */
  viewportOverlay?: ReactNode;
  sectionRefExternal?: MutableRefObject<HTMLElement | null>;
  viewportRefExternal?: MutableRefObject<HTMLDivElement | null>;
  documentRefExternal?: MutableRefObject<HTMLDivElement | null>;
  onRevisionChange?: (revision: number) => void;
  /** 文件编辑器标签页的持久化键；传入时在切离/重挂后恢复滚动位置与缩放倍率。 */
  viewStateKey?: string;
  /**
   * 视图控件形态：
   * - `toolbar`：独立顶栏（弹窗画布等无文件标签栏场景）
   * - `floating`：右下角极简悬浮微胶囊（文件编辑器内与标签栏融合，避免三层工具栏堆叠）
   */
  chromeMode?: "toolbar" | "floating";
  /** 是否显示画布内「展开画布」按钮；文件标签栏已有全局全屏时可关闭去重。 */
  showExpand?: boolean;
}) {
  const isDocument = children != null;
  // 整页 HTML 的用户语境是「预览页面」，Markdown / SVG 仍是「画布」。
  const surfaceLabel = !isDocument && isHtmlCanvasPath(path) ? "预览" : "画布";
  const sectionRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const setSectionNode = useCallback(
    (node: HTMLElement | null) => {
      sectionRef.current = node;
      if (sectionRefExternal) sectionRefExternal.current = node;
    },
    [sectionRefExternal],
  );
  const setViewportNode = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      if (viewportRefExternal) viewportRefExternal.current = node;
    },
    [viewportRefExternal],
  );
  const setDocumentNode = useCallback(
    (node: HTMLDivElement | null) => {
      if (documentRefExternal) documentRefExternal.current = node;
    },
    [documentRefExternal],
  );
  const [revision, setRevision] = useState(0);
  const bumpRevision = useCallback(() => {
    setRevision((value) => {
      const next = value + 1;
      onRevisionChange?.(next);
      return next;
    });
  }, [onRevisionChange]);
  const [zoom, setZoomState] = useState(() =>
    viewStateKey ? (getFileEditorTabViewState(viewStateKey)?.canvasZoom ?? 100) : 100,
  );
  useEffect(() => {
    if (!viewStateKey) return;
    setZoomState(getFileEditorTabViewState(viewStateKey)?.canvasZoom ?? 100);
  }, [viewStateKey]);
  const handleZoomChange = useCallback(
    (nextZoom: number) => {
      setZoomState(nextZoom);
      if (viewStateKey) {
        updateFileEditorTabViewState(viewStateKey, { canvasZoom: nextZoom });
      }
    },
    [viewStateKey],
  );
  usePersistentDomScroll({
    elementRef: viewportRef,
    enabled: Boolean(viewStateKey),
    read: () => (viewStateKey ? getFileEditorTabViewState(viewStateKey)?.canvasViewport : undefined),
    write: (snapshot) => {
      if (viewStateKey) {
        updateFileEditorTabViewState(viewStateKey, { canvasViewport: snapshot });
      }
    },
    deps: [viewStateKey, revision],
  });
  const [expanded, setExpanded] = useState(false);
  const [prepared, setPrepared] = useState<{ content: string; warnings: string[] } | null>(null);
  const [loading, setLoading] = useState(Boolean(root) && !isDocument);
  // 画布没有 Monaco textarea：挂载即聚焦容器，否则焦点留在文件树/输入框，
  // 文件编辑器面板 ⌘W/⌘S/⌥L 的 panel.contains 判定失败，快捷键关不掉文件。
  useEffect(() => {
    sectionRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let cancelled = false;
    setLoading(Boolean(root) && !isDocument);
    setPrepared(null);
    if (!root || isDocument) return;
    const timer = setTimeout(() => {
      void loadRepositoryCanvasAssets(root, path, content).then((result) => {
        if (!cancelled) { setPrepared(result); setLoading(false); }
      }).catch((error) => {
        if (!cancelled) {
          setPrepared({ content, warnings: [`资源加载失败：${String(error)}`] });
          setLoading(false);
        }
      });
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [root, path, content, revision, isDocument]);
  useEffect(() => {
    if (!expanded) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 查找栏打开时由查找栏优先消费 Esc，不直接收起展开画布。
      if (sectionRef.current?.querySelector(".app-md-find-bar")) return;
      event.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [expanded]);
  // iframe 内的 keydown 到不了宿主 window：接收转发脚本的 postMessage。
  // Esc 直接收起展开画布（不重放，避免误触会话取消等全局 Esc）；⌘W/⌘S/⌥L 重放为
  // window keydown，此时 activeElement 仍是面板内的 iframe，面板既有判定即可命中。
  useEffect(() => {
    if (isDocument) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const detail = repositoryCanvasKeydownFromMessage(event.data);
      if (!detail) return;
      if (detail.key === "Escape") {
        setExpanded(false);
        return;
      }
      window.dispatchEvent(new KeyboardEvent("keydown", { ...detail, bubbles: true, cancelable: true }));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isDocument]);
  const handleMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("a, button, input, textarea, select, iframe, .ant-select, .app-md-find-bar, [contenteditable='true'], [contenteditable='']")
    ) {
      return;
    }
    sectionRef.current?.focus({ preventScroll: true });
  };
  const document = useMemo(() => buildRepositoryCanvasDocument(prepared?.content ?? content), [prepared, content]);
  const zoomOptions = useMemo(
    () => [50, 75, 100, 125, 150, 200].map((value) => ({ value, label: `${value}%` })),
    [],
  );
  const isFloatingChrome = chromeMode === "floating";
  return (
    <section
      ref={setSectionNode}
      tabIndex={-1}
      onMouseDown={handleMouseDown}
      className={`app-canvas${isFloatingChrome ? " app-canvas--floating-chrome" : ""}${expanded ? " app-canvas--expanded" : ""}`}
      aria-label={`${path} ${surfaceLabel}`}
    >
      {!isFloatingChrome ? (
        <div className="app-canvas__toolbar">
          {toolbarStart}
          <div className="app-canvas__actions">
            {toolbarActionsStart}
            <Select size="small" aria-label="画布缩放" value={zoom} onChange={handleZoomChange} options={zoomOptions} />
            <Button title={`刷新${surfaceLabel}`} size="small" icon={<ReloadOutlined />} onClick={bumpRevision}>刷新{surfaceLabel}</Button>
            {showExpand ? (
              <Button title={expanded ? "收起画布（Esc）" : "展开画布"} size="small" icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
                onClick={() => setExpanded((value) => !value)}>{expanded ? "收起画布" : "展开画布"}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {overlay}
      <div ref={setViewportNode} className="app-canvas__viewport" aria-busy={loading}>
        {viewportOverlay}
        {isDocument ? <div key={revision} ref={setDocumentNode} className="app-canvas__document" style={{ width: `${10000 / zoom}%`, zoom: zoom / 100 }}>{children}</div> : loading ? <div className="app-canvas__loading"><Spin size="small" /> 正在加载{surfaceLabel}资源…</div> : (
          <iframe key={revision} ref={iframeRef} title={`${path} ${surfaceLabel}`} sandbox="allow-scripts" referrerPolicy="no-referrer"
            srcDoc={document}
            style={{ width: `${10000 / zoom}%`, height: `${10000 / zoom}%`, zoom: zoom / 100 }} />
        )}
      </div>
      {isFloatingChrome ? (
        <div className="app-canvas__floating-controls" role="toolbar" aria-label={`${surfaceLabel}视图控制`}>
          <Select
            size="small"
            variant="borderless"
            popupMatchSelectWidth={false}
            aria-label="画布缩放"
            value={zoom}
            onChange={handleZoomChange}
            options={zoomOptions}
          />
          <span className="app-canvas__floating-divider" aria-hidden />
          <Button
            type="text"
            size="small"
            className="app-canvas__floating-btn"
            title={`刷新${surfaceLabel}`}
            aria-label={`刷新${surfaceLabel}`}
            icon={<ReloadOutlined />}
            onClick={bumpRevision}
          />
          {showExpand ? (
            <Button
              type="text"
              size="small"
              className="app-canvas__floating-btn"
              title={expanded ? "收起画布（Esc）" : "展开画布"}
              aria-label={expanded ? "收起画布" : "展开画布"}
              icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
              onClick={() => setExpanded((value) => !value)}
            />
          ) : null}
        </div>
      ) : null}
      {prepared?.warnings.length ? (
        <details className="app-canvas__warnings">
          <summary>有 {prepared.warnings.length} 项资源未完整加载</summary>
          <ul>{prepared.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </details>
      ) : null}
    </section>
  );
}
