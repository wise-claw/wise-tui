import type { ReactNode } from "react";
import { RepositoryCanvasPreview } from "./RepositoryCanvasPreview";
import { RepositoryMarkdownDocument } from "./RepositoryMarkdownDocument";

export function DocumentCanvasPreview({
  content,
  path,
  root,
  onNavigateToFile,
  toolbarStart,
  viewStateKey,
  chromeMode,
  showExpand,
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
}) {
  return (
    <RepositoryCanvasPreview
      content={content}
      path={path}
      toolbarStart={toolbarStart}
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
