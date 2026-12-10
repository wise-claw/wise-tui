import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageOutlined } from "@ant-design/icons";
import type { Components, UrlTransform } from "react-markdown";
import { applyStarterPromptToComposer } from "../constants/workflowUiEvents";
import { MarkdownBody, defaultMarkdownUrlTransform } from "./ClaudeSessions/MarkdownElements";
import { createRepositoryMarkdownLinkComponent } from "./RepositoryMarkdownLink";
import { createRepositoryMarkdownImageComponent } from "./RepositoryMarkdownImage";
import { MARKDOWN_HTML_REHYPE_PLUGINS } from "../utils/rehypeMarkdownHtml";
import { isInlineImageDataUrl } from "../utils/repositoryMarkdownImages";
import {
  adaptRepositoryMarkdownSource,
  type AdaptedMarkdownNode,
} from "../utils/repositoryMarkdownAdapt";
import "./RepositoryMarkdownDocument.css";

/** hast 里一行最多几格；宽表（≥8 列）交给 CSS 做不折行的横向滚动。 */
interface HastLike {
  tagName?: string;
  children?: HastLike[];
}

function maxTableRowCells(node: HastLike | undefined): number {
  if (!node) return 0;
  if (node.tagName === "tr") {
    return (node.children ?? []).filter((cell) => cell.tagName === "th" || cell.tagName === "td").length;
  }
  let max = 0;
  for (const child of node.children ?? []) max = Math.max(max, maxTableRowCells(child));
  return max;
}

const MarkdownTable: NonNullable<Components["table"]> = ({ children, node, ...props }) => {
  const wide = maxTableRowCells(node as unknown as HastLike) >= 8;
  return (
    <div className={`app-markdown-table-wrap${wide ? " app-markdown-table-wrap--wide" : ""}`}>
      <table {...props}>{children}</table>
    </div>
  );
};

/** 放行文档里内联的位图 data URL（严格限定 image/* + base64），其余沿用默认协议过滤。 */
const repositoryMarkdownUrlTransform: UrlTransform = (url, key, node) =>
  isInlineImageDataUrl(url) ? url : defaultMarkdownUrlTransform(url, key, node);

function AdaptedNodes({
  nodes,
  components,
}: {
  nodes: AdaptedMarkdownNode[];
  components: Components;
}) {
  return (
    <>
      {nodes.map((node, index) =>
        node.kind === "markdown" ? (
          <MarkdownBody
            key={index}
            source={node.source}
            rehypePlugins={MARKDOWN_HTML_REHYPE_PLUGINS}
            components={components}
            urlTransform={repositoryMarkdownUrlTransform}
          />
        ) : (
          <section key={index} className={node.className}>
            <AdaptedNodes nodes={node.children} components={components} />
          </section>
        ),
      )}
    </>
  );
}

interface MarkdownSelectionPopover {
  text: string;
  top: number;
  left: number;
}

const MAX_QUOTED_SELECTION_CHARS = 600;

export function buildMarkdownReviewQuotePrompt(path: string, selectedText: string): string {
  const normalized = selectedText.trim().replace(/\r\n/g, "\n");
  const truncated =
    normalized.length > MAX_QUOTED_SELECTION_CHARS
      ? `${normalized.slice(0, MAX_QUOTED_SELECTION_CHARS).trimEnd()}…`
      : normalized;
  const quotedLines = truncated
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `针对 \`${path}\` 中的内容：\n${quotedLines}\n\n`;
}

/**
 * 仓库 Markdown 的统一文档体：画布预览与文件面板 md 预览共用，
 * 保证 frontmatter / attr_list / md_in_html / 宽表格的适配在两条路径一致。
 */
