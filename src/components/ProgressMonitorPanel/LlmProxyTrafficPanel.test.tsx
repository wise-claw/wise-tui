import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LlmProxyTrafficPanel } from "./LlmProxyTrafficPanel";

test("Codex proxy panel uses the selected environment and Provider instructions", () => {
  const html = renderToStaticMarkup(<LlmProxyTrafficPanel executionEngine="codex-rpc" />);
  expect(html).toContain("LLM 代理 · Codex");
  expect(html).toContain("沿用原有认证");
  expect(html).not.toContain("新建 Claude");
  expect(html).not.toContain("Claude 模型档案");
});

test("unsupported environments explain their own connection settings", () => {
  const html = renderToStaticMarkup(<LlmProxyTrafficPanel executionEngine="cursor" />);
  expect(html).toContain("LLM 代理 · Cursor");
  expect(html).toContain("Cursor 暂未接入 LLM 流量代理");
  expect(html).not.toContain("新建 Claude");
});
