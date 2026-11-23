import { describe, expect, test } from "bun:test";
import {
  buildWiseCapabilityHubCatalog,
  filterWiseCapabilityHubItems,
} from "./wiseCapabilityHubCatalog";

describe("wiseCapabilityHubCatalog", () => {
  test("includes all core workbenches, channels, and dynamic entities", () => {
    const items = buildWiseCapabilityHubCatalog({
      hasActiveRepository: true,
      agents: [
        {
          id: "agent-alpha",
          name: "架构师 Alpha",
          description: "负责系统架构设计",
          scope: "global",
          status: "enabled",
          engineId: "claude",
          defaultMode: "execute",
          bindings: [],
        } as never,
      ],
      workflows: [
        {
          id: "wf-release",
          name: "发布验收流",
          description: "构建、测试并推送发布通告",
        } as never,
      ],
      workflowStatusById: { "wf-release": "published" },
      channels: {
        dingtalkConfigured: true,
        feishuConfigured: true,
        wecomConfigured: false,
        telegramConfigured: false,
        dingtalkRunning: true,
        genericWsRunning: false,
        webhookBaseUrl: "http://127.0.0.1:4399",
        configuredOutboundCount: 2,
        connectedGatewayCount: 1,
      },
    });

    expect(items.some((i) => i.id === "wb:bot")).toBe(true);
    expect(items.some((i) => i.id === "wb:workflows")).toBe(true);
    expect(items.some((i) => i.id === "ch:dingtalk" && i.badge === "网关已连接")).toBe(true);

    const alpha = items.find((i) => i.id === "agent:agent-alpha");
    expect(alpha?.primaryAction).toEqual({
      kind: "workbench",
      workbench: "bot",
      agentId: "agent-alpha",
    });

    const wf = items.find((i) => i.id === "workflow:wf-release");
    expect(wf?.secondaryAction).toEqual({
      kind: "workbench",
      workbench: "workflows",
      tab: "workflows",
      workflowId: "wf-release",
      action: "run",
    });
  });

  test("filters and ranks Chinese and English multi-token queries", () => {
    const items = buildWiseCapabilityHubCatalog({
      workflows: [{ id: "wf-1", name: "日报生成工作流" } as never],
      agents: [
        {
          id: "a-1",
          name: "前端审查官",
          scope: "repository",
          status: "enabled",
          engineId: "codex-rpc",
          defaultMode: "execute",
          bindings: [],
        } as never,
      ],
    });

    const feishuMatches = filterWiseCapabilityHubItems(items, "飞书");
    expect(feishuMatches[0]?.id).toBe("ch:feishu");

    const wfMatches = filterWiseCapabilityHubItems(items, "日报");
    expect(wfMatches[0]?.id).toBe("workflow:wf-1");

    const multiToken = filterWiseCapabilityHubItems(items, "codex 审查");
    expect(multiToken[0]?.id).toBe("agent:a-1");
  });
});
