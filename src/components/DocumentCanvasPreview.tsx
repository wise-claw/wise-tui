import type { ReactNode } from "react";
import { RepositoryCanvasPreview } from "./RepositoryCanvasPreview";
import { RepositoryMarkdownDocument } from "./RepositoryMarkdownDocument";

export function DocumentCanvasPreview({
  content,
  path,
  onNavigateToFile,
  toolbarStart,
}: {
  toolbarStart?: ReactNode;
  content: string;
  path: string;
  /** 提供后，文档内相对链接按仓库路径解析并交给文件编辑器打开。 */
  onNavigateToFile?: (relativePath: string) => void;
}) {
  return (
    <RepositoryCanvasPreview content={content} path={path} toolbarStart={toolbarStart}>
      <RepositoryMarkdownDocument
        source={content}
        path={path}
        onNavigateToFile={onNavigateToFile}
        className="app-markdown app-markdown--file-doc app-canvas__paper"
      />
    </RepositoryCanvasPreview>
  );
}
