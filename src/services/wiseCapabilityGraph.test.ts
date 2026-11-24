import { describe, expect, test } from "bun:test";
import type { WorkflowGraph, WorkflowTaskItem, WorkflowTemplateItem } from "../types";
import type { CollabAgentSummary } from "../types/collaboration";
import type { UnifiedScheduledTask } from "./unifiedScheduledTasks";
import type { AgentAutomation } from "./collaboration/agentAutomations";
import {
  extractGraphCapabilities,
  indexAgentCapabilityLinks,
  indexWorkflowCapabilityLinks,
  summarizeWiseCapabilityOverview,
} from "./wiseCapabilityGraph";

describe("wiseCapabilityGraph", () => {
  const sampleGraph: WorkflowGraph = {
    nodes: [
      { id: "start", type: "start", position: { x: 0, y: 0 }, data: { label: "开始" } },
      {
        id: "n1",
        type: "approval",
        position: { x: 200, y: 0 },
        data: {
          label: "方案设计",
          employeeId: "agent:arch-1",
          skillIds: ["arch-skill"],
          mcpServerIds: ["docs-mcp"],
        },
      },
      {
        id: "n2",
        type: "approval",
        position: { x: 400, y: 0 },
        data: {
          label: "代码审查",
          employeeId: "assistant:review-1",
        },
      },
      {
        id: "n2-a2a",
        type: "approval",
        position: { x: 500, y: 0 },
        data: {
          label: "远程安全审计",
          employeeId: "a2a:sec-agent-1",
        },
      },
      {
        id: "n3",
        type: "notify",
        position: { x: 600, y: 0 },
        data: {
          label: "群通知",
          notifyChannel: "feishu",
        },
      },
      { id: "end", type: "end", position: { x: 800, y: 0 }, data: { label: "结束" } },
    ],
    edges: [],
  };

  const templates: WorkflowTemplateItem[] = [
    {
      id: "wf-1",
      name: "需求交付闭环",
      isDefault: true,
      createdAt: 1,
      updatedAt: 2,
      stages: [],
    },
  ];

  const scheduledTasks: UnifiedScheduledTask[] = [
    {
      key: "k1",
      repositoryPath: "/repo/a",
      repositoryName: "repo-a",
      task: {
        id: "st-1",
        title: "每日巡检",
        cronExpression: "0 9 * * *",
        contentMarkdown: "run",
        employeeId: null,
        workflowId: "wf-1",
        enabled: true,
        createdAt: 100,
        updatedAt: 100,
      },
    },
  ];

  const workflowTasks: WorkflowTaskItem[] = [
    {
      id: "task-1",
      workflowId: "wf-1",
      title: "运行 #1",
      content: "测试运行",
      creator: "sess-1",
      status: "in_progress",
      createdAt: 1000,
      updatedAt: 2000,
    },
  ];

  test("extracts bound agents, assistants, skills, MCP servers, and notify channels from graph", () => {
    const caps = extractGraphCapabilities(sampleGraph);
    expect(caps.agentIds).toEqual(["arch-1"]);
    expect(caps.assistantIds).toEqual(["review-1"]);
    expect(caps.a2aAgentIds).toEqual(["sec-agent-1"]);
    expect(caps.skillIds).toEqual(["arch-skill"]);
    expect(caps.mcpServerIds).toEqual(["docs-mcp"]);
    expect(caps.notifyChannels).toEqual(["feishu"]);
  });

  test("indexes workflow-to-schedule and workflow-to-run links", () => {
    const links = indexWorkflowCapabilityLinks({
      templates,
      graphsByWorkflowId: { "wf-1": sampleGraph },
      scheduledTasks,
      workflowTasks,
    });
    expect(links["wf-1"]?.scheduledTasks).toHaveLength(1);
    expect(links["wf-1"]?.runningTaskCount).toBe(1);
    expect(links["wf-1"]?.agentIds).toEqual(["arch-1"]);
  });

  test("indexes agent-to-workflow and agent-to-automation links", () => {
    const agents: Array<Pick<CollabAgentSummary, "id">> = [{ id: "arch-1" }];
    const automations: AgentAutomation[] = [
      {
        id: "auto-1",
        name: "每日巡检",
        agentId: "arch-1",
        prompt: "check",
        triggerKind: "cron",
        intervalMinutes: 60,
        scheduleExpr: "0 9 * * *",
        eventName: "",
        isolateThread: true,
        enabled: true,
        nextRunAt: 0,
        revision: 1,
        lastRun: null,
      },
    ];
    const byAgent = indexAgentCapabilityLinks({
      agents,
      templates,
      graphsByWorkflowId: { "wf-1": sampleGraph },
      automations,
    });
    expect(byAgent["arch-1"]?.workflows).toEqual([
      { workflowId: "wf-1", workflowName: "需求交付闭环", nodeLabels: ["方案设计"] },
    ]);
    expect(byAgent["arch-1"]?.automations).toHaveLength(1);
  });

  test("summarizes full Wise capability overview", () => {
    const overview = summarizeWiseCapabilityOverview({
      templates,
      graphStatusByWorkflowId: { "wf-1": "published" },
      workflowTasks,
      scheduledTasks,
      channels: {
        feishuConfigured: true,
        wecomConfigured: false,
        telegramConfigured: false,
        dingtalkRunning: true,
        genericWsRunning: false,
        webhookBaseUrl: "http://127.0.0.1:4821",
        configuredOutboundCount: 1,
        connectedGatewayCount: 1,
      },
      worktreeReadyForReviewCount: 2,
      incidentActiveCount: 1,
    });
    expect(overview.publishedWorkflowCount).toBe(1);
    expect(overview.runningWorkflowTaskCount).toBe(1);
    expect(overview.workflowBoundScheduleCount).toBe(1);
    expect(overview.configuredChannelCount).toBe(2);
    expect(overview.webhookBridgeReady).toBe(true);
    expect(overview.worktreeReadyForReviewCount).toBe(2);
    expect(overview.incidentActiveCount).toBe(1);
  });
});
