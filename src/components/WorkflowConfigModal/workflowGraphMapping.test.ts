import { describe, expect, test } from "bun:test";
import type { EmployeeItem } from "../../types";
import {
  createBranchPorts,
  type CanvasSnapshot,
} from "../workflowGraph/workflowX6CanvasShared";
import {
  canvasSnapshotToStages,
  canvasSnapshotToWorkflowGraph,
  workflowGraphToCanvasSnapshot,
} from "./workflowGraphMapping";

function makeSnapshot(): CanvasSnapshot {
  return {
    nodes: [
      { id: "start", kind: "start", title: "开始", x: 0, y: 0 },
      {
        id: "task-1",
        kind: "material",
        title: "开发",
        x: 100,
        y: 120,
        stageTask: "implement",
        employeeId: "emp-1",
        stageSuccessCriteria: [{ name: "done", requirement: "pass" }],
        stageTaskBasisRefs: ["task-0::0"],
        acceptanceEnabled: true,
        acceptanceCriteria: "approved",
        passthroughData: {
          source: "prd-split-wizard",
          sourceRequirementIds: ["req-1"],
          taskTrace: { sourceTaskId: "task-1" },
        },
      },
      { id: "end", kind: "end", title: "结束", x: 240, y: 0 },
    ],
    edges: [{ id: "edge-1", source: "start", target: "task-1", sourcePort: "bottom", targetPort: "top" }],
  };
}

