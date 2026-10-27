import { expect, test } from "bun:test";
import { formatTraceContent } from "./traceContentFormat";

test("decodes JSON text wrappers and escaped line breaks without losing extra fields", () => {
  const source = JSON.stringify({ text: "# 指令\n\n- 检查链路\n- 保留能力", cache_control: { type: "ephemeral" } });
  const content = formatTraceContent(source, "markdown");
  expect(content.kind).toBe("markdown");
  expect(content.text).toBe("# 指令\n\n- 检查链路\n- 保留能力");
  expect(content.metadata).toEqual({ cache_control: { type: "ephemeral" } });
  expect(source).toContain('\\n');
});

test("handles nested JSON encoding but preserves literal escapes in shell and raw modes", () => {
  const source = JSON.stringify(JSON.stringify({ text: "## Title\n\n正文" }));
  expect(formatTraceContent(source).text).toBe("## Title\n\n正文");
  const command = "printf '\\n'\nrg '\\w+' source.ts";
  expect(formatTraceContent(command, "bash").text).toBe(command);
  expect(formatTraceContent(source, "raw").text).toBe(source);
});

test("preserves structured objects and malformed or truncated source without repairing it", () => {
  const object = { text: "image metadata", type: "image", url: "local-reference" };
  expect(formatTraceContent(object).value).toEqual(object);
  const truncated = '{"instructions":"unfinished';
  expect(formatTraceContent(truncated, "json").text).toBe(truncated);
  expect(formatTraceContent(truncated, "json").kind).toBe("code");
});

test("recognizes patches and conservatively distinguishes text from markdown", () => {
  expect(formatTraceContent("*** Update File: src/a.ts\n-old\n+new").language).toBe("diff");
  expect(formatTraceContent("## Result\n\n**Done**").kind).toBe("markdown");
  expect(formatTraceContent("first log line\nsecond log line").kind).toBe("code");
});
