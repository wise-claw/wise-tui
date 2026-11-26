import { memo, useCallback } from "react";
import { useRepositoryExplorerTreeActions } from "./RepositoryExplorerTreeActionsContext";
import { useRepositoryExplorerGitStatus } from "./RepositoryExplorerGitStatusContext";
import { ExplorerTreeChevron, ExplorerTreeFolderIcon } from "./explorerTreeChrome";
import { repositoryDirNodeContentKey } from "./lazyExplorerTree";
import { RepoTreeGitDirDecoration } from "./repoTreeGitDecoration";
import { repositoryTreeDepthIndentPx } from "./repositoryTreeLayout";
import {
  disableHtml5Drag,
  enableHtml5DragOnPrimaryPointerDown,
  setWiseRepositoryFileDragData,
} from "../../utils/repositoryFileDrag";
import type { RepositoryFileTreeNode } from "./types";

export interface RepositoryTreeDirRowProps {
  node: RepositoryFileTreeNode;
  compactNodes?: readonly RepositoryFileTreeNode[];
  depth: number;
  isExpanded: boolean;
  selectedPath: string | null;
  hoverPath: string | null;
  gitStatusRevision: number;
}

function RepositoryTreeDirRowInner({
  node,
  compactNodes,
  depth,
  isExpanded,
  selectedPath,
  hoverPath,
  gitStatusRevision: _gitStatusRevision,
}: RepositoryTreeDirRowProps) {
  const { onToggleDir, onToggleDirRecursive, onSelectNode, onHoverNode } =
    useRepositoryExplorerTreeActions();
  const { getDirStatus } = useRepositoryExplorerGitStatus();
  const depthIndentPx = repositoryTreeDepthIndentPx(depth);
  const isSelected = selectedPath === node.path;
  const isPointerHover = hoverPath === node.path && !isSelected;
  const dirStatus = getDirStatus(node.path);
  const hasCompactChain = Boolean(compactNodes && compactNodes.length > 1);
  const folderIconName = hasCompactChain ? compactNodes![0]!.name : node.name;

  const activateDir = useCallback(
    (recursive = false) => {
      onSelectNode(node.path, true);
      if (recursive && onToggleDirRecursive) {
        onToggleDirRecursive(node.path);
      } else {
        onToggleDir(node.path);
      }
    },
    [node.path, onSelectNode, onToggleDir, onToggleDirRecursive],
  );

  return (
    <div
      className={`repo-tree-node repo-tree-node--dir${isSelected ? " repo-tree-node--selected" : ""}${isPointerHover ? " repo-tree-node--pointer-hover" : ""}${isExpanded ? " repo-tree-node--expanded" : ""}${dirStatus ? ` repo-tree-node--dir--status-${dirStatus.toLowerCase()}` : ""}`}
      data-repo-path={node.path}
      data-repo-is-dir="1"
      title={node.path}
      role="treeitem"
      tabIndex={0}
      aria-expanded={isExpanded}
      onPointerDown={enableHtml5DragOnPrimaryPointerDown}
      onPointerUp={disableHtml5Drag}
      onPointerCancel={disableHtml5Drag}
      onPointerEnter={() => onHoverNode?.(node.path)}
      onDragStart={(e) => {
        e.stopPropagation();
        setWiseRepositoryFileDragData(e.dataTransfer, node.path, { isDir: true });
      }}
      onDragEnd={disableHtml5Drag}
      onClick={(event) => activateDir(event.altKey)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activateDir(event.altKey);
        }
      }}
    >
      <span className="repo-tree-node-indent" style={{ width: depthIndentPx }} aria-hidden />
      <span
        className={`repo-tree-node-arrow ${isExpanded ? "repo-tree-node-arrow--expanded" : ""}`}
        aria-hidden
      >
        <ExplorerTreeChevron />
      </span>
      <ExplorerTreeFolderIcon
        name={folderIconName}
        expanded={isExpanded}
        className="repo-tree-node-icon repo-tree-node-icon--dir"
      />
      {hasCompactChain ? (
        <span
          className={`repo-tree-node-name repo-tree-compact-path${dirStatus ? ` repo-tree-node-name--status-${dirStatus.toLowerCase()}` : ""}`}
        >
          {compactNodes!.map((seg, idx) => (
            <span key={seg.path} className="repo-tree-compact-segment-wrap">
              {idx > 0 ? (
                <span className="repo-tree-compact-sep" aria-hidden>
                  /
                </span>
              ) : null}
              <span
                className="repo-tree-compact-segment"
                data-repo-path={seg.path}
                data-repo-is-dir="1"
                title={seg.path}
              >
                {seg.name}
              </span>
            </span>
          ))}
        </span>
      ) : (
        <span className={`repo-tree-node-name${dirStatus ? ` repo-tree-node-name--status-${dirStatus.toLowerCase()}` : ""}`}>
          {node.name}
        </span>
      )}
      <RepoTreeGitDirDecoration status={dirStatus} />
    </div>
  );
}

function compactNodesEqual(
  prev?: readonly RepositoryFileTreeNode[],
  next?: readonly RepositoryFileTreeNode[],
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i]!.path !== next[i]!.path) return false;
  }
  return true;
}

function dirRowMemoCompare(prev: Readonly<RepositoryTreeDirRowProps>, next: Readonly<RepositoryTreeDirRowProps>): boolean {
  // 引用相等的节点（滚动时 flatTreeRows 稳定）跳过 children-path 字符串重建。
  if (prev.node !== next.node) {
    if (repositoryDirNodeContentKey(prev.node) !== repositoryDirNodeContentKey(next.node)) {
      return false;
    }
  }
  if (!compactNodesEqual(prev.compactNodes, next.compactNodes)) return false;
  if (prev.depth !== next.depth) return false;
  if (prev.isExpanded !== next.isExpanded) return false;
  if (prev.gitStatusRevision !== next.gitStatusRevision) return false;
  if ((prev.selectedPath === prev.node.path) !== (next.selectedPath === next.node.path)) {
    return false;
  }
  const path = prev.node.path;
  return (prev.hoverPath === path) === (next.hoverPath === path);
}

export const RepositoryTreeDirRow = memo(RepositoryTreeDirRowInner, dirRowMemoCompare);
