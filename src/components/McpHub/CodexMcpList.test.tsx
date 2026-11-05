import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodexMcpList } from "./CodexMcpList";

describe("Codex MCP configuration status", () => {
  test("shows configured and disabled servers without claiming they are connected", () => {
    const html = renderToStaticMarkup(<CodexMcpList query="" error={null} servers={[
      { name: "wise-qwen3-tts", enabled: true },
      { name: "disabled-server", enabled: false },
    ]} />);
    expect(html).toContain("wise-qwen3-tts");
    expect(html).toContain("已配置");
    expect(html).toContain("已禁用");
    expect(html).toContain("实际连通状态");
    expect(html).not.toContain("已连通就绪");
  });
  test("distinguishes an unavailable list from an empty list", () => {
    const html = renderToStaticMarkup(<CodexMcpList query="" error="unavailable" servers={[]} />);
    expect(html).toContain("无法读取 Codex 配置");
  });
});
