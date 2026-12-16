/**
 * Codex 持久目标：按 tab session 缓存 app-server 下发的目标快照。
 * 权威状态在 Codex 侧（thread_goals），这里只做 UI 投影；resume 时由快照通知重新填充。
 */

import type { CodexThreadGoal } from "../services/codexRpc";

type Listener = () => void;

const goalBySession = new Map<string, CodexThreadGoal>();
const listeners = new Set<Listener>();
// Even a thread without a goal needs a negative lookup marker. Keep one per live tab.
const hydratedThreadBySession = new Map<string, string>();

export function hasHydratedCodexGoal(sessionId: string, threadId: string): boolean {
  return hydratedThreadBySession.get(sessionId.trim()) === threadId;
}

export function markCodexGoalHydrated(sessionId: string, threadId: string): void {
  hydratedThreadBySession.set(sessionId.trim(), threadId);
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.warn("[wise:codex-goal] listener threw", err);
    }
  }
}

export function getCodexThreadGoalSnapshot(sessionId: string): CodexThreadGoal | null {
  const sid = sessionId.trim();
  if (!sid) return null;
  return goalBySession.get(sid) ?? null;
}

export function setCodexThreadGoalSnapshot(
  sessionId: string,
  goal: CodexThreadGoal | null,
): void {
  const sid = sessionId.trim();
  if (!sid) return;
  const prev = goalBySession.get(sid) ?? null;
  if (prev === goal) return;
  if (
    prev &&
    goal &&
    prev.threadId === goal.threadId &&
    prev.objective === goal.objective &&
    prev.status === goal.status &&
    prev.tokenBudget === goal.tokenBudget &&
    prev.tokensUsed === goal.tokensUsed &&
    prev.timeUsedSeconds === goal.timeUsedSeconds &&
    prev.updatedAt === goal.updatedAt
  ) {
    return;
  }
  if (goal) goalBySession.set(sid, goal);
  else goalBySession.delete(sid);
  notify();
}

export function subscribeCodexThreadGoal(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 会话关闭/裁剪时丢弃目标投影，避免历史 session id 常驻。 */
export function pruneCodexThreadGoalSessions(liveSessionIds: ReadonlySet<string>): boolean {
  for (const key of hydratedThreadBySession.keys()) {
    if (!liveSessionIds.has(key)) hydratedThreadBySession.delete(key);
  }
  let changed = false;
  for (const key of goalBySession.keys()) {
    if (liveSessionIds.has(key)) continue;
    goalBySession.delete(key);
    changed = true;
  }
  if (changed) notify();
  return changed;
}

/** 测试用：清空会话记忆。 */
export function clearCodexThreadGoalStoreForTests(): void {
  hydratedThreadBySession.clear();
  goalBySession.clear();
  notify();
}