import { GraphBlameModal } from "./GitPanel/GraphBlameModal";
import "./GitPanel/index.css";

interface GitBlameFileModalProps {
  open: boolean;
  repositoryPath: string;
  /** 相对仓库根的文件路径；为空时不渲染。 */
  filePath: string | null;
  onClose: () => void;
  /** 点某行/某组的提交号 → 打开该提交详情（相关迭代）。 */
  onSelectCommit?: (sha: string) => void;
}

/**
 * 文件级 Git 追溯：复用 Git Graph 的 Blame 面板（逐行 / 按提交两种视图），
 * 在文件编辑器里直接查看「每行是谁、什么时候改的」以及对应的提交。
 */
export function GitBlameFileModal({
  open,
  repositoryPath,
  filePath,
  onClose,
  onSelectCommit,
}: GitBlameFileModalProps) {
  if (!filePath) return null;
  return (
    <GraphBlameModal
      open={open}
      repositoryPath={repositoryPath}
      revision="HEAD"
      revisionLabel="HEAD"
      filePath={filePath}
      onClose={onClose}
      onSelectCommit={onSelectCommit}
    />
  );
}
