import { describe, expect, test } from "bun:test";
import { App } from "antd";
import { renderToStaticMarkup } from "react-dom/server";
import type { CollabAgentSummary } from "../../types/collaboration";
import { A2aHubSection } from "./A2aHubSection";

describe("A2aHubSection", () => {
  test("renders local A2A server control, Wise local A2A nodes, external directory, and task ledger in Chinese", () => {
    const html = renderToStaticMarkup(
      <App>
        <A2aHubSection localAgents={[]} />
      </App>,
    );

    expect(html).toContain("本地 A2A 服务端");
    expect(html).toContain("JSON-RPC 2.0 + HTTP/REST + SSE");
    expect(html).toContain("Push Webhook");
    expect(html).toContain("查看 Agent Card");
    expect(html).toContain("服务设置");
    expect(html).toContain("启动服务");
    expect(html).toContain("Wise 本地智能体 A2A 节点");
    expect(html).toContain("外部 A2A 智能体目录");
    expect(html).toContain("发现并添加外部智能体");
    expect(html).toContain("A2A 协作任务记录");
  });

  test("renders Wise-created global and repository agents as interconnected A2A nodes", () => {
    const localAgents: CollabAgentSummary[] = [
      {
        id: "agent-arch",
        scope: "global",
        name: "架构评审官",
        status: "enabled",
        activeRevision: 1,
        description: "负责跨仓库架构设计评审",
        avatarColor: "#1677ff",
        assistantId: null,
        defaultOwnerProjectId: null,
        hasUnpublishedChanges: false,
        engineId: "claude",
        defaultMode: "execute",
        updatedAt: 1700000000000,
        bindings: [],
      },
      {
        id: "agent-repo-qa",
        scope: "repository",
        name: "回归测试工程师",
        status: "enabled",
        activeRevision: 2,
        description: "负责当前绑定仓库自动化验收",
        avatarColor: "#13c2c2",
        assistantId: null,
        defaultOwnerProjectId: "proj-1",
        hasUnpublishedChanges: false,
        engineId: "claude",
        defaultMode: "execute",
        updatedAt: 1700000001000,
        bindings: [],
      },
    ];

    const html = renderToStaticMarkup(
      <App>
        <A2aHubSection localAgents={localAgents} />
      </App>,
    );

    expect(html).toContain("架构评审官");
    expect(html).toContain("回归测试工程师");
    expect(html).toContain("A2A 已联通");
    expect(html).toContain("全局智能体");
    expect(html).toContain("仓库智能体");
    expect(html).toContain("http://127.0.0.1:9321/a2a/agents/agent-arch");
    expect(html).toContain("http://127.0.0.1:9321/a2a/agents/agent-repo-qa");
    expect(html).toContain("A2A 交互调用");
  });
});
