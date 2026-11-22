import { describe, expect, test } from "bun:test";
import { canvasSnapshotToWorkflowGraph } from "../components/WorkflowConfigModal/workflowGraphMapping";
import { runWorkflowDryRunToCompletion } from "./workflowDryRun";
import { validateWorkflowGraphStructure } from "./workflowGraphValidation";
import { WORKFLOW_PRESET_TEMPLATES } from "./workflowPresets";

describe("workflowPresets", () => {
  test("every built-in preset passes structural validation and completes dry-run", () => {
    expect(WORKFLOW_PRESET_TEMPLATES.length).toBeGreaterThanOrEqual(5);

    for (const preset of WORKFLOW_PRESET_TEMPLATES) {
      const snapshot = preset.buildSnapshot("emp-default");
      const graph = canvasSnapshotToWorkflowGraph(snapshot, "emp-default");
      const validation = validateWorkflowGraphStructure(graph);
      expect(validation.errors).toEqual([]);
      expect(validation.ok).toBe(true);

      const dryRun = runWorkflowDryRunToCompletion({
        graph,
        startContent: "执行预设验收测试",
        defaultDecision: "pass",
        mockOutputBuilder: (_dispatch, step) => (step >= 2 ? "ALL_PASS" : "running"),
      });
      expect(dryRun.status).toBe("completed");
      expect(dryRun.steps.length).toBeGreaterThanOrEqual(2);
    }
  });
});
