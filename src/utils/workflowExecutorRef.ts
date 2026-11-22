import type { SelectProps } from "antd";
import type { EmployeeItem } from "../types";
import type { AssistantEntry } from "../types/assistant";
import type { CollabAgentSummary } from "../types/collaboration";
import { executionEngineDisplayName } from "../constants/sessionExecutionEngine";

export const WORKFLOW_COLLAB_AGENT_PREFIX = "agent:" as const;
export const WORKFLOW_ASSISTANT_PREFIX = "assistant:" as const;

export type WorkflowExecutorRef =
  | { kind: "collab_agent"; id: string; raw: string }
  | { kind: "assistant"; id: string; raw: string }
  | { kind: "employee"; id: string; raw: string };

export function makeCollabAgentExecutorId(agentId: string): string {
  return `${WORKFLOW_COLLAB_AGENT_PREFIX}${agentId.trim()}`;
}

export function makeAssistantExecutorId(assistantId: string): string {
  return `${WORKFLOW_ASSISTANT_PREFIX}${assistantId.trim()}`;
}

export function parseWorkflowExecutorRef(rawId: string | undefined | null): WorkflowExecutorRef | null {
  const trimmed = (rawId ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(WORKFLOW_COLLAB_AGENT_PREFIX)) {
    const id = trimmed.slice(WORKFLOW_COLLAB_AGENT_PREFIX.length).trim();
    return id ? { kind: "collab_agent", id, raw: trimmed } : null;
  }
  if (trimmed.startsWith(WORKFLOW_ASSISTANT_PREFIX)) {
    const id = trimmed.slice(WORKFLOW_ASSISTANT_PREFIX.length).trim();
    return id ? { kind: "assistant", id, raw: trimmed } : null;
  }
  return { kind: "employee", id: trimmed, raw: trimmed };
}

export function isCollabOrAssistantExecutorId(rawId: string | undefined | null): boolean {
  const parsed = parseWorkflowExecutorRef(rawId);
  return parsed?.kind === "collab_agent" || parsed?.kind === "assistant";
}

export type WorkflowExecutorCategoryFilter = "all" | "collab_agent" | "assistant" | "employee";

export interface BuildWorkflowExecutorCatalogInput {
  employees: EmployeeItem[];
  selectableEmployeeIds?: string[];
  collabAgents?: CollabAgentSummary[];
  assistants?: AssistantEntry[];
  selectedId?: string;
  categoryFilter?: WorkflowExecutorCategoryFilter;
}

export interface WorkflowExecutorCatalog {
  options: NonNullable<SelectProps["options"]>;
  nameById: Record<string, string>;
  defaultExecutorId?: string;
  counts: {
    collabAgent: number;
    assistant: number;
    employee: number;
  };
}

export function buildWorkflowExecutorCatalog({
  employees,
  selectableEmployeeIds = [],
  collabAgents = [],
  assistants = [],
  selectedId,
  categoryFilter = "all",
}: BuildWorkflowExecutorCatalogInput): WorkflowExecutorCatalog {
  const nameById: Record<string, string> = {};
  const knownIds = new Set<string>();

  // 1. 智能体（全局 / 仓库智能体）
  const activeAgents = collabAgents.filter(
    (agent) => agent.status !== "disabled" && agent.status !== "archived",
  );
  const agentOptions = activeAgents.map((agent) => {
    const value = makeCollabAgentExecutorId(agent.id);
    const scopeLabel = agent.scope === "global" ? "全局" : "仓库";
    const engineLabel = executionEngineDisplayName(agent.engineId);
    const displayName = `${agent.name}（${scopeLabel}智能体 · ${engineLabel}）`;
    nameById[value] = agent.name;
    knownIds.add(value);
    return { value, label: displayName };
  });
  // Register names for disabled/archived agents too so existing bindings stay human-readable
  for (const agent of collabAgents) {
    const value = makeCollabAgentExecutorId(agent.id);
    if (!nameById[value]) {
      nameById[value] = agent.name;
    }
  }

  // 2. 助手模板（内置 / 自定义 / 扩展助手）
  const assistantOptions = assistants.map((assistant) => {
    const value = makeAssistantExecutorId(assistant.id);
    const sourceLabel =
      assistant.source === "builtin"
        ? "内置助手"
        : assistant.source === "custom"
          ? "自定义助手"
          : "扩展助手";
    const engineLabel = executionEngineDisplayName(assistant.engineId);
    const displayName = `${assistant.name}（${sourceLabel} · ${engineLabel}）`;
    nameById[value] = assistant.name;
    knownIds.add(value);
    return { value, label: displayName };
  });

  // 3. 执行终端（数字员工）
  const selectableSet = new Set(selectableEmployeeIds);
  const enabledEmployees = employees.filter((emp) => emp.enabled);
  // Put monitored/selectable employees first, but still expose all enabled employees
  const sortedEmployees = [...enabledEmployees].sort((a, b) => {
    const aSel = selectableSet.has(a.id) ? 0 : 1;
    const bSel = selectableSet.has(b.id) ? 0 : 1;
    return aSel - bSel || a.name.localeCompare(b.name);
  });
  const employeeOptions = sortedEmployees.map((emp) => {
    nameById[emp.id] = emp.name;
    knownIds.add(emp.id);
    return { value: emp.id, label: emp.name };
  });
  for (const emp of employees) {
    if (!nameById[emp.id]) {
      nameById[emp.id] = emp.name;
    }
  }

  const groups: NonNullable<SelectProps["options"]> = [];
  if ((categoryFilter === "all" || categoryFilter === "collab_agent") && agentOptions.length > 0) {
    groups.push({
      label: `智能体（${agentOptions.length}）`,
      options: agentOptions,
    });
  }
  if ((categoryFilter === "all" || categoryFilter === "assistant") && assistantOptions.length > 0) {
    groups.push({
      label: `助手模板（${assistantOptions.length}）`,
      options: assistantOptions,
    });
  }
  if ((categoryFilter === "all" || categoryFilter === "employee") && employeeOptions.length > 0) {
    groups.push({
      label: `执行终端（${employeeOptions.length}）`,
      options: employeeOptions,
    });
  }

  // Keep currently selected legacy/disabled/unknown ID selectable when showing all
  const trimmedSelected = selectedId?.trim();
  if (categoryFilter === "all" && trimmedSelected && !knownIds.has(trimmedSelected)) {
    const parsed = parseWorkflowExecutorRef(trimmedSelected);
    const fallbackLabel =
      nameById[trimmedSelected] ??
      (parsed?.kind === "collab_agent"
        ? `智能体（${parsed.id.slice(0, 8)}…）`
        : parsed?.kind === "assistant"
          ? `助手（${parsed.id.slice(0, 8)}…）`
          : `角色（${trimmedSelected.slice(0, 8)}…）`);
    groups.unshift({
      label: "当前绑定",
      options: [{ value: trimmedSelected, label: fallbackLabel }],
    });
  }

  const defaultExecutorId =
    employeeOptions[0]?.value ?? agentOptions[0]?.value ?? assistantOptions[0]?.value;

  return {
    options: groups,
    nameById,
    defaultExecutorId,
    counts: {
      collabAgent: agentOptions.length,
      assistant: assistantOptions.length,
      employee: employeeOptions.length,
    },
  };
}
