import type { ClaudeSession } from "../types";

export interface StreamSessionUpdate {
  tid: string;
  apply: (session: ClaudeSession) => ClaudeSession;
}

type SessionIndexMap = Map<string, number[]>;

interface SessionIndices {
  byId: SessionIndexMap;
  byClaudeId: SessionIndexMap;
}

/** 流式每帧产生新数组并作为下一帧输入；缓存其索引，命中时省去 O(会话数) 重建。 */
const cachedIndices = new WeakMap<ClaudeSession[], SessionIndices>();

function addEntry(map: SessionIndexMap, key: string | null | undefined, index: number): void {
  if (typeof key !== "string" || !key) return;
  const matches = map.get(key);
  if (!matches) {
    map.set(key, [index]);
  } else if (matches[matches.length - 1]! < index) {
    matches.push(index);
  } else {
    // 仅在重命名 / 别名迁移插入较早的标签时需要寻找位置。
    matches.splice(matches.findIndex((value) => value > index), 0, index);
  }
}

function removeEntry(map: SessionIndexMap, key: string | null | undefined, index: number): void {
  if (typeof key !== "string" || !key) return;
  const entries = map.get(key);
  if (!entries) return;
  if (entries.length === 1) map.delete(key);
  else entries.splice(entries.indexOf(index), 1);
}

function addToIndices(indices: SessionIndices, session: ClaudeSession, index: number): void {
  addEntry(indices.byId, session.id, index);
  addEntry(indices.byClaudeId, session.claudeSessionId, index);
}

function removeFromIndices(indices: SessionIndices, session: ClaudeSession, index: number): void {
  removeEntry(indices.byId, session.id, index);
  removeEntry(indices.byClaudeId, session.claudeSessionId, index);
}

function buildSessionIndices(sessions: ClaudeSession[]): SessionIndices {
  const indices: SessionIndices = { byId: new Map(), byClaudeId: new Map() };
  sessions.forEach((session, index) => addToIndices(indices, session, index));
  return indices;
}

/**
 * 一帧只复制一次列表。按事件顺序更新，id/别名变化也立即反映到下一事件。
 * 匹配规则与 `buildCrossTabTargetMatcher` 对齐：若 `tid` 精确命中某标签 `session.id`，
 * 仅更新精确 id 匹配项，不再把事件广播给恰好把该 id 记在 `claudeSessionId` 上的其它标签，防跨会话串流。
 */
export function applyStreamSessionBatch(
  sessions: ClaudeSession[],
  updates: readonly StreamSessionUpdate[],
): ClaudeSession[] {
  if (!updates.length) return sessions;
  const indices = cachedIndices.get(sessions) ?? buildSessionIndices(sessions);
  // 更新器可能修改别名或抛错。先移交索引所有权，旧快照重放时必须重新建索引。
  cachedIndices.delete(sessions);
  let next = sessions;
  for (const update of updates) {
    const matches = indices.byId.get(update.tid) ?? indices.byClaudeId.get(update.tid);
    if (!matches) continue;
    // 别名可能由 updater 修改；固定本事件开始时的匹配集合，语义与 Array.map 一致。
    for (const index of matches.length === 1 ? matches : matches.slice()) {
      const previous = next[index]!;
      const updated = update.apply(previous);
      if (updated === previous) continue;
      if (next === sessions) next = sessions.slice();
      next[index] = updated;
      if (previous.id !== updated.id || previous.claudeSessionId !== updated.claudeSessionId) {
        removeFromIndices(indices, previous, index);
        addToIndices(indices, updated, index);
      }
    }
  }
  cachedIndices.set(next, indices);
  return next;
}
