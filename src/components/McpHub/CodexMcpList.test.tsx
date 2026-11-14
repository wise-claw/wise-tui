import { describe, expect, test } from "bun:test";
import { App as AntApp } from "antd";
import { renderToStaticMarkup } from "react-dom/server";
import { CodexMcpList, type CodexMcpSummary } from "./CodexMcpList";

const SERVERS: CodexMcpSummary[] = [
  {
    name: "searxng",
    enabled: true,
    transport: "stdio",
    command: "npx",
    args: ["-y", "mcp-searxng"],
    envKeys: ["SEARXNG_URL"],
    cwd: "/Users/sjl/Documents/github/wise-tui",
    startupTimeoutSec: 20,
    toolTimeoutSec: 120,
    authStatus: "unsupported",
  },
  {
    name: "codex_app",
    enabled: false,
    transport: "stdio",
    command: "/bin/sh",
    args: ["-c", "exec \"$@\""],
    envKeys: ["CODEX_APP_TOOLS_DEFERRED", "CODEX_CLI_PATH", "HOME", "PATH"],
    disabledReason: "plugin disabled",
  },
  { name: "node_repl", enabled: true },
];

function render(props: Partial<Parameters<typeof CodexMcpList>[0]> = {}) {
  return renderToStaticMarkup(
    <AntApp>
      <CodexMcpList query="" error={null} servers={SERVERS} {...props} />
    </AntApp>,
  );
}

describe("Codex MCP configuration status", () => {
  test("shows configured and disabled servers without claiming they are connected", () => {
    const html = render();
    expect(html).toContain("searxng");
    expect(html).toContain("codex_app");
    expect(html).toContain("已配置");
    expect(html).toContain("已启用");
    expect(html).toContain("已禁用");
    expect(html).toContain("实际连通状态");
    expect(html).not.toContain("已连通就绪");
  });

  test("surfaces the launch command, env keys and management actions", () => {
    const html = render();
    expect(html).toContain("npx -y mcp-searxng");
    expect(html).toContain("SEARXNG_URL");
    // 只展示键名与打码后的参数，绝不渲染环境变量值
    expect(html).not.toContain("http://localhost:8888");
    expect(html).toContain("复制命令");
    expect(html).toContain("详情");
    expect(html).toContain('aria-label="移除 searxng"');
    // 状态筛选与计数（3 条数据时出现）
    expect(html).toContain("全部 3");
    expect(html).toContain("启用 2");
    expect(html).toContain("禁用 1");
    expect(html).toContain("plugin disabled");
  });

  test("filters by name and by env key", () => {
    const byName = render({ query: "codex_app" });
    expect(byName).toContain("codex_app");
    expect(byName).not.toContain("mcp-searxng");

    const byEnvKey = render({ query: "searxng_url" });
    expect(byEnvKey).toContain("mcp-searxng");
    expect(byEnvKey).not.toContain("codex_app");
  });

  test("distinguishes an unavailable list from an empty list", () => {
    const html = render({ query: "", error: "unavailable", servers: [], onRefresh: () => undefined });
    expect(html).toContain("无法读取 Codex 配置");
    // antd 会在两字按钮里插入空格（“重 试”），这里断言 Alert 的操作区存在
    expect(html).toContain("ant-alert-actions");
  });

  test("offers a path to recommendations when nothing is configured", () => {
    const html = render({ query: "", servers: [], onGoRecommended: () => undefined });
    expect(html).toContain("暂无 Codex MCP 配置");
    expect(html).toContain("去推荐接入");
  });
});