export const RepositoryMarkdownDocument = memo(function RepositoryMarkdownDocument({
  source,
  path,
  rootPath,
  onNavigateToFile,
  activeSessionId = null,
  className = "app-markdown app-markdown--file-doc",
}: {
  source: string;
  /** 当前 md 的仓库相对路径，用于解析文档里的相对图片与链接。 */
  path: string;
  /** 仓库绝对路径；提供后才启用本地图片读取（会话画布的虚拟文档没有磁盘对应物）。 */
  rootPath?: string;
  onNavigateToFile?: (relativePath: string) => void;
  /** 当前活跃会话 ID；提供后启用划词「引用并评论」悬浮条回填对话输入框。 */
  activeSessionId?: string | null;
  className?: string;
}) {
  const articleRef = useRef<HTMLElement | null>(null);
  const pointerOnToolbarRef = useRef(false);
  const [selectionPopover, setSelectionPopover] = useState<MarkdownSelectionPopover | null>(null);

  const readArticleSelection = useCallback(() => {
    const article = articleRef.current;
    const sessionId = activeSessionId?.trim() ?? "";
    if (!article || !sessionId || typeof window === "undefined") {
      setSelectionPopover(null);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      if (!pointerOnToolbarRef.current) {
        setSelectionPopover(null);
      }
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      if (!pointerOnToolbarRef.current) {
        setSelectionPopover(null);
      }
      return;
    }
    const range = selection.getRangeAt(0);
    if (!article.contains(range.commonAncestorContainer)) {
      if (!pointerOnToolbarRef.current) {
        setSelectionPopover(null);
      }
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return;
    }
    const clampedTop = Math.max(12, rect.top - 38);
    const clampedLeft = Math.max(
      64,
      Math.min(window.innerWidth - 64, rect.left + rect.width / 2),
    );
    setSelectionPopover({ text, top: clampedTop, left: clampedLeft });
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId?.trim()) {
      setSelectionPopover(null);
      return;
    }
    const handleSelectionChange = () => {
      readArticleSelection();
    };
    const handleScroll = () => {
      setSelectionPopover(null);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [activeSessionId, readArticleSelection]);

  const handleQuoteSelectionToChat = useCallback(() => {
    const sessionId = activeSessionId?.trim() ?? "";
    if (!selectionPopover || !sessionId) return;
    const prompt = buildMarkdownReviewQuotePrompt(path, selectionPopover.text);
    applyStarterPromptToComposer({
      sessionId,
      prompt,
      insertMode: "append",
    });
    window.getSelection()?.removeAllRanges();
    pointerOnToolbarRef.current = false;
    setSelectionPopover(null);
  }, [activeSessionId, path, selectionPopover]);

  const adapted = useMemo(() => adaptRepositoryMarkdownSource(source), [source]);
  // 独立的 img 组件引用不随 onNavigateToFile 变化，避免图片被反复卸载重读。
  const imageComponent = useMemo(
    () => (rootPath ? createRepositoryMarkdownImageComponent(rootPath, path) : undefined),
    [rootPath, path],
  );
  const components = useMemo<Components>(
    () => ({
      table: MarkdownTable,
      ...(imageComponent ? { img: imageComponent } : {}),
      ...(onNavigateToFile
        ? { a: createRepositoryMarkdownLinkComponent(path, onNavigateToFile) }
        : {}),
    }),
    [imageComponent, path, onNavigateToFile],
  );

  const selectionToolbar =
    selectionPopover && typeof document !== "undefined"
      ? createPortal(
          <div
            className="app-md-selection-toolbar"
            style={{ top: `${selectionPopover.top}px`, left: `${selectionPopover.left}px` }}
            role="toolbar"
            aria-label="文档划词批注"
            onPointerDown={(event) => {
              pointerOnToolbarRef.current = true;
              event.preventDefault();
            }}
            onPointerUp={() => {
              pointerOnToolbarRef.current = false;
            }}
          >
            <button
              type="button"
              className="app-md-selection-toolbar__btn"
              onClick={handleQuoteSelectionToChat}
              title="将选中内容引用到当前对话输入框并批注"
            >
              <MessageOutlined />
              <span>引用并评论</span>
            </button>
          </div>,
          document.body,
        )
      : null;

  return (
    <article
      ref={articleRef}
      className={className}
      aria-label={adapted.frontMatter.title ?? `${path} 预览`}
      onMouseUp={readArticleSelection}
    >
      <AdaptedNodes nodes={adapted.nodes} components={components} />
      {selectionToolbar}
    </article>
  );
});
