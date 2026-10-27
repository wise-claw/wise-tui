import { describe, expect, it } from "bun:test";
import type { ClaudeMessage } from "../types";
import type { ClaudeLlmProxyRecord } from "../services/claudeLlmProxy";
import { buildSessionLinkPipeline } from "./sessionLinkPipeline";
import { buildSessionLinkExportBundle, stripSessionLinkDetailsForMetadataExport } from "./sessionLinkExport";
import { filterSessionLinkRecords } from "./sessionLinkFilters";
import { parseSessionTraceJsonl } from "./sessionTraceJsonl";

const row = (type: string, timestamp: number, content: unknown[], extra = {}) => JSON.stringify({ type, timestamp, message: { role: type, content, model: "test-model", usage: { input_tokens: 123 } }, ...extra });

describe("full session trace evidence", () => {
  it("keeps long text, mixed user blocks, tool arguments/results, usage and exact source lines", () => {
    const long = "完整正文中文\n".repeat(5000);
    const lines = [
      row("user", 100, [{ type: "text", text: "inspect" }, { type: "image", source: { path: "/image.png" } }]),
      row("assistant", 200, [{ type: "text", text: long }, { type: "tool_use", id: "call-a", name: "mcp__server__query", input: { query: long } }]),
      row("user", 300, [{ type: "text", text: "继续" }, { type: "tool_result", tool_use_id: "call-a", content: [{ type: "text", text: long }, { type: "image", data: "ref" }], is_error: true }]),
    ];
    const { records } = buildSessionLinkPipeline({ messages: [], jsonlLines: lines });
    expect(records.filter(r => r.layer === "input")).toHaveLength(2);
    expect(records.find(r => r.kind === "assistant_text")?.detail).toBe(long);
    const call = records.find(r => r.kind === "mcp")!;
    expect(call.layer).toBe("mcp");
    expect(call.toolUseId).toBe("call-a");
    expect(call.detail).toContain(long.split("\n")[0]!);
    expect(call.rawJsonlLine).toBe(lines[1]);
    expect(call.refs?.jsonlLineNo).toBe(2);
    expect(call.payload).toEqual(JSON.parse(lines[1]!));
    const result = records.find(r => r.kind === "tool_result")!;
    expect(result.detail).toContain(long);
    expect(result.detail).toContain('"image"');
    expect(filterSessionLinkRecords(records, "error")).toContain(result);
  });

  it("separates available skills, MCP connections and actual Skill loads", () => {
    const lines = [JSON.stringify({ type: "system", subtype: "init", timestamp: 1, skills: ["pdf"], mcp_servers: [{ name: "db", status: "connected" }] }), row("assistant", 2, [{ type: "tool_use", id: "skill-1", name: "Read", input: { file_path: "/skills/pdf/SKILL.md" } }])];
    const { records } = buildSessionLinkPipeline({ messages: [], jsonlLines: lines });
    const skills = filterSessionLinkRecords(records, "skill");
    expect(skills).toHaveLength(2);
    expect(skills[0]!.summary).toContain("可用");
    expect(skills[1]!.toolUseId).toBe("skill-1");
    expect(filterSessionLinkRecords(records, "mcp")[0]!.status).toBe("connected");
  });

  it("retains unknown rows, invalid rows and missing timestamps deterministically", () => {
    const lines = [JSON.stringify({ type: "system", timestamp: 123, subtype: "future", extra: { a: 1 } }), '{"partial":', JSON.stringify({ type: "result", usage: { total: 2 } })];
    const a = parseSessionTraceJsonl(lines);
    expect(a.map(e => e.timestamp)).toEqual([123, 123, 123]);
    expect(a.map(e => e.rawJsonlLine)).toEqual(lines);
    expect(a[1]!.status).toBe("error");
    expect(parseSessionTraceJsonl(lines)).toEqual(a);
  });

  it("deduplicates disk versus memory tools while keeping live output", () => {
    const messages: ClaudeMessage[] = [{ id: 1, role: "assistant", timestamp: 100, content: "", parts: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "pwd" }, output: "live result", status: "completed" }] }];
    const lines = [row("assistant", 100, [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "pwd" } }])];
    const records = buildSessionLinkPipeline({ messages, jsonlLines: lines }).records;
    expect(records.filter(r => r.toolUseId === "call-1")).toHaveLength(1);
    expect(records[0]!.detail).toContain("live result");
    expect(records[0]!.rawJsonlLine).toBe(lines[0]);
  });

  it("keeps tool source order when several calls share the same timestamp", () => {
    const lines = [row("assistant", 100, Array.from({ length: 12 }, (_, i) => ({ type: "tool_use", id: `c${i}`, name: "Read", input: { path: String(i) } })))];
    const records = buildSessionLinkPipeline({ messages: [], jsonlLines: lines }).records;
    expect(records.map(r => r.toolUseId)).toEqual(Array.from({ length: 12 }, (_, i) => `c${i}`));
  });

  it("shows native Codex model context and full tool result alongside raw RPC", () => {
    const lines = [
      JSON.stringify({ type: "session_meta", timestamp: 100, payload: { base_instructions: "base instructions" } }),
      JSON.stringify({ type: "event_msg", timestamp: 101, payload: { type: "user_message", message: "hi" } }),
      JSON.stringify({ type: "response_item", timestamp: 102, payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "developer context" }] } }),
      JSON.stringify({ type: "response_item", timestamp: 103, payload: { type: "function_call", call_id: "c1", name: "mcp__db__query", arguments: '{"query":"all"}' } }),
      JSON.stringify({ type: "response_item", timestamp: 104, payload: { type: "function_call_output", call_id: "c1", output: "all rows" } }),
      JSON.stringify({ type: "wise_rpc", timestamp: 105, direction: "agent_to_client", message: { method: "item/completed", params: { item: { type: "mcpToolCall", server: "db", tool: "query", status: "completed" } } } }),
      JSON.stringify({ type: "wise_trace_gap", timestamp: 106, droppedFrames: 3 }),
    ];
    const { records } = buildSessionLinkPipeline({ messages: [], jsonlLines: lines });
    expect(records.filter(r => r.layer === "input")).toHaveLength(1);
    expect(filterSessionLinkRecords(records, "model").some(r => r.detail === "developer context")).toBe(true);
    expect(records.find(r => r.kind === "tool_result")?.detail).toBe("all rows");
    expect(filterSessionLinkRecords(records, "mcp")).toHaveLength(3);
    expect(filterSessionLinkRecords(records, "error")).toHaveLength(1);
    expect(new Set(records.map(r => r.rawJsonlLine)).size).toBe(lines.length);
  });

  it("exports complete source snapshots and removes payloads from metadata export", () => {
    const lines = [row("assistant", 100, [{ type: "text", text: "secret full payload" }])];
    const bundle = buildSessionLinkExportBundle({ messages: [], jsonlLines: lines });
    expect(bundle.rawSources?.jsonlLines).toEqual(lines);
    expect(bundle.records[0]!.payload).toBeDefined();
    const metadata = stripSessionLinkDetailsForMetadataExport(bundle);
    expect(metadata.rawSources).toBeUndefined();
    expect(metadata.records[0]!.payload).toBeUndefined();
    expect(metadata.records[0]!.rawJsonlLine).toBeUndefined();
    expect(metadata.records[0]!.detail).toBeUndefined();
  });

  it("does not lose HTTP records without a matching inferred request", () => {
    const proxy: ClaudeLlmProxyRecord = { id: "p1", timestampMs: 123, method: "POST", path: "/v1/messages", upstreamUrl: "https://example.test", upstream: "test", requestBodyPreview: "request", responseBodyPreview: "response", requestBytes: 7, responseBytes: 8, durationMs: 10, isStreaming: true, requestTruncated: false, responseTruncated: true, statusCode: 200 };
    const { records } = buildSessionLinkPipeline({ messages: [], llmProxyRecords: [proxy] });
    const http = records.filter(record => record.layer === "http");
    expect(http).toHaveLength(1);
    expect(http[0]!.payload).toEqual(proxy);
    expect(http[0]!.detail).toContain("[body truncated]");
    expect(records.find(record => record.layer === "model_input")?.detail).toBe("request");
  });
});

