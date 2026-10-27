import { describe, expect, it } from "bun:test";
import { buildSessionLinkPipeline } from "./sessionLinkPipeline";
import { modelInputSections } from "./sessionModelInputs";
import { filterSessionLinkRecords } from "./sessionLinkFilters";
import { buildSessionLinkExportBundle, stripSessionLinkDetailsForMetadataExport } from "./sessionLinkExport";
import type { ClaudeLlmProxyRecord } from "../services/claudeLlmProxy";

const request = { model: "model-a", system: [{ type: "text", text: "system instruction" }],
  messages: [{ role: "user", content: "user question" }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "tool output" }] }],
  tools: [{ name: "lookup", input_schema: { type: "object" } }], max_tokens: 4096, temperature: 0.2 };
const proxy: ClaudeLlmProxyRecord = { id: "p1", timestampMs: 200, method: "POST", path: "/v1/messages", upstreamUrl: "https://example.test", upstream: "test", requestBodyPreview: JSON.stringify(request), responseBodyPreview: "response", requestBytes: 100, responseBytes: 8, durationMs: 10, isStreaming: true, requestTruncated: false, responseTruncated: false, statusCode: 200 };
const user = { id: 1, role: "user" as const, content: "hi", parts: [], timestamp: 100 };

describe("explicit model input records", () => {
  it("extracts the captured body into first-class input with system, messages, tools and parameters", () => {
    const { records } = buildSessionLinkPipeline({ messages: [user], llmProxyRecords: [proxy] });
    const inputs = filterSessionLinkRecords(records, "model_input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.inputScope).toBe("model_request");
    expect(inputs[0]!.payload).toEqual(request);
    expect(inputs[0]!.httpTraceId).toBe("p1");
    expect(modelInputSections(inputs[0]!).map(section => section.key)).toEqual(["instructions", "messages", "tools", "parameters"]);
    expect(JSON.stringify(modelInputSections(inputs[0]!))).toContain("tool output");
    expect(records.filter(record => record.layer === "input")).toHaveLength(1);
    expect(records.filter(record => record.layer === "http")).toHaveLength(1);
  });

  it("shows missing capture with known user input instead of fabricating provider request contents", () => {
    const { records } = buildSessionLinkPipeline({ messages: [user] });
    const input = filterSessionLinkRecords(records, "model_input")[0]!;
    expect(input.inputScope).toBe("visible_context");
    expect(input.observed).toBe(false);
    expect(input.detail).toBe("hi");
    expect(JSON.stringify(input.payload)).toContain("未捕获");
    expect(input.payload).not.toHaveProperty("system");
    expect(input.payload).not.toHaveProperty("tools");
  });

  it("distinguishes Agent turn input and rollout context from actual model HTTP", () => {
    const lines = [
      JSON.stringify({ type: "wise_rpc", timestamp: 200, direction: "client_to_agent", message: { method: "turn/start", params: { threadId: "t1", input: [{ type: "text", text: "agent question" }], effort: "high" } } }),
      JSON.stringify({ type: "response_item", timestamp: 210, payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "developer context" }] } }),
      JSON.stringify({ type: "turn_context", timestamp: 220, payload: { model: "model-a", cwd: "/repo" } }),
    ];
    const { records } = buildSessionLinkPipeline({ messages: [user], jsonlLines: lines });
    const inputs = filterSessionLinkRecords(records, "model_input");
    expect(inputs.map(input => input.inputScope)).toEqual(["agent_request", "context_fragment", "context_fragment"]);
    expect(inputs.some(input => input.inputScope === "model_request")).toBe(false);
    expect(modelInputSections(inputs[0]!).find(section => section.key === "messages")?.text).toContain("agent question");
    expect(inputs.every(input => input.rawJsonlLine)).toBe(true);
  });

  it("preserves truncated request bytes and marks them visibly", () => {
    const raw = '{"model":"model-a","messages":[…';
    const { records } = buildSessionLinkPipeline({ messages: [], llmProxyRecords: [{ ...proxy, requestBodyPreview: raw, requestTruncated: true }] });
    const input = filterSessionLinkRecords(records, "model_input")[0]!;
    expect(input.inputTruncated).toBe(true);
    expect(input.detail).toBe(raw);
    expect(input.payload).toBe(raw);
    expect(input.summary).toContain("已截断");
  });

  it("exports model inputs with full body and strips body in metadata export", () => {
    const bundle = buildSessionLinkExportBundle({ messages: [user], llmProxyRecords: [proxy] });
    expect(bundle.records.find(record => record.layer === "model_input")?.payload).toEqual(request);
    expect(stripSessionLinkDetailsForMetadataExport(bundle).records.find(record => record.layer === "model_input")?.payload).toBeUndefined();
  });
});

it("shows native visible input as readable text while retaining the complete source payload", () => {
  const original = { timestamp: 123, ordinal: 189, type: "event_msg", payload: { type: "item_completed", thread_id: "original-thread-id", item: { type: "UserMessage", id: "original-item-id", content: [{ type: "text", text: "检查会话启动链路。" }] } } };
  const input = { id: "visible", timestampMs: 123, layer: "model_input" as const, kind: "model_input", turnIndex: 1, summary: "可见输入", observed: false, source: "jsonl" as const, inputScope: "visible_context" as const, payload: { userInput: original, captureStatus: "未捕获完整模型请求" } };
  const before = JSON.stringify(input.payload);
  const sections = modelInputSections(input);
  expect(sections).toHaveLength(1);
  expect(sections[0]!.text).toBe("检查会话启动链路。");
  expect(JSON.stringify(input.payload)).toBe(before);
  expect(JSON.stringify(input.payload)).toContain("original-thread-id");
});

it("keeps multimodal blocks, tool IDs and unknown provider fields in readable request sections", () => {
  const bundle = buildSessionLinkExportBundle({ messages: [], llmProxyRecords: [{ ...proxy, requestBodyPreview: JSON.stringify({ messages: [{ role: "tool", content: "found result", tool_call_id: "call-123" }, { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;demo" } }] }], captureStatus: "provider-extra-value" }) }] });
  const input = bundle.records.find(record => record.layer === "model_input")!;
  const text = JSON.stringify(modelInputSections(input));
  expect(text).toContain("found result");
  expect(text).toContain("call-123");
  expect(text).toContain("image_url");
  expect(text).toContain("provider-extra-value");
});

it("retains unknown visible input formats instead of guessing how to unwrap them", () => {
  const input = { id: "unknown", timestampMs: 1, layer: "model_input" as const, kind: "model_input", turnIndex: 1, summary: "input", observed: false, source: "memory" as const, inputScope: "visible_context" as const, payload: { userInput: { type: "future_protocol", payload: { important: "keep this field" } } } };
  expect(modelInputSections(input)[0]!.text).toContain("future_protocol");
  expect(modelInputSections(input)[0]!.text).toContain("keep this field");
});
