export interface GitDiffLineChangeLike {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
}

export interface GitDiffHunkAnchor {
  /** 1-based start line in the modified editor (clamped to >= 1). */
  startLine: number;
  /** 1-based end line in the modified editor (>= startLine). */
  endLine: number;
}

export interface GitDiffNavigationState {
  /** 0-based active hunk index, or -1 if the cursor is outside any hunk. */
  currentIndex: number;
  /** Total number of diff hunks in the file. */
  total: number;
}

export interface GitDiffNavigationHandle {
  goToPrevious: () => void;
  goToNext: () => void;
}

export const EMPTY_GIT_DIFF_NAVIGATION_STATE: GitDiffNavigationState = {
  currentIndex: -1,
  total: 0,
};

/**
 * 将 Monaco DiffEditor 的 `ILineChange[]` 规范化为修改侧 1-based 行区间列表。
 * 纯删除块在 Monaco 中 `modifiedEndLineNumber === 0`，其 `modifiedStartLineNumber`
 * 指向删除点前一行（文件首部时为 0），统一钳制到 `>= 1` 以便定位与居中滚动。
 */
export function extractDiffHunkAnchors(
  changes: readonly GitDiffLineChangeLike[] | null | undefined,
): GitDiffHunkAnchor[] {
  if (!changes || changes.length === 0) return [];
  return changes.map((change) => {
    const startLine = Math.max(1, change.modifiedStartLineNumber);
    const endLine =
      change.modifiedEndLineNumber === 0
        ? startLine
        : Math.max(startLine, change.modifiedEndLineNumber);
    return { startLine, endLine };
  });
}

/**
 * 查找当前光标行所在的变更块索引（0-based）；不在任何块内时返回 -1。
 * 若提供 `preferredIndex` 且该块同样覆盖 `currentLine`（如相邻纯删除块共享锚点行），优先返回它。
 */
export function findActiveDiffHunkIndex(
  hunks: readonly GitDiffHunkAnchor[],
  currentLine: number,
  preferredIndex = -1,
): number {
  if (hunks.length === 0) return -1;
  if (
    preferredIndex >= 0 &&
    preferredIndex < hunks.length &&
    currentLine >= hunks[preferredIndex].startLine &&
    currentLine <= hunks[preferredIndex].endLine
  ) {
    return preferredIndex;
  }
  for (let i = 0; i < hunks.length; i += 1) {
    const hunk = hunks[i];
    if (currentLine >= hunk.startLine && currentLine <= hunk.endLine) {
      return i;
    }
  }
  return -1;
}

/**
 * 计算按上一处 / 下一处切换后的目标变更块索引（循环包裹）。
 */
export function resolveDiffHunkJumpIndex(
  hunks: readonly GitDiffHunkAnchor[],
  currentLine: number,
  direction: "previous" | "next",
  lastHunkIndex = -1,
): number {
  const count = hunks.length;
  if (count === 0) return -1;

  const activeIndex = findActiveDiffHunkIndex(hunks, currentLine, lastHunkIndex);
  if (activeIndex >= 0) {
    return direction === "next"
      ? (activeIndex + 1) % count
      : (activeIndex - 1 + count) % count;
  }

  if (direction === "next") {
    for (let i = 0; i < count; i += 1) {
      if (hunks[i].startLine > currentLine) return i;
    }
    return 0;
  }

  for (let i = count - 1; i >= 0; i -= 1) {
    if (hunks[i].startLine < currentLine) return i;
  }
  return count - 1;
}
