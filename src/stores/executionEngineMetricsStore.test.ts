import { beforeEach, expect, test } from "bun:test";
import { getEngineMetrics, recordEngineUsage, finalizeEngineUsage, resetEngineMetricsForTests, recordLiveEngineOutput, getLiveEngineRates, getLiveEngineRate, subscribeLiveEngineRate, clearLiveEngineRate, utf8ByteLength } from "./executionEngineMetricsStore";
import type { ClaudeSession } from "../types";
beforeEach(resetEngineMetricsForTests);

test("utf8ByteLength 与 TextEncoder 字节数一致（含代理对与孤立代理）", () => {
  const encoder = new TextEncoder();
  const samples = ["", "abc", "中文标题", "😀🚀", "a😀b中c", "\uD800", "\uDC00", "x\uD800y", "é", "\u07FF", "\uFFFF"];
  for (const text of samples) {
    expect(utf8ByteLength(text)).toBe(encoder.encode(text).length);
  }
});
const session = (id = "one"): ClaudeSession => ({ id, messages: [{ id: 1, role: "user", content: "hi", parts: [], timestamp: 1000 }] } as ClaudeSession);
test("真实输出用量按回合去重，重复结果不会重复累计", () => {
  const result = { type: "result", duration_ms: 2000, usage: { output_tokens: 100 } };
  recordEngineUsage(session(), "claude", result, 3000);
  recordEngineUsage(session(), "claude", result, 3000);
  expect(getEngineMetrics().claude).toEqual({ outputTokens: 100, elapsedMs: 2000, samples: 1, updatedAt: 3000 });
});
test("平均速率使用总 token / 总耗时，而非速率的算术平均", () => {
  recordEngineUsage(session(), "cursor", { type: "result", duration_ms: 1000, usage: { output_tokens: 100 } }, 2000);
  recordEngineUsage(session("two"), "cursor", { type: "result", duration_ms: 9000, usage: { output_tokens: 100 } }, 10000);
  expect(getEngineMetrics().cursor!.outputTokens * 1000 / getEngineMetrics().cursor!.elapsedMs).toBe(20);
});
test("Codex 独立元数据覆盖同轮快照，不按字符估算 token", () => {
  recordEngineUsage(session(), "codex-rpc", { type: "wise_engine_metrics", outputTokens: 30 }, 2000);
  recordEngineUsage(session(), "codex-rpc", { type: "wise_engine_metrics", outputTokens: 50 }, 3000);
  recordEngineUsage(session(), "opencode", { type: "assistant", message: { content: "任意长文本" } }, 3000);
  expect(getEngineMetrics()["codex-rpc"]?.outputTokens).toBe(50);
  expect(getEngineMetrics().opencode).toBeUndefined();
});

test("完成时计入末尾工具耗时，引擎提供的 duration 优先", () => {
  recordEngineUsage(session(), "codex-rpc", { type: "wise_engine_metrics", outputTokens: 100 }, 2000);
  finalizeEngineUsage(session(), 5000);
  expect(getEngineMetrics()["codex-rpc"]?.elapsedMs).toBe(4000);
  resetEngineMetricsForTests();
  recordEngineUsage(session(), "claude", { type: "result", duration_ms: 2000, usage: { output_tokens: 100 } }, 3000);
  finalizeEngineUsage(session(), 9000);
  expect(getEngineMetrics().claude?.elapsedMs).toBe(2000);
});

test("Codex 第三方模型与官方模型使用相同真实用量统计，不依赖账户额度", () => {
  for (const model of ["deepseek-v4-flash", "custom-provider/model", "gpt-5"]) {
    resetEngineMetricsForTests();
    const current = { ...session(), model, executionEngine: "codex-rpc" as const };
    recordEngineUsage(current, "codex-rpc", { type: "wise_engine_metrics", outputTokens: 120 }, 3000);
    expect(getEngineMetrics()["codex-rpc"]?.outputTokens).toBe(120);
    expect(getEngineMetrics()["codex-rpc"]?.elapsedMs).toBe(2000);
  }
});

test("每次模型请求返回用量即更新速率，无需等待工具或整轮完成，assistant 快照不重复累计", () => {
  const current = session();
  const event = (value: unknown) => ({ type: "stream_event", event: value });
  recordEngineUsage(current, "claude", event({ type: "message_start", message: { id: "request-1" } }), 1100);
  expect(getEngineMetrics().claude).toBeUndefined();
  recordEngineUsage(current, "claude", event({ type: "message_delta", usage: { output_tokens: 100 } }), 2000);
  expect(getEngineMetrics().claude).toEqual({ outputTokens: 100, elapsedMs: 1000, samples: 1, updatedAt: 2000 });
  recordEngineUsage(current, "claude", { type: "assistant", message: { id: "request-1", usage: { output_tokens: 100 } } }, 2000);
  expect(getEngineMetrics().claude?.outputTokens).toBe(100);
  recordEngineUsage(current, "claude", event({ type: "message_start", message: { id: "request-2" } }), 3000);
  recordEngineUsage(current, "claude", event({ type: "message_delta", usage: { output_tokens: 200 } }), 4000);
  expect(getEngineMetrics().claude).toEqual({ outputTokens: 300, elapsedMs: 3000, samples: 1, updatedAt: 4000 });
});

