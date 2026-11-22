import { describe, expect, test } from "bun:test";
import type { WorkflowGraph } from "../types";
import { exportWorkflowDsl, parseWorkflowDslJson } from "./workflowDsl";

const sampleGraph: WorkflowGraph = {
  nodes: [
    { id: "start-1", type: "start", position: { x: 80, y: 100 }, data: { label: "开始" } },
    { id: "agent-1", type: "approval", position: { x: 320, y: 100 }, data: { label: "实现", employeeId: "emp-1" } },
    { id: "end-1", type: "end", position: { x: 600, y: 100 }, data: { label: "结束" } },
  ],
  edges: [
    { id: "e1", source: "start-1", target: "agent-1" },
    { id: "e2", source: "agent-1", target: "end-1" },
  ],
};

describe("workflowDsl", () => {
  test("exports and re-imports Wise DSL envelope cleanly", () => {
    const json = exportWorkflowDsl({ name: "交付流", isDefault: true, graph: sampleGraph });
    const parsed = parseWorkflowDslJson(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.name).toBe("交付流");
      expect(parsed.isDefault).toBe(true);
      expect(parsed.graph.nodes).toHaveLength(3);
      expect(parsed.graph.edges).toHaveLength(2);
    }
  });

  test("accepts raw WorkflowGraph JSON object", () => {
    const parsed = parseWorkflowDslJson(JSON.stringify(sampleGraph), "默认名");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.name).toBe("默认名");
      expect(parsed.graph.nodes).toHaveLength(3);
    }
  });

  test("rejects empty, malformed, or structurally invalid payloads", () => {
    expect(parseWorkflowDslJson("").ok).toBe(false);
    expect(parseWorkflowDslJson("{not-json").ok).toBe(false);
    expect(parseWorkflowDslJson("[]").ok).toBe(false);
    expect(parseWorkflowDslJson(JSON.stringify({ nodes: [{ id: "bad" }], edges: [] })).ok).toBe(false);
  });
});
