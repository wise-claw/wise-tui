import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("../../services/agentRegistry", () => ({
  checkAllBuiltinAgentUpdates: mock(async () => []),
  deleteCustomAgent: mock(async () => undefined),
  installBuiltinAgent: mock(async () => []),
  updateBuiltinAgent: mock(async () => []),
  uninstallBuiltinAgent: mock(async () => []),
  listAgents: mock(async () => []),
  refreshAgents: mock(async () => []),
  saveCustomAgent: mock(async () => ({
    id: "custom:test",
    name: "Test Agent",
    kind: "custom",
    available: true,
    backend: "custom",
    command: "test-agent",
    args: [],
    env: {},
    detectedAt: "2026-05-17T00:00:00.000Z",
  })),
  testCustomAgent: mock(async () => ({ ok: true, resolvedPath: "/usr/local/bin/test-agent" })),
}));

describe("AgentRegistrySection", () => {
  test("renders the agent registry list", async () => {
    const { AgentRegistrySection } = await import("./AgentRegistrySection");
    const html = renderToStaticMarkup(<AgentRegistrySection />);

    expect(html).not.toContain("新增预留入口");
    expect(html).not.toContain("新增入口");
    expect(html).toContain("重新探测");
    expect(html).toContain("可派发");
    expect(html).toContain("远程 Agent 需要接入执行协议");
    expect(html).toContain("暂未探测到 Claude Code 运行入口");
  });
});
