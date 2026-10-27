import { describe, expect, test } from "bun:test";
import type { ClaudeLlmProxyRecord } from "../services/claudeLlmProxy";
import {
  filterLlmProxyRecordsByPanelQuery,
  isLlmProxyMessagesPath,
  isLlmProxyModelRequestPath,
  parseUsageFromLlmProxyRecord,
  parseModelFromLlmProxyRequest,
  summarizeLlmProxyRecords,
} from "./llmProxyRecordMeta";

function record(partial: Partial<ClaudeLlmProxyRecord>): ClaudeLlmProxyRecord {
  return {
    id: "1",
    timestampMs: 0,
    method: "POST",
    path: "/v1/messages?beta=true",
    upstreamUrl: "https://example.com/v1/messages",
    statusCode: 200,
    requestBodyPreview: '{"model":"claude-sonnet-4-8","stream":true}',
    responseBodyPreview: '{"usage":{"input_tokens":100,"output_tokens":20}}',
    requestBytes: 100,
    responseBytes: 50,
    durationMs: 1200,
    rttMs: 350,
    ttftMs: 400,
    isStreaming: true,
    requestTruncated: false,
    responseTruncated: false,
    upstream: "https://example.com",
    ...partial,
  };
}

describe("llmProxyRecordMeta", () => {
  test("isLlmProxyMessagesPath", () => {
    expect(isLlmProxyMessagesPath("/v1/messages?beta=true")).toBe(true);
    expect(isLlmProxyMessagesPath("/stream-json/result")).toBe(false);
  });

  test("parseModelFromLlmProxyRequest", () => {
    expect(parseModelFromLlmProxyRequest('{"model":"kimi-k2.5"}')).toBe("kimi-k2.5");
    expect(parseModelFromLlmProxyRequest('{"model":"doubao')).toBe("doubao");
  });

  test("summarizeLlmProxyRecords aggregates tokens and latency", () => {
    const summary = summarizeLlmProxyRecords([
      record({ id: "a" }),
      record({ id: "b", durationMs: 800, isStreaming: false, ttftMs: 800 }),
    ]);
    expect(summary.total).toBe(2);
    expect(summary.messagesCount).toBe(2);
    expect(summary.totalInputTokens).toBe(200);
    expect(summary.totalOutputTokens).toBe(40);
    expect(summary.avgDurationMs).toBe(1000);
    expect(summary.avgRttMs).toBe(350);
    expect(summary.avgTtftMs).toBe(400);
  });

  test("filterLlmProxyRecordsByPanelQuery", () => {
    const rows = [
      record({ id: "msg", path: "/v1/messages?beta=true" }),
      record({ id: "err", path: "/v1/complete", statusCode: 502 }),
      record({ id: "other", path: "/v1/models" }),
    ];
    expect(filterLlmProxyRecordsByPanelQuery(rows, { kind: "messages" }).map((r) => r.id)).toEqual([
      "msg",
    ]);
    expect(filterLlmProxyRecordsByPanelQuery(rows, { kind: "errors" }).map((r) => r.id)).toEqual([
      "err",
    ]);
    expect(
      filterLlmProxyRecordsByPanelQuery(rows, { query: "kimi-k2.5" }).length,
    ).toBe(0);
    expect(
      filterLlmProxyRecordsByPanelQuery(rows, { query: "sonnet" }).length,
    ).toBe(3);
  });

  test("searches captured request and response text and filters streaming and truncated records", () => {
    const rows = [record({ id: "one", requestBodyPreview: '{"prompt":"Find Widget"}' }), record({ id: "two", isStreaming: false, responseTruncated: true, responseBodyPreview: "Rate Limit" })];
    expect(filterLlmProxyRecordsByPanelQuery(rows, { query: "widget" }).map((r) => r.id)).toEqual(["one"]);
    expect(filterLlmProxyRecordsByPanelQuery(rows, { query: "rate limit" }).map((r) => r.id)).toEqual(["two"]);
    expect(filterLlmProxyRecordsByPanelQuery(rows, { kind: "streaming" }).map((r) => r.id)).toEqual(["one"]);
    expect(filterLlmProxyRecordsByPanelQuery(rows, { kind: "truncated" }).map((r) => r.id)).toEqual(["two"]);
  });

  test("does not count output log fallback records as HTTP failures", () => {
    const fallback = record({ path: "/stream-json/assistant", upstream: "stream-json", statusCode: null });
    expect(summarizeLlmProxyRecords([fallback]).errorCount).toBe(0);
    expect(filterLlmProxyRecordsByPanelQuery([fallback], { kind: "errors" })).toEqual([]);
  });
});


test("model request filters include Codex Responses and Chat Completions", () => {
  for (const path of ["/responses", "/v1/responses?stream=true", "/v1/chat/completions", "/v1/messages"]) {
    expect(isLlmProxyModelRequestPath(path)).toBe(true);
  }
  expect(isLlmProxyModelRequestPath("/stream-json/result")).toBe(false);
  const records = [record({ id: "codex", path: "/responses" }), record({ id: "claude" }), record({ id: "models", path: "/models" })];
  expect(filterLlmProxyRecordsByPanelQuery(records, { kind: "messages" }).map(r => r.id)).toEqual(["codex", "claude"]);
  expect(summarizeLlmProxyRecords(records).messagesCount).toBe(2);
});

test("Codex SSE usage includes cached input once", () => {
  const r = record({
    executionEngine: "codex",
    path: "/responses",
    responseBodyPreview: 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":20,"input_tokens_details":{"cached_tokens":40}}}}\n\n',
  });
  const usage = parseUsageFromLlmProxyRecord(r);
  expect(usage?.inputTokens).toBe(60);
  expect(usage?.cacheReadTokens).toBe(40);
  expect(summarizeLlmProxyRecords([r]).totalInputTokens).toBe(100);
});
