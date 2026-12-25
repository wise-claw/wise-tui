import type { ClaudeSession } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isToolOnlyUserMessage } from "../utils/claudeChatMessageDisplay";

export type EngineMetric = { outputTokens: number; elapsedMs: number; samples: number; updatedAt: number | null };
const empty = (): EngineMetric => ({ outputTokens: 0, elapsedMs: 0, samples: 0, updatedAt: null });
let snapshot: Partial<Record<SessionExecutionEngine, EngineMetric>> = {};
const turns = new Map<string, { engine: SessionExecutionEngine; messages: Map<string, number>; output: number; elapsed: number; explicitDuration: boolean; updatedAt: number }>();
const streamMessageIds = new Map<string, string>();
const listeners = new Set<() => void>();
export const subscribeEngineMetrics = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getEngineMetrics = () => snapshot;

function metricTurn(session: ClaudeSession): { key: string; startedAt: number | undefined } {
  if (session.turnTiming) return { key: `${session.id}:${session.turnTiming.startedAt}`, startedAt: session.turnTiming.startedAt };
  for (let index = session.messages.length - 1; index >= 0; index--) {
    const message = session.messages[index]!;
    if (message.role === "user" && !isToolOnlyUserMessage(message)) {
      return { key: `${session.id}:${message.id ?? message.timestamp}`, startedAt: message.timestamp };
    }
  }
  return { key: `${session.id}:${session.createdAt}`, startedAt: undefined };
}

/** 仅使用引擎报告的输出 token，按回合去重；平均值为总输出 / 总回合耗时（包含工具等待）。 */
export function recordEngineUsage(session: ClaudeSession, engine: SessionExecutionEngine, raw: unknown, now = Date.now()): void {
  if (!raw || typeof raw !== "object") return;
  let data = raw as {
    type?: string; outputTokens?: unknown; duration_ms?: unknown;
    usage?: { output_tokens?: unknown };
    message?: { id?: string; usage?: { output_tokens?: unknown } };
    event?: { type?: string; message?: { id?: string }; usage?: { output_tokens?: unknown } };
  };
  if (data.type !== "result" && data.type !== "assistant" && data.type !== "wise_engine_metrics" && data.type !== "stream_event") return;
  const { key, startedAt } = metricTurn(session);
  // Claude stream-json 在每次模型响应的 message_delta 中报告真实用量，
  // 早于工具执行和整轮 result；用 message_start 的 id 与后续 assistant 快照去重。
  if (data.type === "stream_event") {
    if (data.event?.type === "message_start" && data.event.message?.id) {
      streamMessageIds.set(key, data.event.message.id);
      if (streamMessageIds.size > 200) streamMessageIds.delete(streamMessageIds.keys().next().value!);
      return;
    }
    if (data.event?.type !== "message_delta") return;
    data = { type: "assistant", message: { id: streamMessageIds.get(key), usage: data.event.usage } };
  }
  if (data.type !== "result" && data.type !== "assistant" && data.type !== "wise_engine_metrics") return;
  const usage = data.usage ?? data.message?.usage;
  const tokens = data.type === "wise_engine_metrics" ? data.outputTokens : usage?.output_tokens;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return;
  const duration = data.duration_ms;
  const elapsed = typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? duration : startedAt != null && now > startedAt ? now - startedAt : 0;
  if (elapsed <= 0) return;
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
  const { key, startedAt } = metricTurn(session);
  const turn = turns.get(key);
  if (!turn || turn.explicitDuration || startedAt == null || now <= startedAt) return;
  turn.elapsed = now - startedAt;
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

export function resetEngineMetricsForTests() { turns.clear(); streamMessageIds.clear(); snapshot = {}; liveSnapshot = {}; liveSamples.clear(); }

/** 最近 3 秒可见流式文本的估算速率；各会话独立，避免并发会话互相覆盖。 */
export type LiveRate = { tokensPerSecond: number; updatedAt: number };
let liveSnapshot: Record<string, LiveRate> = {};
const liveSamples = new Map<string, Array<{ at: number; bytes: number }>>();
const liveRateSessionListeners = new Map<string, Set<() => void>>();

/** 按 sessionId 订阅单会话实时速率，避免多屏场景下任一会话流式每 250ms 重渲染所有状态栏。 */
export function subscribeLiveEngineRate(sessionId: string, listener: () => void): () => void {
  let set = liveRateSessionListeners.get(sessionId);
  if (!set) {
    set = new Set();
    liveRateSessionListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) {
      liveRateSessionListeners.delete(sessionId);
    }
  };
}

