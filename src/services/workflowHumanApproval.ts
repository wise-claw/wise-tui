import type { WorkflowGraphNode, WorkflowGraphNodeData } from "../types";
import type { WorkflowHumanApprovalConfig, WorkflowHumanApprovalMode } from "../types/workflowNodes";
import { DEFAULT_WORKFLOW_HUMAN_CONFIG } from "../types/workflowNodes";
import { applyWorkflowVariableSubstitution } from "../utils/workflowVariables";
import type { BranchEvaluationContext } from "./workflowBranchEvaluation";

export function humanConfigFromNodeData(data: WorkflowGraphNodeData): WorkflowHumanApprovalConfig {
  const prompt =
    typeof data.humanPrompt === "string" && data.humanPrompt.trim()
      ? data.humanPrompt.trim()
      : DEFAULT_WORKFLOW_HUMAN_CONFIG.prompt;
  const approvalMode: WorkflowHumanApprovalMode =
    data.humanApprovalMode === "confirm_only" ? "confirm_only" : "approve_reject";
  const assigneeHint = typeof data.humanAssigneeHint === "string" ? data.humanAssigneeHint.trim() : "";
  const timeoutMinutes =
    typeof data.humanTimeoutMinutes === "number" && Number.isFinite(data.humanTimeoutMinutes) && data.humanTimeoutMinutes > 0
      ? Math.min(10080, Math.round(data.humanTimeoutMinutes))
      : DEFAULT_WORKFLOW_HUMAN_CONFIG.timeoutMinutes;
  return {
    prompt,
    approvalMode,
    assigneeHint,
    timeoutMinutes,
  };
}

export function serializeHumanConfigToNodeData(config: WorkflowHumanApprovalConfig): Partial<WorkflowGraphNodeData> {
  return {
    humanPrompt: config.prompt.trim(),
    humanApprovalMode: config.approvalMode,
    ...(config.assigneeHint?.trim() ? { humanAssigneeHint: config.assigneeHint.trim() } : {}),
    ...(config.timeoutMinutes ? { humanTimeoutMinutes: config.timeoutMinutes } : {}),
  };
}

export function renderHumanApprovalPrompt(node: WorkflowGraphNode, ctx: BranchEvaluationContext): string {
  const config = humanConfigFromNodeData(node.data);
  const scopeVars: Record<string, string> = {
    ...ctx.variables,
    ...(ctx.taskContent !== undefined ? { task_content: ctx.taskContent } : {}),
    ...(ctx.lastOutput !== undefined ? { last_output: ctx.lastOutput } : {}),
  };
  const resolvedPrompt = applyWorkflowVariableSubstitution(config.prompt, scopeVars);
  const lines = [
    `【人工确认 · ${node.data.label || "人工审批"}】`,
    resolvedPrompt,
    config.approvalMode === "approve_reject"
      ? "请决定：通过（继续主流程）或 驳回（进入驳回分支）。"
      : "请确认后继续执行下一步。",
  ];
  if (config.assigneeHint) {
    lines.push(`建议处理人：${config.assigneeHint}`);
  }
  return lines.join("\n");
}

export function summarizeHumanConfig(config: WorkflowHumanApprovalConfig): string {
  const modeText = config.approvalMode === "confirm_only" ? "单步确认" : "通过/驳回";
  const hint = config.assigneeHint?.trim() ? ` · ${config.assigneeHint.trim()}` : "";
  return `${modeText}${hint}`;
}
