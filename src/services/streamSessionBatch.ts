import type { ClaudeSession } from "../types";

export interface StreamSessionUpdate {
  tid: string;
  apply: (session: ClaudeSession) => ClaudeSession;
}

type SessionIndex = Map<string, Set<number>>;

/** 流式每帧产生新数组并作为下一帧输入；缓存其索引，命中时省去 O(会话数) 重建。 */
let cachedIndex: { source: ClaudeSession[]; indices: SessionIndex } | null = null;

const sessionKeys = (session: ClaudeSession) => new Set([session.id, session.claudeSessionId].filter(
  (key): key is string => typeof key === "string",
));

function addToIndex(indices: SessionIndex, session: ClaudeSession, index: number): void {
  for (const key of sessionKeys(session)) {
    let matches = indices.get(key);
    if (!matches) indices.set(key, matches = new Set());
    matches.add(index);
  }
}

function buildSessionIndex(sessions: ClaudeSession[]): SessionIndex {
  const indices: SessionIndex = new Map();
  sessions.forEach((session, index) => addToIndex(indices, session, index));
  return indices;
}

/** 一帧只复制一次列表。按事件顺序更新，id/别名变化也立即反映到下一事件。 */
export function applyStreamSessionBatch(
  sessions: ClaudeSession[],
  updates: readonly StreamSessionUpdate[],
): ClaudeSession[] {
  if (!updates.length) return sessions;
  const indices = cachedIndex?.source === sessions ? cachedIndex.indices : buildSessionIndex(sessions);
  let next = sessions;
  for (const update of updates) {
    const matches = indices.get(update.tid);
    if (!matches) continue;
    // 别名可能由 updater 修改；固定本事件开始时的匹配集合，语义与 Array.map 一致。
    for (const index of [...matches].sort((a, b) => a - b)) {
      const previous = next[index]!;
      const updated = update.apply(previous);
      if (updated === previous) continue;
      if (next === sessions) next = sessions.slice();
      next[index] = updated;
      if (previous.id !== updated.id || previous.claudeSessionId !== updated.claudeSessionId) {
        for (const key of sessionKeys(previous)) {
          const entries = indices.get(key);
          entries?.delete(index);
          if (entries?.size === 0) indices.delete(key);
        }
        addToIndex(indices, updated, index);
      }
    }
  }
  cachedIndex = { source: next, indices };
  return next;
}