test("工具结果不成为新轮次，重新发送同一条消息按新的派发时间统计", () => {
  const current = { ...session(), turnTiming: { startedAt: 5000, completedAt: null } };
  current.messages.push({ id: "tool-result", role: "user", content: "", timestamp: 6000,
    parts: [{ type: "tool_result", tool_use_id: "call", content: "done" }] });
  recordEngineUsage(current, "codex", { type: "wise_engine_metrics", outputTokens: 100 }, 7000);
  expect(getEngineMetrics().codex?.elapsedMs).toBe(2000);
  finalizeEngineUsage(current, 8000);
  expect(getEngineMetrics().codex?.samples).toBe(1);
  expect(getEngineMetrics().codex?.elapsedMs).toBe(3000);
  const resend = { ...current, turnTiming: { startedAt: 10000, completedAt: null } };
  recordEngineUsage(resend, "codex", { type: "wise_engine_metrics", outputTokens: 50 }, 11000);
  expect(getEngineMetrics().codex?.samples).toBe(2);
  expect(getEngineMetrics().codex?.outputTokens).toBe(150);
});


test("实时速率按会话统计流式增量，完成后保留上次速率供回显", () => {
  const delta = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  recordLiveEngineOutput("live-a", delta("abcd"), 1000);
  recordLiveEngineOutput("live-a", delta("abcdefgh"), 2000);
  recordLiveEngineOutput("live-b", { type: "assistant", message: { content: [{ type: "text", text: "abcdefgh", stream_id: "item" }] } }, 2000);
  expect(getLiveEngineRates()["live-a"]?.tokensPerSecond).toBe(3);
  expect(getLiveEngineRates()["live-b"]?.tokensPerSecond).toBe(2);
  clearLiveEngineRate("live-a");
  expect(getLiveEngineRates()["live-a"]?.tokensPerSecond).toBe(3);
  clearLiveEngineRate("live-b");
  expect(getLiveEngineRates()["live-b"]?.tokensPerSecond).toBe(2);
  recordLiveEngineOutput("live-a", delta("ab"), 9000);
  expect(getLiveEngineRates()["live-a"]?.tokensPerSecond).toBe(0.5);
});

test("实时速率覆盖思考与工具参数增量，流式中间阶段也持续更新", () => {
  const thinking = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } } });
  const toolArgs = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: text } } });
  recordLiveEngineOutput("live-think", thinking("abcd"), 1000);
  expect(getLiveEngineRate("live-think")?.tokensPerSecond).toBe(1);
  recordLiveEngineOutput("live-think", toolArgs("efgh"), 2000);
  expect(getLiveEngineRate("live-think")?.tokensPerSecond).toBe(2);

  // ACP 思考增量块（带 stream_id）同样计入；无 stream_id 的整段快照不计入，避免重复累计。
  recordLiveEngineOutput("live-acp", { type: "assistant", message: { content: [{ type: "thinking", thinking: "思考内容", stream_id: "t1" }] } }, 2000);
  expect(getLiveEngineRate("live-acp")?.tokensPerSecond).toBeGreaterThan(0);
  recordLiveEngineOutput("live-snapshot", { type: "assistant", message: { content: [{ type: "thinking", thinking: "整段快照" }] } }, 2000);
  expect(getLiveEngineRate("live-snapshot")).toBeUndefined();
});

test("subscribeLiveEngineRate 仅通知目标会话订阅者，不打扰其他窗格", () => {
  const delta = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  let hitsA = 0;
  let hitsB = 0;
  const unsubA = subscribeLiveEngineRate("pane-a", () => { hitsA += 1; });
  const unsubB = subscribeLiveEngineRate("pane-b", () => { hitsB += 1; });
  try {
    recordLiveEngineOutput("pane-a", delta("abcdefgh"), 1000);
    expect(hitsA).toBe(1);
    expect(hitsB).toBe(0);
    expect(getLiveEngineRate("pane-a")?.tokensPerSecond).toBe(2);
    expect(getLiveEngineRate("pane-b")).toBeUndefined();

    recordLiveEngineOutput("pane-b", delta("abcd"), 1500);
    expect(hitsA).toBe(1);
    expect(hitsB).toBe(1);
  } finally {
    unsubA();
    unsubB();
  }
});
