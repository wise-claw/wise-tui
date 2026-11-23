import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot } from "../components/workflowGraph/workflowX6CanvasShared";
import { applyWorkflowValidationQuickFix, canAutoFixValidationError } from "./workflowQuickFix";

describe("workflowQuickFix", () => {
  test("auto-binds fallback employee and connects missing outgoing edge to end", () => {
    const snapshot: CanvasSnapshot = {
      nodes: [
        { id: "start-1", kind: "start", title: "开始", x: 60, y: 120 },
        { id: "agent-1", kind: "material", materialKey: "employee", title: "研发实现", x: 260, y: 120 },
      ],
      edges: [{ id: "e-1", source: "start-1", target: "agent-1", sourcePort: "right", targetPort: "left" }],
    };

    const result = applyWorkflowValidationQuickFix({
      snapshot,
      fallbackEmployeeId: "emp-default",
      errors: [
        { code: "WF_GRAPH_END_MISSING", message: "必须包含至少一个 end 节点" },
        { code: "WF_GRAPH_AGENT_EMPLOYEE_MISSING", message: "智能体阶段未绑定执行角色", nodeId: "agent-1" },
        { code: "WF_GRAPH_APPROVAL_OUTGOING_MISSING", message: "智能体阶段至少需要一条出边", nodeId: "agent-1" },
      ],
    });

    expect(result.fixedCount).toBeGreaterThanOrEqual(2);
    const agent = result.snapshot.nodes.find((n) => n.id === "agent-1");
    const end = result.snapshot.nodes.find((n) => n.kind === "end");
    expect(agent?.employeeId).toBe("emp-default");
    expect(end).toBeDefined();
    expect(result.snapshot.edges.some((e) => e.source === "agent-1" && e.target === end?.id)).toBe(true);
  });

  test("canAutoFixValidationError requires fallbackEmployeeId for missing employee", () => {
    expect(
      canAutoFixValidationError({ code: "WF_GRAPH_AGENT_EMPLOYEE_MISSING", message: "missing" }, undefined),
    ).toBe(false);
    expect(
      canAutoFixValidationError({ code: "WF_GRAPH_AGENT_EMPLOYEE_MISSING", message: "missing" }, "emp-1"),
    ).toBe(true);
  });
});
