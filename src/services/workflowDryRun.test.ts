import { describe, expect, test } from "bun:test";
import type { WorkflowGraph } from "../types";
import {
  runWorkflowDryRunToCompletion,
  startWorkflowDryRun,
  stepWorkflowDryRun,
} from "./workflowDryRun";

describe("workflowDryRun", () => {
  test("supports variable assignment driving downstream branch and end output template", () => {
    const graph: WorkflowGraph = {
      nodes: [
        {
          id: "start",
          type: "start",
          position: { x: 0, y: 0 },
          data: {
            label: "开始",
            workflowVariables: [{ name: "env", label: "环境", defaultValue: "staging" }],
          },
        },
        {
          id: "agent-1",
          type: "approval",
          position: { x: 200, y: 0 },
          data: { label: "检查节点", employeeId: "emp-1", employeePrompt: "检查环境 {{env}}" },
        },
        {
          id: "var-1",
          type: "variable",
          position: { x: 400, y: 0 },
          data: {
            label: "写入结论",
            variableAssignments: [
              { id: "va-1", variable: "verdict_tag", operation: "set", value: "{{last_output}}" },
            ],
          },
        },
        {
          id: "branch-1",
          type: "branch",
          position: { x: 600, y: 0 },
          data: {
            label: "路由",
            branchConditions: [
              {
                id: "c1",
                label: "高风险",
                portId: "high",
                kind: "rules",
                logic: "and",
                rules: [{ source: "variable", key: "verdict_tag", operator: "contains", value: "RISK" }],
              },
              { id: "c2", label: "正常", portId: "else", kind: "default", logic: "and", rules: [] },
            ],
          },
        },
        {
          id: "human-1",
          type: "human",
          position: { x: 800, y: 0 },
          data: {
            label: "人工审批",
            humanPrompt: "检测到风险：{{verdict_tag}}，请审批",
            humanApprovalMode: "approve_reject",
          },
        },
        {
          id: "end",
          type: "end",
          position: { x: 1000, y: 0 },
          data: {
            label: "结束",
            endOutputTemplate: "环境={{env}} / 标记={{verdict_tag}} / 结果={{last_output}}",
          },
        },
      ],
      edges: [
        { id: "e1", source: "start", target: "agent-1" },
        { id: "e2", source: "agent-1", target: "var-1" },
        { id: "e3", source: "var-1", target: "branch-1" },
        { id: "e4", source: "branch-1", target: "human-1", sourceHandle: "high" },
        { id: "e5", source: "branch-1", target: "end", sourceHandle: "else" },
        { id: "e6", source: "human-1", target: "end", sourceHandle: "if" },
        { id: "e7", source: "human-1", target: "agent-1", sourceHandle: "else" },
      ],
    };

    const s1 = startWorkflowDryRun({
      graph,
      startContent: "执行上线前检查",
      initialVariables: { env: "prod" },
    });
    expect(s1.status).toBe("waiting_input");
    expect(s1.pendingDispatch?.nodeId).toBe("agent-1");
    expect(s1.pendingDispatch?.input).toContain("检查环境 prod");

    // Output triggers RISK -> variable assignment -> branch -> human approval
    const s2 = stepWorkflowDryRun({
      graph,
      session: s1,
      simulatedOutput: "RISK: schema migration",
    });
    expect(s2.status).toBe("waiting_input");
    expect(s2.pendingDispatch?.nodeId).toBe("human-1");
    expect(s2.pendingRequiresDecision).toBe(true);
    expect(s2.pendingDispatch?.input).toContain("RISK: schema migration");

    // Approve human gate -> End with rendered output template
    const s3 = stepWorkflowDryRun({
      graph,
      session: s2,
      simulatedOutput: "已人工放行",
      acceptanceDecision: "pass",
    });
    expect(s3.status).toBe("completed");
    expect(s3.endOutput).toBe("环境=prod / 标记=RISK: schema migration / 结果=已人工放行");
  });

  test("guards against infinite reject loops in auto run", () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: "start", type: "start", position: { x: 0, y: 0 }, data: { label: "开始" } },
        {
          id: "gw",
          type: "approval",
          position: { x: 200, y: 0 },
          data: { label: "验收", employeeId: "emp-1", conditionElsePrompt: "acceptance_enabled" },
        },
        { id: "end", type: "end", position: { x: 400, y: 0 }, data: { label: "结束" } },
      ],
      edges: [
        { id: "e1", source: "start", target: "gw" },
        { id: "e2", source: "gw", target: "end", sourceHandle: "if" },
        { id: "e3", source: "gw", target: "gw", sourceHandle: "else" },
      ],
    };
    const res = runWorkflowDryRunToCompletion({
      graph,
      startContent: "loop",
      defaultDecision: "reject",
      maxSteps: 5,
    });
    expect(res.status).toBe("error");
    expect(res.error).toContain("上限");
  });

  test("injects mounted skills/MCP into agent stage and previews notify node payload", () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: "start", type: "start", position: { x: 0, y: 0 }, data: { label: "开始" } },
        {
          id: "agt-1",
          type: "approval",
          position: { x: 200, y: 0 },
          data: {
            label: "实现",
            employeeId: "agent:dev-1",
            employeePrompt: "完成编码",
            skillIds: ["clean-code"],
            mcpServerIds: ["git-mcp"],
          },
        },
        {
          id: "notify-1",
          type: "notify",
          position: { x: 400, y: 0 },
          data: {
            label: "结果推送",
            notifyChannel: "wecom",
            notifyTitle: "任务交付",
            notifyMessage: "输出：{{last_output}}",
          },
        },
        { id: "end", type: "end", position: { x: 600, y: 0 }, data: { label: "结束" } },
      ],
      edges: [
        { id: "e1", source: "start", target: "agt-1" },
        { id: "e2", source: "agt-1", target: "notify-1" },
        { id: "e3", source: "notify-1", target: "end" },
      ],
    };
    const s1 = startWorkflowDryRun({ graph, startContent: "实现登录" });
    expect(s1.status).toBe("waiting_input");
    expect(s1.pendingDispatch?.nodeId).toBe("agt-1");
    expect(s1.pendingDispatch?.input).toContain("clean-code");
    expect(s1.pendingDispatch?.input).toContain("git-mcp");

    const s2 = stepWorkflowDryRun({ graph, session: s1, simulatedOutput: "登录已完成" });
    expect(s2.status).toBe("waiting_input");
    expect(s2.pendingDispatch?.nodeId).toBe("notify-1");
    expect(s2.pendingDispatch?.nodeType).toBe("notify");
    expect(s2.pendingDispatch?.input).toContain("企业微信机器人");
    expect(s2.pendingDispatch?.input).toContain("登录已完成");

    const s3 = stepWorkflowDryRun({ graph, session: s2, simulatedOutput: "已推送" });
    expect(s3.status).toBe("completed");
  });
});
