import type { ClaudeSession } from "../types";

export interface StreamSessionUpdate {
  tid: string;
  apply: (session: ClaudeSession) => ClaudeSession;
}

/** 一帧只复制一次列表。按事件顺序更新，id/别名变化也立即反映到下一事件。 */
export function applyStreamSessionBatch(
  sessions: ClaudeSession[],
  updates: readonly StreamSessionUpdate[],
): ClaudeSession[] {
  if (!updates.length) return sessions;
  const indices = new Map<string, Set<number>>();
  const keys = (session: ClaudeSession) => new Set([session.id, session.claudeSessionId].filter(
    (key): key is string => typeof key === "string",
  ));
  const add = (session: ClaudeSession, index: number) => {
    for (const key of keys(session)) {
      let matches = indices.get(key);
      if (!matches) indices.set(key, matches = new Set());
      matches.add(index);
    }
  };
  sessions.forEach(add);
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
        for (const key of keys(previous)) {
          const entries = indices.get(key);
          entries?.delete(index);
          if (entries?.size === 0) indices.delete(key);
        }
        add(updated, index);
      }
    }
  }
  return next;
}
