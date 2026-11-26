import { memo, useSyncExternalStore, type RefObject } from "react";
import { useVirtualListVisibleRange } from "../../hooks/useVirtualListVisibleRange";
import { ExplorerInlineCreateRow } from "./ExplorerInlineCreateRow";
import { ExplorerInlineRenameRow } from "./ExplorerInlineRenameRow";
import { RepositoryTreeDirRow } from "./RepositoryTreeDirRow";
import { RepositoryTreeFileNode } from "./RepositoryTreeFileNode";
import { repositoryTreeDepthIndentPx, REPOSITORY_TREE_ROW_HEIGHT_PX } from "./repositoryTreeLayout";
import {
  isMainThreadCongested,
  subscribeMainThreadCongestion,
} from "../../stores/mainThreadCongestionStore";
import type { FlatRepositoryTreeRow } from "./repositoryTreeFlatten";
import type { ExplorerInlineCreateState, ExplorerInlineRenameState } from "./types";

const OVERSCAN_ROWS = 16;
const OVERSCAN_ROWS_CONGESTED = 6;
const FILE_TREE_BUSY_RANGE_MIN_MS = 24;
const FILE_TREE_CONGESTED_BUSY_RANGE_MIN_MS = 40;

function useFileTreeOverscanRows(): number {
  return useSyncExternalStore(
    subscribeMainThreadCongestion,
    () => (isMainThreadCongested() ? OVERSCAN_ROWS_CONGESTED : OVERSCAN_ROWS),
    () => OVERSCAN_ROWS,
  );
}

function useFileTreeBusyRangeMinMs(): number {
  return useSyncExternalStore(
    subscribeMainThreadCongestion,
    () =>
      isMainThreadCongested() ? FILE_TREE_CONGESTED_BUSY_RANGE_MIN_MS : FILE_TREE_BUSY_RANGE_MIN_MS,
    () => FILE_TREE_BUSY_RANGE_MIN_MS,
  );
}

export interface RepositoryVirtualTreeListProps {
  scrollRootRef: RefObject<HTMLDivElement | null>;
  rows: readonly FlatRepositoryTreeRow[];
  selectedPath: string | null;
  hoverPath: string | null;
  loadingDirKeys: ReadonlySet<string>;
  inlineCreate: ExplorerInlineCreateState | null;
  inlineRename: ExplorerInlineRenameState | null;
  onInlineValueChange: (value: string) => void;
  onInlineCommit: () => void;
  onInlineCancel: () => void;
  onInlineRenameCommit: (value: string) => void;
  rowHeight?: number;
  gitStatusRevision: number;
  editorDirtyRevision: number;
}

