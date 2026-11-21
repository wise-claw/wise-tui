/**
 * `/goal <文本>` 的一次性派发意图：composer 写入，Codex 回合启动时取走。
 * 与 codexRpcReasoningEffortStore 同样是 per-tab 侧通道，避免把目标参数穿过整条 send 链。
 */

export interface CodexGoalIntent {
  objective: string;
  tokenBudget?: number | null;
}

const intentByTab = new Map<string, CodexGoalIntent>();

export function setCodexGoalIntent(tabSessionId: string, intent: CodexGoalIntent): void {
  const tab = tabSessionId.trim();
  const objective = intent.objective.trim();
  if (!tab || !objective) return;
  intentByTab.set(tab, { objective, tokenBudget: intent.tokenBudget ?? null });
}

/** 取走并清除意图；同一标签只生效一次。 */
export function takeCodexGoalIntent(tabSessionId: string): CodexGoalIntent | null {
  const tab = tabSessionId.trim();
  if (!tab) return null;
  const intent = intentByTab.get(tab) ?? null;
  if (intent) intentByTab.delete(tab);
  return intent;
}

/** 只读取不移除：用于在鉴权/启动阶段决定展示文案，真正派发时再 take。 */
export function peekCodexGoalIntent(tabSessionId: string): CodexGoalIntent | null {
  const tab = tabSessionId.trim();
  if (!tab) return null;
  return intentByTab.get(tab) ?? null;
}

/** 派发失败时丢弃意图，避免下一次普通消息意外变成目标回合。 */
export function clearCodexGoalIntent(tabSessionId: string): void {
  const tab = tabSessionId.trim();
  if (tab) intentByTab.delete(tab);
}

/** 会话关闭/裁剪时丢弃未消费的目标意图，避免历史 tab id 常驻。 */
export function pruneCodexGoalIntentSessions(liveSessionIds: ReadonlySet<string>): boolean {
  let changed = false;
  for (const key of intentByTab.keys()) {
    if (liveSessionIds.has(key)) continue;
    intentByTab.delete(key);
    changed = true;
  }
  return changed;
}

export function clearCodexGoalIntentForTests(): void {
  intentByTab.clear();
}
