import type { ClaudeSession } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";

export type EngineMetric = { outputTokens: number; elapsedMs: number; samples: number; updatedAt: number | null };
const empty = (): EngineMetric => ({ outputTokens: 0, elapsedMs: 0, samples: 0, updatedAt: null });
let snapshot: Partial<Record<SessionExecutionEngine, EngineMetric>> = {};
const turns = new Map<string, { engine: SessionExecutionEngine; messages: Map<string, number>; output: number; elapsed: number; explicitDuration: boolean; updatedAt: number }>();
const listeners = new Set<() => void>();
export const subscribeEngineMetrics = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getEngineMetrics = () => snapshot;

/** 仅使用引擎报告的输出 token，按回合去重；平均值为总输出 / 总回合耗时（包含工具等待）。 */
export function recordEngineUsage(session: ClaudeSession, engine: SessionExecutionEngine, raw: unknown, now = Date.now()): void {
  if (!raw || typeof raw !== "object") return;
  const data = raw as {
    type?: string; outputTokens?: unknown; duration_ms?: unknown;
    usage?: { output_tokens?: unknown };
    message?: { id?: string; usage?: { output_tokens?: unknown } };
  };
  if (data.type !== "result" && data.type !== "assistant" && data.type !== "wise_engine_metrics") return;
  const usage = data.usage ?? data.message?.usage;
  const tokens = data.type === "wise_engine_metrics" ? data.outputTokens : usage?.output_tokens;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return;
  const user = [...session.messages].reverse().find(message => message.role === "user");
  const duration = data.duration_ms;
  const elapsed = typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? duration : user?.timestamp && now > user.timestamp ? now - user.timestamp : 0;
  if (elapsed <= 0) return;
  const key = `${session.id}:${user?.id ?? user?.timestamp ?? session.createdAt}`;
  const turn = turns.get(key) ?? { engine, messages: new Map<string, number>(), output: 0, elapsed: 0, explicitDuration: false, updatedAt: now };
  if (data.type === "assistant") {
    if (!data.message?.id) return;
    turn.messages.set(String(data.message.id), tokens);
    turn.output = Math.max(turn.output, [...turn.messages.values()].reduce((sum, count) => sum + count, 0));
  } else {
    turn.output = Math.max(turn.output, tokens);
  }
  turn.elapsed = elapsed;
  turn.explicitDuration = typeof duration === "number" && Number.isFinite(duration) && duration > 0;
  turn.updatedAt = now;
  turns.set(key, turn);
  // 限制常驻内存；统计基于最近 200 个有真实用量的回合。
  if (turns.size > 200) turns.delete(turns.keys().next().value!);
  publishMetrics();
}

/** 最终完成时补齐工具等待与回合尾部耗时；若引擎给出 duration 则尊重其数值。 */
export function finalizeEngineUsage(session: ClaudeSession, now = Date.now()) {
  const user = [...session.messages].reverse().find(message => message.role === "user");
  const key = `${session.id}:${user?.id ?? user?.timestamp ?? session.createdAt}`;
  const turn = turns.get(key);
  if (!turn || turn.explicitDuration || !user?.timestamp || now <= user.timestamp) return;
  turn.elapsed = now - user.timestamp;
  turn.updatedAt = now;
  publishMetrics();
}

function publishMetrics() {
  const next: typeof snapshot = {};
  for (const item of turns.values()) {
    const value = next[item.engine] ??= empty();
    value.outputTokens += item.output;
    value.elapsedMs += item.elapsed;
    value.samples++;
    value.updatedAt = Math.max(value.updatedAt ?? 0, item.updatedAt);
  }
  snapshot = next;
  listeners.forEach(listener => listener());
}

export function resetEngineMetricsForTests() { turns.clear(); snapshot = {}; }