function RepositoryVirtualTreeListInner({
  scrollRootRef,
  rows,
  selectedPath,
  hoverPath,
  loadingDirKeys: _loadingDirKeys,
  inlineCreate: _inlineCreate,
  inlineRename: _inlineRename,
  onInlineValueChange,
  onInlineCommit,
  onInlineCancel,
  onInlineRenameCommit,
  rowHeight = REPOSITORY_TREE_ROW_HEIGHT_PX,
  gitStatusRevision,
  editorDirtyRevision,
}: RepositoryVirtualTreeListProps) {
  const overscanRows = useFileTreeOverscanRows();
  const busyRangeMinMs = useFileTreeBusyRangeMinMs();
  const range = useVirtualListVisibleRange({
    scrollRootRef,
    rowCount: rows.length,
    rowHeight,
    overscanRows,
    initialVisibleEnd: 48,
    busyRangeMinMs,
    // 文件树滚动须同步跟随 scrollTop，消除快速滑动的大片空白与卡顿。
    preferSyncRangeUpdates: true,
  });

  const totalHeight = rows.length * rowHeight;
  const slice = rows.slice(range.start, range.end);

  // 为深层级目录树计算横向最小宽度，使超长包名/深缩进可通过横向滚动完整查看而不被永久截断。
  const contentMinWidthPx = (() => {
    let maxWidth = 0;
    for (let i = range.start; i < range.end; i += 1) {
      const row = rows[i];
      if (!row) continue;
      let labelLen = 0;
      if (row.kind === "dir") {
        labelLen =
          row.compactNodes && row.compactNodes.length > 1
            ? row.compactNodes.reduce((sum, seg) => sum + seg.name.length, 0) +
              (row.compactNodes.length - 1) * 2
            : row.node.name.length;
      } else if (row.kind === "file") {
        labelLen = row.node.name.length;
      }
      const estimated = repositoryTreeDepthIndentPx(row.depth) + 56 + labelLen * 7.6;
      if (estimated > maxWidth) {
        maxWidth = estimated;
      }
    }
    return maxWidth > 0 ? Math.ceil(maxWidth) : undefined;
  })();

  return (
    <div className="repo-tree-virtual-list" aria-rowcount={rows.length}>
      <div
        className="repo-tree-virtual-list__spacer"
        style={{ height: totalHeight, minWidth: contentMinWidthPx }}
      >
        {slice.map((row, index) => {
          const top = (range.start + index) * rowHeight;
          const path = "node" in row ? row.node.path : null;
          const selected = path != null && selectedPath === path;
          const pointerHover = path != null && hoverPath === path && !selected;
          return (
            <div
              key={row.key}
              className={
                "repo-tree-virtual-list__row" +
                (selected ? " repo-tree-virtual-list__row--selected" : "") +
                (pointerHover ? " repo-tree-virtual-list__row--pointer-hover" : "")
              }
              data-repo-path={path ?? undefined}
              style={{ top, height: rowHeight }}
            >
              {row.kind === "dir" ? (
                <RepositoryTreeDirRow
                  node={row.node}
                  compactNodes={row.compactNodes}
                  depth={row.depth}
                  isExpanded={row.isExpanded}
                  selectedPath={selectedPath}
                  hoverPath={hoverPath}
                  gitStatusRevision={gitStatusRevision}
                />
              ) : null}
              {row.kind === "file" ? (
                <RepositoryTreeFileNode
                  node={row.node}
                  depth={row.depth}
                  selectedPath={selectedPath}
                  hoverPath={hoverPath}
                  gitStatusRevision={gitStatusRevision}
                  editorDirtyRevision={editorDirtyRevision}
                />
              ) : null}
              {row.kind === "loading" ? (
                <div
                  className="repo-tree-children-loading repo-tree-virtual-list__hint"
                  style={{ paddingLeft: repositoryTreeDepthIndentPx(row.depth) }}
                  data-repo-path={row.parentPath}
                  data-repo-is-dir="1"
                  aria-live="polite"
                >
                  加载中…
                </div>
              ) : null}
              {row.kind === "empty-dir" ? (
                <div
                  className="repo-tree-children-loading repo-tree-virtual-list__hint"
                  style={{ paddingLeft: repositoryTreeDepthIndentPx(row.depth) }}
                  data-repo-path={row.parentPath}
                  data-repo-is-dir="1"
                  aria-live="polite"
                >
                  空文件夹
                </div>
              ) : null}
              {row.kind === "inline-create" ? (
                <ExplorerInlineCreateRow
                  depth={row.depth}
                  kind={row.inline.type}
                  value={row.inline.value}
                  onChange={onInlineValueChange}
                  onCommit={onInlineCommit}
                  onCancel={onInlineCancel}
                />
              ) : null}
              {row.kind === "inline-rename" ? (
                <ExplorerInlineRenameRow
                  depth={row.depth}
                  kind={row.inline.isDir ? "folder" : "file"}
                  initialValue={row.inline.value}
                  onCommit={onInlineRenameCommit}
                  onCancel={onInlineCancel}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const RepositoryVirtualTreeList = memo(RepositoryVirtualTreeListInner);