it("anchors untimed initialization to the transcript without inventing current time", () => {
  const events = parseSessionTraceJsonl([JSON.stringify({ type: "system", subtype: "init" }), row("user", 1700000000000, [{ type: "text", text: "hi" }])]);
  expect(events[0]!.timestamp).toBe(1700000000000);
  expect(events[0]!.timestampEstimated).toBe(true);
  expect(events[1]!.timestampEstimated).toBe(false);
});

it("keeps subagent drilldown when its disk tool call replaces memory", () => {
  const part = { type: "tool_use" as const, id: "sub-1", name: "Task", input: { description: "review" }, status: "completed" as const };
  const messages: ClaudeMessage[] = [{ id: 7, role: "assistant", timestamp: 100, content: "", parts: [part] }];
  const { events } = buildSessionLinkPipeline({ messages, jsonlLines: [row("assistant", 100, [part])] });
  expect(events.find(event => event.kind === "subagent")?.drilldown?.toolPart.id).toBe("sub-1");
});

it("recognizes Codex server:tool names and retains original item-completed user turns", () => {
  const lines = [JSON.stringify({ type: "event_msg", timestamp: 100, payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "check" }] } } }), row("assistant", 200, [{ type: "tool_use", id: "mcp-1", name: "docs:search", input: { q: "api" } }])];
  const { records } = buildSessionLinkPipeline({ messages: [], jsonlLines: lines });
  expect(records.filter(record => record.layer === "input")).toHaveLength(1);
  expect(filterSessionLinkRecords(records, "mcp")).toHaveLength(1);
});

it("identifies explicit shell reads of SKILL.md without treating a mention as a load", () => {
  const lines = [row("assistant", 100, [
    { type: "tool_use", id: "load", name: "exec_command", input: { cmd: "cat '/skills/pdf/SKILL.md'" } },
    { type: "tool_use", id: "mention", name: "Bash", input: { command: "echo /skills/pdf/SKILL.md" } },
  ])];
  const { records } = buildSessionLinkPipeline({ messages: [], jsonlLines: lines });
  expect(filterSessionLinkRecords(records, "skill").map(record => record.toolUseId)).toEqual(["load"]);
});