describe("workflowGraphMapping", () => {
  test("converts canvas snapshot into workflow graph with fallback employee and basis refs", () => {
    const graph = canvasSnapshotToWorkflowGraph(makeSnapshot(), "emp-fallback");
    expect(graph.nodes).toHaveLength(3);
    const approval = graph.nodes.find((node) => node.type === "approval");
    expect(approval?.data.employeeId).toBe("emp-1");
    expect(approval?.data.employeePrompt).toBe("implement");
    expect(approval?.data.conditionIfPrompt).toBe("approved");
    expect(approval?.data.conditionElsePrompt).toBe("acceptance_enabled");
    expect(approval?.data.stageTaskBasisRefs).toEqual(["task-0::0"]);
    expect(approval?.data.source).toBe("prd-split-wizard");
    expect(approval?.data.sourceRequirementIds).toEqual(["req-1"]);
    expect(approval?.data.taskTrace).toEqual({ sourceTaskId: "task-1" });
    expect(graph.edges[0]).toMatchObject({
      id: "edge-1",
      source: "start",
      target: "task-1",
      sourceHandle: "bottom",
      targetHandle: "top",
    });
  });

  test("uses fallback employee when snapshot node has no assignee", () => {
    const snapshot = makeSnapshot();
    snapshot.nodes[1] = { ...snapshot.nodes[1], employeeId: undefined };
    const graph = canvasSnapshotToWorkflowGraph(snapshot, "emp-fallback");
    const approval = graph.nodes.find((node) => node.type === "approval");
    expect(approval?.data.employeeId).toBe("emp-fallback");
  });

  test("maps canvas snapshot into stages with stable ordering and fallback employee", () => {
    const employees: EmployeeItem[] = [
      { id: "emp-1", name: "A", enabled: false },
      { id: "emp-fallback", name: "B", enabled: true },
    ];
    const stages = canvasSnapshotToStages(makeSnapshot(), employees);
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({
      id: "task-1",
      name: "开发",
      stageOrder: 0,
      assignees: [{ employeeId: "emp-1", requiredCount: 1, isRequired: true }],
    });
  });

  test("omits non-material nodes from stages", () => {
    const employees: EmployeeItem[] = [{ id: "emp-1", name: "A", enabled: true }];
    const stages = canvasSnapshotToStages(
      {
        nodes: [{ id: "start", kind: "start", title: "开始", x: 0, y: 0 }],
        edges: [],
      },
      employees,
    );
    expect(stages).toEqual([]);
  });

  test("round-trips variable, http, human, note, and end output configs cleanly", () => {
    const snap: CanvasSnapshot = {
      nodes: [
        { id: "start", kind: "start", title: "开始", x: 0, y: 0 },
        {
          id: "var-1",
          kind: "material",
          materialKey: "variable",
          title: "赋值",
          x: 100,
          y: 0,
          variableAssignments: [{ id: "va-1", variable: "flag", operation: "set", value: "yes" }],
        },
        {
          id: "http-1",
          kind: "material",
          materialKey: "http",
          title: "推送",
          x: 200,
          y: 0,
          httpMethod: "POST",
          httpUrl: "https://hooks.example.com",
          httpBody: '{"ok":true}',
          httpResponseVariable: "resp",
          httpContinueOnError: true,
        },
        {
          id: "human-1",
          kind: "material",
          materialKey: "human",
          title: "审批",
          x: 300,
          y: 0,
          humanPrompt: "请确认",
          humanApprovalMode: "approve_reject",
          humanAssigneeHint: "TL",
        },
        {
          id: "note-1",
          kind: "material",
          materialKey: "note",
          title: "便签",
          x: 100,
          y: 200,
          noteText: "注意事项",
          noteColor: "blue",
        },
        {
          id: "end",
          kind: "end",
          title: "结束",
          x: 400,
          y: 0,
          endOutputTemplate: "结果：{{last_output}}",
          endOutputVariables: [{ id: "eov-1", name: "flag", value: "{{flag}}" }],
        },
      ],
      edges: [],
    };
    const graph = canvasSnapshotToWorkflowGraph(snap, "emp-1");
    const restored = workflowGraphToCanvasSnapshot(graph);
    const byId = Object.fromEntries(restored.nodes.map((n) => [n.id, n]));
    expect(byId["var-1"].variableAssignments?.[0]?.variable).toBe("flag");
    expect(byId["http-1"].httpUrl).toBe("https://hooks.example.com");
    expect(byId["http-1"].httpContinueOnError).toBe(true);
    expect(byId["human-1"].humanAssigneeHint).toBe("TL");
    expect(byId["note-1"].noteColor).toBe("blue");
    expect(byId["note-1"].noteText).toBe("注意事项");
    expect(byId["end"].endOutputTemplate).toBe("结果：{{last_output}}");
    expect(byId["end"].endOutputVariables?.[0]?.name).toBe("flag");
  });

  test("round-trips notify node and agent mounted skills/MCP servers", () => {
    const snap: CanvasSnapshot = {
      nodes: [
        { id: "start", kind: "start", title: "开始", x: 0, y: 0 },
        {
          id: "agt-1",
          kind: "material",
          materialKey: "employee",
          title: "研发阶段",
          x: 200,
          y: 0,
          employeeId: "agent:dev-1",
          stageTask: "完成需求",
          skillIds: ["code-review", "tdd"],
          mcpServerIds: ["github-mcp"],
        },
        {
          id: "notify-1",
          kind: "material",
          materialKey: "notify",
          title: "飞书推送",
          x: 400,
          y: 0,
          notifyChannel: "feishu",
          notifyTitle: "阶段完成",
          notifyMessage: "结果：{{last_output}}",
          notifyContinueOnError: false,
        },
        { id: "end", kind: "end", title: "结束", x: 600, y: 0 },
      ],
      edges: [
        { id: "e1", source: "start", target: "agt-1" },
        { id: "e2", source: "agt-1", target: "notify-1" },
        { id: "e3", source: "notify-1", target: "end" },
      ],
    };
    const graph = canvasSnapshotToWorkflowGraph(snap, "emp-1");
    const restored = workflowGraphToCanvasSnapshot(graph);
    const byId = Object.fromEntries(restored.nodes.map((n) => [n.id, n]));
    expect(byId["agt-1"].skillIds).toEqual(["code-review", "tdd"]);
    expect(byId["agt-1"].mcpServerIds).toEqual(["github-mcp"]);
    expect(byId["notify-1"].materialKey).toBe("notify");
    expect(byId["notify-1"].notifyChannel).toBe("feishu");
    expect(byId["notify-1"].notifyTitle).toBe("阶段完成");
    expect(byId["notify-1"].notifyContinueOnError).toBe(false);
  });

  test("creates explicit pass/reject ports for gateway and human approve/reject nodes", () => {
    const gatewayPorts = createBranchPorts("gateway");
    expect(gatewayPorts.items.map((i) => i.id)).toContain("if");
    expect(gatewayPorts.items.map((i) => i.id)).toContain("else");

    const humanPorts = createBranchPorts("human", undefined, { humanApprovalMode: "approve_reject" });
    expect(humanPorts.items.map((i) => i.id)).toContain("if");
    expect(humanPorts.items.map((i) => i.id)).toContain("else");

    const notePorts = createBranchPorts("note");
    expect(notePorts.items).toHaveLength(0);
  });

  test("preserves collab agent and assistant executor ids in graph while avoiding employee FK violation in stages", () => {
    const snap: CanvasSnapshot = {
      nodes: [
        { id: "start", kind: "start", title: "开始", x: 0, y: 0 },
        {
          id: "n-agent",
          kind: "material",
          materialKey: "employee",
          title: "架构设计",
          employeeId: "agent:ag-global-1",
          stageTask: "设计方案",
          x: 200,
          y: 0,
        },
        {
          id: "n-assistant",
          kind: "material",
          materialKey: "employee",
          title: "代码审查",
          employeeId: "assistant:builtin:reviewer",
          stageTask: "审查代码",
          x: 400,
          y: 0,
        },
        {
          id: "n-a2a",
          kind: "material",
          materialKey: "employee",
          title: "外部安全扫描",
          employeeId: "a2a:remote-sec-1",
          stageTask: "安全扫描",
          x: 500,
          y: 0,
        },
        { id: "end", kind: "end", title: "结束", x: 600, y: 0 },
      ],
      edges: [
        { id: "e1", source: "start", target: "n-agent" },
        { id: "e2", source: "n-agent", target: "n-assistant" },
        { id: "e3", source: "n-assistant", target: "n-a2a" },
        { id: "e4", source: "n-a2a", target: "end" },
      ],
    };
    const graph = canvasSnapshotToWorkflowGraph(snap);
    expect(graph.nodes.find((n) => n.id === "n-agent")?.data.employeeId).toBe("agent:ag-global-1");
    expect(graph.nodes.find((n) => n.id === "n-assistant")?.data.employeeId).toBe("assistant:builtin:reviewer");
    expect(graph.nodes.find((n) => n.id === "n-a2a")?.data.employeeId).toBe("a2a:remote-sec-1");

    const stages = canvasSnapshotToStages(snap, []);
    expect(stages).toHaveLength(3);
    expect(stages[0].assignees).toEqual([]);
    expect(stages[1].assignees).toEqual([]);
    expect(stages[2].assignees).toEqual([]);
  });
});
