import type { WorkflowGraphNodeData } from "../types";
import type {
  WorkflowVariableAssignOperation,
  WorkflowVariableAssignment,
} from "../types/workflowNodes";
import { applyWorkflowVariableSubstitution } from "../utils/workflowVariables";
import type { BranchEvaluationContext } from "./workflowBranchEvaluation";

const VALID_OPERATIONS = new Set<WorkflowVariableAssignOperation>(["set", "append", "clear"]);
const VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function normalizeVariableAssignments(raw: unknown): WorkflowVariableAssignment[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkflowVariableAssignment[] = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;
    const variable = typeof rec.variable === "string" ? rec.variable.trim() : "";
    if (!variable || !VAR_NAME_RE.test(variable)) return;
    const operation: WorkflowVariableAssignOperation =
      typeof rec.operation === "string" && VALID_OPERATIONS.has(rec.operation as WorkflowVariableAssignOperation)
        ? (rec.operation as WorkflowVariableAssignOperation)
        : "set";
    const value = typeof rec.value === "string" ? rec.value : "";
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `va-${index + 1}`;
    out.push({ id, variable, operation, value });
  });
  return out;
}

export function variableAssignmentsFromNodeData(data: WorkflowGraphNodeData): WorkflowVariableAssignment[] {
  return normalizeVariableAssignments(data.variableAssignments);
}

export function applyVariableAssignments(
  assignments: WorkflowVariableAssignment[],
  ctx: BranchEvaluationContext,
): Record<string, string> {
  const nextVars: Record<string, string> = { ...ctx.variables };
  for (const item of assignments) {
    const scopeVars: Record<string, string> = {
      ...nextVars,
      ...(ctx.taskContent !== undefined ? { task_content: ctx.taskContent } : {}),
      ...(ctx.lastOutput !== undefined ? { last_output: ctx.lastOutput } : {}),
    };
    if (item.operation === "clear") {
      nextVars[item.variable] = "";
      continue;
    }
    const resolved = applyWorkflowVariableSubstitution(item.value, scopeVars);
    if (item.operation === "append") {
      const prev = nextVars[item.variable] ?? "";
      nextVars[item.variable] = prev ? `${prev}\n${resolved}` : resolved;
    } else {
      nextVars[item.variable] = resolved;
    }
  }
  return nextVars;
}

export function summarizeVariableAssignments(assignments: WorkflowVariableAssignment[]): string {
  const normalized = normalizeVariableAssignments(assignments);
  if (normalized.length === 0) return "未配置赋值规则";
  const preview = normalized
    .slice(0, 2)
    .map((item) => {
      const op = item.operation === "append" ? "+=" : item.operation === "clear" ? "= 空" : "=";
      return item.operation === "clear" ? `${item.variable} 清空` : `${item.variable} ${op} ${item.value || '""'}`;
    })
    .join(" · ");
  const more = normalized.length > 2 ? ` …共 ${normalized.length} 项` : "";
  return `${preview}${more}`;
}
