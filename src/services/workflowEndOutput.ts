import type { WorkflowGraphNode, WorkflowGraphNodeData } from "../types";
import type { WorkflowEndOutputConfig, WorkflowEndOutputVariable } from "../types/workflowNodes";
import { applyWorkflowVariableSubstitution } from "../utils/workflowVariables";
import type { BranchEvaluationContext } from "./workflowBranchEvaluation";

export function normalizeEndOutputVariables(raw: unknown): WorkflowEndOutputVariable[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkflowEndOutputVariable[] = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const value = typeof rec.value === "string" ? rec.value : "";
    if (!name) return;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `eov-${index + 1}`;
    out.push({ id, name, value });
  });
  return out;
}

export function endOutputConfigFromNodeData(data: WorkflowGraphNodeData): WorkflowEndOutputConfig {
  return {
    outputTemplate: typeof data.endOutputTemplate === "string" ? data.endOutputTemplate : "",
    outputVariables: normalizeEndOutputVariables(data.endOutputVariables),
  };
}

export function renderEndNodeOutput(node: WorkflowGraphNode, ctx: BranchEvaluationContext): string {
  const config = endOutputConfigFromNodeData(node.data);
  const scopeVars: Record<string, string> = {
    ...ctx.variables,
    ...(ctx.taskContent !== undefined ? { task_content: ctx.taskContent } : {}),
    ...(ctx.lastOutput !== undefined ? { last_output: ctx.lastOutput } : {}),
  };

  const parts: string[] = [];
  if (config.outputTemplate.trim()) {
    parts.push(applyWorkflowVariableSubstitution(config.outputTemplate, scopeVars));
  }
  if (config.outputVariables.length > 0) {
    const obj: Record<string, string> = {};
    for (const item of config.outputVariables) {
      obj[item.name] = applyWorkflowVariableSubstitution(item.value, scopeVars);
    }
    parts.push("```json\n" + JSON.stringify(obj, null, 2) + "\n```");
  }
  if (parts.length > 0) {
    return parts.join("\n\n");
  }
  return ctx.lastOutput?.trim() || "";
}
