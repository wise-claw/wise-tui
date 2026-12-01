export interface EditorNavLocation {
  rootPath: string;
  relativePath: string;
  line: number;
  column: number;
  label?: string;
}

export interface EditorNavHistorySnapshot {
  canBack: boolean;
  canForward: boolean;
  backTarget: EditorNavLocation | null;
  forwardTarget: EditorNavLocation | null;
}

interface PaneNavHistory {
  entries: EditorNavLocation[];
  /** 当前指向 entries 中的索引；-1 表示栈为空。 */
  cursor: number;
}

const MAX_HISTORY_ENTRIES = 80;
const EMPTY_SNAPSHOT: EditorNavHistorySnapshot = {
  canBack: false,
  canForward: false,
  backTarget: null,
  forwardTarget: null,
};

const historyByPane = new Map<number, PaneNavHistory>();
const snapshotByPane = new Map<number, EditorNavHistorySnapshot>();
const listeners = new Set<() => void>();

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

function normalizeLocation(loc: EditorNavLocation): EditorNavLocation {
  return {
    rootPath: loc.rootPath.trim(),
    relativePath: normalizePath(loc.relativePath),
    line: Math.max(1, Math.floor(loc.line || 1)),
    column: Math.max(1, Math.floor(loc.column || 1)),
    label: loc.label,
  };
}

function isNearSameLocation(a: EditorNavLocation, b: EditorNavLocation): boolean {
  return (
    a.rootPath === b.rootPath &&
    a.relativePath === b.relativePath &&
    Math.abs(a.line - b.line) <= 2
  );
}

function rebuildSnapshot(paneIndex: number): void {
  const state = historyByPane.get(paneIndex);
  if (!state || state.entries.length === 0 || state.cursor < 0) {
    snapshotByPane.set(paneIndex, EMPTY_SNAPSHOT);
    return;
  }
  const canBack = state.cursor > 0;
  const canForward = state.cursor < state.entries.length - 1;
  snapshotByPane.set(paneIndex, {
    canBack,
    canForward,
    backTarget: canBack ? (state.entries[state.cursor - 1] ?? null) : null,
    forwardTarget: canForward ? (state.entries[state.cursor + 1] ?? null) : null,
  });
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeEditorNavHistory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getEditorNavHistorySnapshot(paneIndex: number): EditorNavHistorySnapshot {
  return snapshotByPane.get(paneIndex) ?? EMPTY_SNAPSHOT;
}

/**
 * 在执行代码跳转前记录来源位置与目标位置（支持回退 `⌘[` / `⌘⌥←` 与前进 `⌘]` / `⌘⌥→`）。
 */
export function recordEditorNavJump(
  paneIndex: number,
  from: EditorNavLocation,
  to: EditorNavLocation,
): void {
  const normFrom = normalizeLocation(from);
  const normTo = normalizeLocation(to);
  if (!normFrom.relativePath || !normTo.relativePath) return;

  let state = historyByPane.get(paneIndex);
  if (!state) {
    state = { entries: [], cursor: -1 };
    historyByPane.set(paneIndex, state);
  }

  // 丢弃当前游标之后的“前进”分支
  if (state.cursor >= 0 && state.cursor < state.entries.length - 1) {
    state.entries.length = state.cursor + 1;
  }

  // 若栈顶与 from 不同，先推入 from
  const currentTop = state.cursor >= 0 ? state.entries[state.cursor] : undefined;
  if (!currentTop || !isNearSameLocation(currentTop, normFrom)) {
    state.entries.push(normFrom);
    state.cursor = state.entries.length - 1;
  } else {
    state.entries[state.cursor] = normFrom;
  }

  // 推入目标位置 to
  const updatedTop = state.entries[state.cursor];
  if (!updatedTop || !isNearSameLocation(updatedTop, normTo)) {
    state.entries.push(normTo);
    state.cursor = state.entries.length - 1;
  }

  if (state.entries.length > MAX_HISTORY_ENTRIES) {
    const overflow = state.entries.length - MAX_HISTORY_ENTRIES;
    state.entries.splice(0, overflow);
    state.cursor = Math.max(0, state.cursor - overflow);
  }

  rebuildSnapshot(paneIndex);
  emitChange();
}

export function stepEditorNavHistoryBack(
  paneIndex: number,
  currentLocation?: EditorNavLocation | null,
): EditorNavLocation | null {
  const state = historyByPane.get(paneIndex);
  if (!state || state.cursor <= 0) return null;

  // 若用户在最后一次跳转后滚动到了别的行，先更新当前节点以便前进时回到当前位置
  if (currentLocation) {
    const normCur = normalizeLocation(currentLocation);
    const active = state.entries[state.cursor];
    if (active && active.relativePath === normCur.relativePath && active.rootPath === normCur.rootPath) {
      state.entries[state.cursor] = normCur;
    }
  }

  state.cursor -= 1;
  const target = state.entries[state.cursor] ?? null;
  rebuildSnapshot(paneIndex);
  emitChange();
  return target;
}

export function stepEditorNavHistoryForward(paneIndex: number): EditorNavLocation | null {
  const state = historyByPane.get(paneIndex);
  if (!state || state.cursor < 0 || state.cursor >= state.entries.length - 1) return null;

  state.cursor += 1;
  const target = state.entries[state.cursor] ?? null;
  rebuildSnapshot(paneIndex);
  emitChange();
  return target;
}

export function clearEditorNavHistoryForTests(paneIndex?: number): void {
  if (paneIndex === undefined) {
    historyByPane.clear();
    snapshotByPane.clear();
  } else {
    historyByPane.delete(paneIndex);
    snapshotByPane.delete(paneIndex);
  }
  emitChange();
}
