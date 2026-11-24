import { describe, expect, test } from "bun:test";
import {
  buildWorkflowExecutorCatalog,
  isCollabOrAssistantExecutorId,
  makeA2aAgentExecutorId,
  makeAssistantExecutorId,
  makeCollabAgentExecutorId,
  parseWorkflowExecutorRef,
} from "./workflowExecutorRef";

describe("workflowExecutorRef", () => {
  test("parses collab agent, assistant, and employee executor ids", () => {
    expect(parseWorkflowExecutorRef(makeCollabAgentExecutorId("ag-1"))).toEqual({
      kind: "collab_agent",
      id: "ag-1",
      raw: "agent:ag-1",
    });
    expect(parseWorkflowExecutorRef(makeAssistantExecutorId("builtin:architect"))).toEqual({
      kind: "assistant",
      id: "builtin:architect",
      raw: "assistant:builtin:architect",
    });
    expect(parseWorkflowExecutorRef("emp-42")).toEqual({
      kind: "employee",
      id: "emp-42",
      raw: "emp-42",
    });
    expect(isCollabOrAssistantExecutorId("agent:ag-1")).toBe(true);
    expect(isCollabOrAssistantExecutorId("assistant:a1")).toBe(true);
    expect(isCollabOrAssistantExecutorId("emp-42")).toBe(false);
  });

  test("builds grouped options across collab agents, assistants, and employees", () => {
    const catalog = buildWorkflowExecutorCatalog({
      employees: [{ id: "emp-1", name: "前端终端", enabled: true }],
      collabAgents: [
        {
          id: "ag-1",
          name: "架构师智能体",
          scope: "global",
          status: "enabled",
          activeRevision: 1,
          description: "",
          avatarColor: null,
          assistantId: null,
          defaultOwnerProjectId: null,
          hasUnpublishedChanges: false,
          engineId: "claude",
          defaultMode: "execute",
          updatedAt: 1,
          bindings: [],
        },
        {
          id: "ag-disabled",
          name: "已停用智能体",
          scope: "global",
          status: "disabled",
          activeRevision: 1,
          description: "",
          avatarColor: null,
          assistantId: null,
          defaultOwnerProjectId: null,
          hasUnpublishedChanges: false,
          engineId: "claude",
          defaultMode: "execute",
          updatedAt: 1,
          bindings: [],
        },
      ],
      assistants: [
        {
          id: "builtin:reviewer",
          source: "builtin",
          name: "代码审查助手",
          description: "",
          avatarColor: null,
          engineId: "codex",
          model: null,
          systemPrompt: null,
          createdAt: "",
          updatedAt: "",
        },
      ],
    });

    expect(catalog.options).toHaveLength(3);
    expect(catalog.nameById["agent:ag-1"]).toBe("架构师智能体");
    expect(catalog.nameById["assistant:builtin:reviewer"]).toBe("代码审查助手");
    expect(catalog.nameById["emp-1"]).toBe("前端终端");
    expect(catalog.defaultExecutorId).toBe("emp-1");
  });

  test("falls back defaultExecutorId to collab agent when no employees exist", () => {
    const catalog = buildWorkflowExecutorCatalog({
      employees: [],
      collabAgents: [
        {
          id: "ag-global",
          name: "全栈智能体",
          scope: "global",
          status: "enabled",
          activeRevision: 1,
          description: "",
          avatarColor: null,
          assistantId: null,
          defaultOwnerProjectId: null,
          hasUnpublishedChanges: false,
          engineId: "claude",
          defaultMode: "execute",
          updatedAt: 1,
          bindings: [],
        },
      ],
      assistants: [],
    });
    expect(catalog.defaultExecutorId).toBe("agent:ag-global");
    expect(catalog.options).toHaveLength(1);
    expect(catalog.counts).toEqual({ collabAgent: 1, assistant: 0, employee: 0, a2aAgent: 1 });
  });

  test("filters options by categoryFilter while preserving total counts", () => {
    const input = {
      employees: [{ id: "emp-1", name: "前端终端", enabled: true }],
      collabAgents: [
        {
          id: "ag-1",
          name: "架构师智能体",
          scope: "global" as const,
          status: "enabled" as const,
          activeRevision: 1,
          description: "",
          avatarColor: null,
          assistantId: null,
          defaultOwnerProjectId: null,
          hasUnpublishedChanges: false,
          engineId: "claude",
          defaultMode: "execute" as const,
          updatedAt: 1,
          bindings: [],
        },
      ],
      assistants: [
        {
          id: "builtin:reviewer",
          source: "builtin" as const,
          name: "代码审查助手",
          description: "",
          avatarColor: null,
          engineId: "codex",
          model: null,
          systemPrompt: null,
          createdAt: "",
          updatedAt: "",
        },
      ],
    };

    const onlyAssistants = buildWorkflowExecutorCatalog({ ...input, categoryFilter: "assistant" });
    expect(onlyAssistants.options).toHaveLength(1);
    expect(onlyAssistants.counts).toEqual({ collabAgent: 1, assistant: 1, employee: 1, a2aAgent: 1 });

    const onlyEmployees = buildWorkflowExecutorCatalog({ ...input, categoryFilter: "employee" });
    expect(onlyEmployees.options).toHaveLength(1);
  });

  test("parses and groups external A2A agents in workflow executor catalog", () => {
    expect(parseWorkflowExecutorRef(makeA2aAgentExecutorId("remote-sec-1"))).toEqual({
      kind: "a2a_agent",
      id: "remote-sec-1",
      raw: "a2a:remote-sec-1",
    });
    expect(isCollabOrAssistantExecutorId("a2a:remote-sec-1")).toBe(true);

    const catalog = buildWorkflowExecutorCatalog({
      employees: [],
      a2aAgents: [
        {
          id: "remote-sec-1",
          name: "安全扫描 Agent",
          description: "",
          endpointUrl: "http://127.0.0.1:9321/a2a",
          cardUrl: "http://127.0.0.1:9321/.well-known/agent-card.json",
          protocolVersion: "0.3.0",
          agentCard: {
            protocolVersion: "0.3.0",
            name: "安全扫描 Agent",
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
          },
          authType: "none",
          authHeader: "Authorization",
          authToken: "",
          enabled: true,
          lastSyncedAt: null,
          lastStatus: "online",
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      categoryFilter: "a2a_agent",
    });

    expect(catalog.counts.a2aAgent).toBe(1);
    expect(catalog.options).toHaveLength(1);
    expect(catalog.nameById["a2a:remote-sec-1"]).toBe("安全扫描 Agent");
    expect(catalog.defaultExecutorId).toBe("a2a:remote-sec-1");
  });
});
