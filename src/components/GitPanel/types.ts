import type { GitFileStatus } from "../../types";
import type { BranchCompareDiffMode } from "../../utils/branchCompareTab";

/** Passed when opening a file from the Git changes list so the editor can show the built-in diff. */
export type GitPanelOpenFileOptions = {
  fromGitChanges?: "staged" | "unstaged";
  fromCommit?: { sha: string };
  fromCommitCompare?: { baseSha: string; headSha: string };
  /** 打开两个分支的代码对比标签页（复用右侧文件面板标签体系）。 */
  branchCompare?: {
    baseRef?: string;
    headRef?: string;
    mode?: BranchCompareDiffMode;
    repositoryName?: string;
  };
  line?: number | null;
  /** 可选结束行号（1-based），用于代码区间高亮定位。 */
  endLine?: number | null;
  column?: number | null;
  /** 每次显式代码跳转递增/时间戳，确保重复跳到同一行也能再次定位与高亮闪光。 */
  focusNonce?: number;
  /** Absolute root for read/write; defaults to hook `repositoryPath` (active repo). */
  fileRootPath?: string;
  /** 为 true 时以只读预览模式打开（如仓库外 / `~/.wise` 产物文件）。 */
  readOnly?: boolean;
  /** 直接在右侧文件面板以图片标签页预览（如聊天图片、输入框粘贴缩略图、外链图片）。 */
  imagePreview?: {
    src: string;
    title?: string;
    /** 为 true 时直接使用 src（data:/blob:/http(s):），不从磁盘读取。 */
    direct?: boolean;
  };
  /** 来自侧栏文件树点击；配合默认配置决定文件在会话屏内还是会话右侧打开。 */
  fromFileTree?: boolean;
  /** 入口指定编辑器宿主（左栏 Git 差异为第一屏，本屏文件树为所在屏），优先于最近聚焦屏。 */
  targetPaneIndex?: number;
};

export interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children?: FileTreeNode[];
  file?: GitFileStatus;
  additions: number;
  deletions: number;
  fileCount: number;
  status: string;
}

export type UnstagedViewMode = "tree" | "list";

export interface RepositoryFileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children?: RepositoryFileTreeNode[];
}

export interface ExplorerContextMenuState {
  x: number;
  y: number;
  path: string;
  isDir: boolean;
}

export interface ExplorerInlineCreateState {
  type: "file" | "folder";
  parentDir: string;
  value: string;
}

/**
 * 行内重命名状态。被替换的原节点以 `path` 标识，新值用 `value` 缓冲（提交时再回写后端）。
 * `originalName` 始终是后端的初始名，供提交时构造目标相对路径。
 */
export interface ExplorerInlineRenameState {
  path: string;
  isDir: boolean;
  originalName: string;
  value: string;
}
