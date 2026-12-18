import { useRef, useState, type ReactNode } from "react";
import { Button } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { RepositoryCanvasPreview } from "./RepositoryCanvasPreview";
import { RepositoryMarkdownDocument } from "./RepositoryMarkdownDocument";
import {
  MarkdownFindBar,
  MarkdownFindFallbackOverlay,
  useMarkdownDocumentFind,
  type MarkdownFindTrigger,
} from "./MarkdownFindBar";

function markdownFindShortcutHint(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌘F"
    : "Ctrl+F";
}

export function DocumentCanvasPreview({
  content,
  path,
  root,
  onNavigateToFile,
  toolbarStart,
  viewStateKey,
  chromeMode,
  showExpand,
  findTrigger,
}: {
  toolbarStart?: ReactNode;
  content: string;
  path: string;
  /** 仓库绝对路径；提供后文档里的相对图片从磁盘读取内联展示。 */
  root?: string;
  /** 提供后，文档内相对链接按仓库路径解析并交给文件编辑器打开。 */
  onNavigateToFile?: (relativePath: string) => void;
  /** 文件编辑器标签页的持久化键；传入时在切离/重挂后恢复滚动位置与缩放倍率。 */
  viewStateKey?: string;
  chromeMode?: "toolbar" | "floating";
  showExpand?: boolean;
  /** 外部（如文件标签栏按钮或面板 ⌘F）触发搜索的信号。 */
  findTrigger?: MarkdownFindTrigger | null;
}) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const documentRef = useRef<HTMLDivElement | null>(null);
  const [revision, setRevision] = useState(0);

  const find = useMarkdownDocumentFind({
    contentRootRef: documentRef,
    scrollContainerRef: viewportRef,
    scopeRef: sectionRef,
    returnFocusRef: sectionRef,
    enabled: true,
    contentKey: `${path}\0${content}\0${revision}`,
    trigger: findTrigger,
  });

  const isFloatingChrome = chromeMode === "floating";

  return (
    <RepositoryCanvasPreview
      content={content}
      path={path}
      toolbarStart={toolbarStart}
      toolbarActionsStart={
        !isFloatingChrome ? (
          <Button
            title={`搜索文档内容（${markdownFindShortcutHint()}）`}
            aria-label="搜索文档内容"
            size="small"
            icon={<SearchOutlined />}
            onClick={find.openFind}
          >
            搜索
          </Button>
        ) : undefined
      }
      overlay={<MarkdownFindBar controller={find} offsetTop={isFloatingChrome ? 10 : 46} />}
      viewportOverlay={<MarkdownFindFallbackOverlay rects={find.fallbackRects} />}
      sectionRefExternal={sectionRef}
      viewportRefExternal={viewportRef}
      documentRefExternal={documentRef}
      onRevisionChange={setRevision}
      viewStateKey={viewStateKey}
      chromeMode={chromeMode}
      showExpand={showExpand}
    >
      <RepositoryMarkdownDocument
        source={content}
        path={path}
        rootPath={root}
        onNavigateToFile={onNavigateToFile}
        className="app-markdown app-markdown--file-doc app-canvas__paper"
      />
    </RepositoryCanvasPreview>
  );
}
