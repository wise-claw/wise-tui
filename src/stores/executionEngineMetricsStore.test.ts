import { beforeEach, expect, test } from "bun:test";
import { getEngineMetrics, recordEngineUsage, finalizeEngineUsage, resetEngineMetricsForTests } from "./executionEngineMetricsStore";
import type { ClaudeSession } from "../types";
beforeEach(resetEngineMetricsForTests);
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
