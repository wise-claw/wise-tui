import { describe, expect, test } from "bun:test";
import { parseCapturedSse, parseLlmRequestBody } from "./llmProxyBodyAnalysis";

describe("LLM proxy captured body analysis", () => {
  test("parses complete request JSON without repairing truncated previews", () => {
    expect(parseLlmRequestBody('{"model":"test","messages":[{"role":"user","content":"hello"}]}')?.messages).toHaveLength(1);
    expect(parseLlmRequestBody('{"messages":[{"role":"user"')).toBeNull();
  });
  test("preserves event order, multiline data, and incomplete trailing frames", () => {
    const result = parseCapturedSse('event: message_start\r\ndata: {"type":"start"}\r\n\r\nevent: custom\ndata: hello\ndata: world\n\ndata: {"partial":');
    expect(result).toEqual({ events: [{ type: "message_start", data: { type: "start" } }, { type: "custom", data: "hello\nworld" }], incomplete: true });
    expect(parseCapturedSse('{"not":"sse"}')).toBeNull();
  });
});
