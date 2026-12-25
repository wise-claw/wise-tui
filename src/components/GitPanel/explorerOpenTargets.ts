import { getParentDirectoryFromRelativePath } from "../../utils/repositoryFilePreview";
import { joinRepositoryAbsolutePath } from "../../utils/repositoryPreviewBinary";

export interface ExplorerOpenSelection {
  path: string;
  isDir: boolean;
}

export type ExplorerEditorTarget =
  | { kind: "workspace"; path: string }
  | { kind: "file"; rootPath: string; relativePath: string };

/** 根据文件树当前选中项解析 IDE 打开目标：选文件定位该文件，选目录打开该目录，未选则打开仓库根。 */
export function resolveExplorerEditorTarget(
  repositoryPath: string,
  selection: ExplorerOpenSelection | null | undefined,
): ExplorerEditorTarget | null {
  const root = repositoryPath.trim();
  if (!root) return null;
  const relative = selection?.path?.trim() ?? "";
  if (!relative) return { kind: "workspace", path: root };
  if (selection!.isDir) {
    return { kind: "workspace", path: joinRepositoryAbsolutePath(root, relative) };
  }
  return { kind: "file", rootPath: root, relativePath: relative };
}

/** 根据文件树当前选中项解析终端工作目录：选文件取其父目录，选目录取该目录，未选则取仓库根。 */
export function resolveExplorerTerminalDirectory(
  repositoryPath: string,
  selection: ExplorerOpenSelection | null | undefined,
): string {
  const root = repositoryPath.trim();
  if (!root) return "";
  const relative = selection?.path?.trim() ?? "";
  if (!relative) return root;
  if (selection!.isDir) return joinRepositoryAbsolutePath(root, relative);
  const parent = getParentDirectoryFromRelativePath(relative);
  return parent ? joinRepositoryAbsolutePath(root, parent) : root;
}
