import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TraceContent } from "./TraceContent";

test("renders headings, lists, emphasis, tables and fenced code instead of JSON text escapes", () => {
  const source = JSON.stringify({ text: "## 执行规则\n\n**保留现有能力**\n\n- 检查配置\n- 验证结果\n\n|阶段|状态|\n|---|---|\n|启动|完成|\n\n```ts\nconst done = true;\n```" });
  const html = renderToStaticMarkup(<TraceContent value={source} mode="markdown" />);
  for (const fragment of ["<h2", "<strong>保留现有能力</strong>", "<ul>", "<li>检查配置</li>", "<table>", "hljs-keyword"]) expect(html).toContain(fragment);
  expect(html).not.toContain('&quot;text&quot;:');
});

test("shows structured scalar fields and collapsed arrays by tool name", () => {
  const html = renderToStaticMarkup(<TraceContent value={{ model: "example-model", max_tokens: 4096, stream: true, tools: [{ name: "lookup", input_schema: { type: "object" } }] }} />);
  expect(html).toContain("trace-json-fields");
  expect(html).toContain("example-model");
  expect(html).toContain("trace-json-scalar--number");
  expect(html).toContain("trace-json-scalar--boolean");
  expect(html).toContain("<details");
  const array = renderToStaticMarkup(<TraceContent value={[{ name: "lookup", input_schema: { type: "object" } }]} />);
  expect(array).toContain("lookup");
});

test("highlights command input and patch additions/removals", () => {
  const command = renderToStaticMarkup(<TraceContent value="echo hello" mode="bash" />);
  expect(command).toContain("Shell");
  const patch = renderToStaticMarkup(<TraceContent value={"@@ change\n-old\n+new"} mode="diff" />);
  expect(patch).toContain("trace-diff-add");
  expect(patch).toContain("trace-diff-remove");
});

test("keeps raw JSON verbatim and does not render source HTML as active elements", () => {
  const html = renderToStaticMarkup(<TraceContent value={'{"text":"# Hello\\n\\ncontent"}'} mode="raw" />);
  expect(html).toContain('\\n');
  expect(html).not.toContain("<h1");
  const malicious = renderToStaticMarkup(<TraceContent value={'# Heading\n\n<script>alert(1)</script>\n\n[click](javascript:alert(1))'} mode="markdown" />);
  expect(malicious).not.toContain("<script>");
  expect(malicious).not.toContain('href="javascript:');
});