export function getLiveEngineRate(sessionId: string): LiveRate | undefined {
  return liveSnapshot[sessionId];
}
/** 与 TextEncoder.encode().length 一致但不分配字节缓冲：流式每 token 都会调用。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) { bytes += 1; continue; }
    if (code < 0x800) { bytes += 2; continue; }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; continue; }
    }
    bytes += 3;
  }
  return bytes;
}
export const getLiveEngineRates = () => liveSnapshot;

type StreamDeltaPayload = { type?: string; text?: string; thinking?: string; partial_json?: string };

/** 取模型增量文本：正文、思考与工具参数都算模型输出，保证流式停在中间阶段也能显示速率。 */
function liveDeltaText(delta: StreamDeltaPayload | undefined): string {
  if (!delta) return "";
  if (delta.type === "text_delta") return delta.text ?? "";
  if (delta.type === "thinking_delta") return delta.thinking ?? "";
  if (delta.type === "input_json_delta") return delta.partial_json ?? "";
  return "";
}

export function recordLiveEngineOutput(sessionId: string, raw: unknown, now = Date.now()): void {
  if (!raw || typeof raw !== "object") return;
  const data = raw as {
    type?: string;
    delta?: StreamDeltaPayload;
    event?: { type?: string; delta?: StreamDeltaPayload };
    message?: { content?: Array<{ type?: string; text?: string; thinking?: string; stream_id?: string }> };
  };
  let text = "";
  if (data.type === "stream_event" && data.event?.type === "content_block_delta") {
    text = liveDeltaText(data.event.delta);
  } else if (data.type === "content_block_delta") {
    text = liveDeltaText(data.delta);
  } else if (data.type === "assistant" && Array.isArray(data.message?.content)) {
    text = data.message.content
      .filter(block => block.stream_id && (block.type === "text" || block.type === "thinking"))
      .map(block => (block.type === "thinking" ? block.thinking : block.text) ?? "")
      .join("");
  }
  if (!text) return;
  const samples = liveSamples.get(sessionId) ?? [];
  samples.push({ at: now, bytes: utf8ByteLength(text) });
  while (samples.length > 1 && samples[0]!.at < now - 3000) samples.shift();
  liveSamples.set(sessionId, samples);
  if (liveSamples.size > 200) {
    liveSamples.delete(liveSamples.keys().next().value!);
  }
  const previous = liveSnapshot[sessionId];
  if (previous && now - previous.updatedAt < 250) return;
  const elapsed = Math.max(1000, now - samples[0]!.at);
  const bytes = samples.reduce((sum, sample) => sum + sample.bytes, 0);
  liveSnapshot = { ...liveSnapshot, [sessionId]: { tokensPerSecond: bytes / 4 * 1000 / elapsed, updatedAt: now } };
  // 保留回显值后会话条目不再随完成删除，限制常驻内存：淘汰最久未更新的会话。
  const ids = Object.keys(liveSnapshot);
  if (ids.length > 200) {
    let oldest = ids[0]!;
    for (const id of ids) if (liveSnapshot[id]!.updatedAt < liveSnapshot[oldest]!.updatedAt) oldest = id;
    const next = { ...liveSnapshot };
    delete next[oldest];
    liveSnapshot = next;
  }
  const sessionListeners = liveRateSessionListeners.get(sessionId);
  if (sessionListeners) {
    sessionListeners.forEach((listener) => listener());
  }
  listeners.forEach(listener => listener());
}

/** 回合结束只清空采样窗口，保留最近一次实测速率供状态栏回显。 */
export function clearLiveEngineRate(sessionId: string): void {
  liveSamples.delete(sessionId);
}

export function pruneExecutionEngineMetricsSessions(liveSessionIds: ReadonlySet<string>): boolean {
  let changed = false;
  for (const sessionId of [...liveSamples.keys()]) {
    if (!liveSessionIds.has(sessionId)) {
      liveSamples.delete(sessionId);
      changed = true;
    }
  }
  return changed;
}
