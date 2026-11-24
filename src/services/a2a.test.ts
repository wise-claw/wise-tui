import { describe, expect, test } from "bun:test";
import type { A2aPeerAgent } from "../types/a2a";
import {
  a2aAuthLabel,
  a2aTaskStateMeta,
  buildA2aIntegrationSnippets,
  buildGlobalA2aSessionPromptBlock,
  buildLocalAgentA2aTarget,
  extractTextFromA2aMessage,
  extractTextFromA2aParts,
  formatA2aDuration,
  formatA2aError,
  generateA2aSecretToken,
} from "./a2a";

describe("a2a service helpers", () => {
  test("maps all standard A2A task states to Chinese labels and terminal flags", () => {
    expect(a2aTaskStateMeta("submitted")).toEqual({
      label: "已提交",
      color: "default",
      terminal: false,
    });
    expect(a2aTaskStateMeta("working").terminal).toBe(false);
    expect(a2aTaskStateMeta("input-required").label).toBe("等待补充输入");
    expect(a2aTaskStateMeta("completed")).toEqual({
      label: "已完成",
      color: "success",
      terminal: true,
    });
    expect(a2aTaskStateMeta("canceled").terminal).toBe(true);
    expect(a2aTaskStateMeta("failed").color).toBe("error");
  });

  test("maps auth types and formats durations cleanly", () => {
    expect(a2aAuthLabel("none")).toBe("无鉴权");
    expect(a2aAuthLabel("bearer")).toBe("Bearer Token");
    expect(a2aAuthLabel("api_key")).toBe("API Key");
    expect(a2aAuthLabel("custom_header")).toBe("自定义请求头");

    expect(formatA2aDuration(null)).toBe("-");
    expect(formatA2aDuration(240)).toBe("240 ms");
    expect(formatA2aDuration(2500)).toBe("2.5 s");
    expect(formatA2aDuration(125_000)).toBe("2m 5s");
  });

  test("extracts text, JSON data, and file labels from A2A parts", () => {
    const out = extractTextFromA2aParts([
      { kind: "text", text: "第一段内容" },
      { kind: "data", data: { ok: true } },
      { kind: "file", file: { name: "report.pdf" } },
    ]);
    expect(out).toContain("第一段内容");
    expect(out).toContain('"ok": true');
    expect(out).toContain("[文件: report.pdf]");

    expect(
      extractTextFromA2aMessage({
        messageId: "m-1",
        role: "agent",
        parts: [{ kind: "text", text: "收到" }],
      }),
    ).toBe("收到");
  });

  test("builds cURL integration snippets for JSON-RPC, SSE, and HTTP+JSON REST", () => {
    const snippets = buildA2aIntegrationSnippets({
      cardUrl: "http://127.0.0.1:9321/.well-known/agent-card.json",
      rpcUrl: "http://127.0.0.1:9321/a2a",
      restUrl: "http://127.0.0.1:9321/v1",
      authMode: "bearer",
    });
    expect(snippets.discoverCurl).toContain("/.well-known/agent-card.json");
    expect(snippets.rpcSendCurl).toContain('"method": "message/send"');
    expect(snippets.rpcSendCurl).toContain("Authorization: Bearer <YOUR_TOKEN>");
    expect(snippets.rpcStreamCurl).toContain("Accept: text/event-stream");
    expect(snippets.restSendCurl).toContain("/v1/message:send");
  });

  test("builds local Wise agent A2A console target and global session prompt block", () => {
    const target = buildLocalAgentA2aTarget(
      { id: "bot-sec", name: "安全审计员", scope: "global" },
      "http://127.0.0.1:9321/",
    );
    expect(target).toEqual({
      id: "local:bot-sec",
      name: "安全审计员",
      endpointUrl: "http://127.0.0.1:9321/a2a/agents/bot-sec",
      cardUrl: "http://127.0.0.1:9321/a2a/agents/bot-sec/.well-known/agent-card.json",
      source: "local",
      scope: "global",
      streaming: true,
    });

    const mockCard = {
      protocolVersion: "0.3.0",
      name: "Mock Agent",
      description: "",
      url: "http://127.0.0.1:9321/a2a",
      version: "1.0.0",
      capabilities: {
        streaming: true,
        pushNotifications: true,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [],
    };

    const peers: A2aPeerAgent[] = [
      {
        id: "local:bot-sec",
        source: "local",
        localAgentId: "bot-sec",
        scope: "global",
        engineId: "claude",
        name: "安全审计员",
        description: "执行依赖漏洞与权限检查",
        endpointUrl: "http://127.0.0.1:9321/a2a/agents/bot-sec",
        cardUrl: "http://127.0.0.1:9321/a2a/agents/bot-sec/.well-known/agent-card.json",
        protocolVersion: "0.3.0",
        enabled: true,
        exposed: true,
        status: "online",
        streaming: true,
        skills: [
          {
            id: "audit",
            name: "代码安全审计",
            description: "扫描 CVE 与注入风险",
            tags: ["security"],
            examples: [],
          },
        ],
        agentCard: mockCard,
      },
      {
        id: "local:repo-fe",
        source: "local",
        localAgentId: "repo-fe",
        scope: "repository",
        engineId: "claude",
        name: "前端专家",
        description: "负责组件重构",
        endpointUrl: "http://127.0.0.1:9321/a2a/agents/repo-fe",
        cardUrl: "http://127.0.0.1:9321/a2a/agents/repo-fe/.well-known/agent-card.json",
        protocolVersion: "0.3.0",
        enabled: true,
        exposed: true,
        status: "online",
        streaming: true,
        skills: [],
        agentCard: mockCard,
      },
      {
        id: "remote-1",
        source: "remote",
        localAgentId: null,
        scope: "external",
        engineId: null,
        name: "External Research Agent",
        description: "外部检索节点",
        endpointUrl: "https://agent.example.com/a2a",
        cardUrl: "https://agent.example.com/.well-known/agent-card.json",
        protocolVersion: "0.3.0",
        enabled: true,
        exposed: true,
        status: "online",
        streaming: false,
        skills: [],
        agentCard: mockCard,
      },
    ];

    const prompt = buildGlobalA2aSessionPromptBlock(peers, "repo-fe");
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("Wise A2A 全局智能体网络");
    expect(prompt).toContain("安全审计员");
    expect(prompt).toContain("Wise全局智能体");
    expect(prompt).toContain("代码安全审计");
    expect(prompt).toContain("External Research Agent");
    expect(prompt).toContain("外部A2A智能体");
    expect(prompt).not.toContain("前端专家");
    expect(prompt).toContain("wise a2a send");

    expect(buildGlobalA2aSessionPromptBlock([], null)).toBeNull();
  });

  test("generates prefixed secret tokens and formats errors", () => {
    const tok = generateA2aSecretToken(16);
    expect(tok.startsWith("wise_a2a_")).toBe(true);
    expect(tok.length).toBeGreaterThan(20);
    expect(formatA2aError("网络超时")).toBe("网络超时");
    expect(formatA2aError({ message: "Unauthorized" })).toBe("Unauthorized");
  });
});
