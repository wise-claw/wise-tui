import type { EmployeeItem } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { CollabAgentConfig } from "../types/collaboration";
import { parseWorkflowExecutorRef } from "../utils/workflowExecutorRef";
import { getCollabAgent } from "./collaboration";
import { getAssistantSystemPrompt, listAssistants } from "./assistants";
import { resolveTeamDispatchTargetEmployee } from "./workflowGraphHelpers";

const VALID_ENGINES = new Set<SessionExecutionEngine>([
  "claude",
  "codex-rpc",
  "gemini",
  "cursor",
  "deepseek",
  "codebuddy",
  "opencode",
  "qoder",
  "antigravity",
]);

export function resolveWorkflowExecutorEngine(rawEngine?: string | null): SessionExecutionEngine | undefined {
  const trimmed = rawEngine?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "codex" || trimmed === "codex-cli") return "codex-rpc";
  if (VALID_ENGINES.has(trimmed as SessionExecutionEngine)) {
    return trimmed as SessionExecutionEngine;
  }
  return undefined;
}

export function formatMountedCapabilitiesBlock(input: {
  skillIds?: readonly string[];
  mcpServerIds?: readonly string[];
}): string {
  const skills = (input.skillIds ?? []).map((s) => s.trim()).filter(Boolean);
  const mcps = (input.mcpServerIds ?? []).map((m) => m.trim()).filter(Boolean);
  if (skills.length === 0 && mcps.length === 0) return "";

  const lines: string[] = ["【本阶段挂载能力（Wise Skills / MCP）】"];
  if (skills.length > 0) {
    lines.push(`- 推荐/优先使用的技能（Skills）：${skills.join("、")}`);
  }
  if (mcps.length > 0) {
    lines.push(`- 关联 MCP 工具服务：${mcps.join("、")}`);
  }
  lines.push("请在执行本阶段任务时优先调用上述已挂载技能规范与 MCP 能力。");
  return lines.join("\n");
}

export function buildCollabAgentRuntimePreamble(input: {
  agentName: string;
  description?: string | null;
  config: Pick<CollabAgentConfig, "soulMd" | "agentsMd" | "skillBindings" | "mcpBindings">;
}): string {
  const sections: string[] = [`【执行智能体身份：${input.agentName}】`];
  if (input.description?.trim()) {
    sections.push(`角色简介：${input.description.trim()}`);
  }
  if (input.config.soulMd?.trim()) {
    sections.push(`### 角色设定（SOUL）\n${input.config.soulMd.trim()}`);
  }
  if (input.config.agentsMd?.trim()) {
    sections.push(`### 工作准则（AGENTS）\n${input.config.agentsMd.trim()}`);
  }
  const skillNames = (input.config.skillBindings ?? []).map((s) => s.label || s.id).filter(Boolean);
  const mcpNames = (input.config.mcpBindings ?? []).map((m) => m.label || m.serverId).filter(Boolean);
  if (skillNames.length > 0 || mcpNames.length > 0) {
    const bound = formatMountedCapabilitiesBlock({
      skillIds: skillNames,
      mcpServerIds: mcpNames,
    });
    if (bound) sections.push(bound);
  }
  return sections.join("\n\n");
}

export function buildAssistantRuntimePreamble(input: {
  assistantName: string;
  description?: string | null;
  systemPrompt?: string | null;
}): string {
  const sections: string[] = [`【执行助手角色：${input.assistantName}】`];
  if (input.description?.trim()) {
    sections.push(`角色简介：${input.description.trim()}`);
  }
  if (input.systemPrompt?.trim()) {
    sections.push(`### 助手系统指令\n${input.systemPrompt.trim()}`);
  }
  return sections.join("\n\n");
}

export function combineExecutorPreambleWithDispatchInput(
  preamble: string | undefined,
  dispatchInput: string,
): string {
  const cleanPreamble = preamble?.trim();
  const cleanInput = dispatchInput.trim();
  if (!cleanPreamble) return cleanInput;
  if (!cleanInput) return cleanPreamble;
  return `${cleanPreamble}\n\n────────────────\n\n${cleanInput}`;
}

export interface ResolvedWorkflowDispatchExecutor {
  kind: "employee" | "agent" | "assistant";
  employee: EmployeeItem;
  preamble?: string;
  preferredEngine?: SessionExecutionEngine;
}

export async function resolveWorkflowDispatchExecutor(input: {
  dispatch: { employeeId?: string; employeeName: string };
  employees: EmployeeItem[];
  pendingEmployees: Array<{ employeeId: string; name: string }>;
}): Promise<ResolvedWorkflowDispatchExecutor | null> {
  const rawId = input.dispatch.employeeId?.trim() ?? "";
  const parsed = parseWorkflowExecutorRef(rawId);

  if (parsed?.kind === "collab_agent" && parsed.id) {
    try {
      const detail = await getCollabAgent(parsed.id);
      const agentConfig = detail.activeRevision?.config ?? detail.profile.draft;
      const name = detail.profile.name?.trim() || input.dispatch.employeeName.trim() || parsed.id;
      const preferredEngine = resolveWorkflowExecutorEngine(agentConfig.engineId);
      const preamble = buildCollabAgentRuntimePreamble({
        agentName: name,
        description: detail.profile.description,
        config: agentConfig,
      });
      const syntheticEmployee: EmployeeItem = {
        id: rawId,
        name: `智能体:${name}`,
        agentType: agentConfig.engineId || "claude",
        enabled: true,
        displayOrder: 0,
        repositoryIds: [],
        projectIds: [],
        createdAt: detail.profile.createdAt ?? Date.now(),
        updatedAt: detail.profile.updatedAt ?? Date.now(),
      };
      return {
        kind: "agent",
        employee: syntheticEmployee,
        preamble,
        preferredEngine,
      };
    } catch {
      return null;
    }
  }

  if (parsed?.kind === "assistant" && parsed.id) {
    try {
      const all = await listAssistants();
      const matched = all.find((item) => item.id === parsed.id);
      if (!matched) return null;
      const systemPrompt = await getAssistantSystemPrompt(matched.id).catch(() => "");
      const name = matched.name?.trim() || input.dispatch.employeeName.trim() || parsed.id;
      const preferredEngine = resolveWorkflowExecutorEngine(matched.engineId);
      const preamble = buildAssistantRuntimePreamble({
        assistantName: name,
        description: matched.description,
        systemPrompt,
      });
      const syntheticEmployee: EmployeeItem = {
        id: rawId,
        name: `助手:${name}`,
        agentType: matched.engineId || "claude",
        enabled: true,
        displayOrder: 0,
        repositoryIds: [],
        projectIds: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      return {
        kind: "assistant",
        employee: syntheticEmployee,
        preamble,
        preferredEngine,
      };
    } catch {
      return null;
    }
  }

  const legacyEmployee = resolveTeamDispatchTargetEmployee(
    input.dispatch,
    input.employees,
    input.pendingEmployees,
  );
  if (!legacyEmployee) return null;
  return {
    kind: "employee",
    employee: legacyEmployee,
    preferredEngine: resolveWorkflowExecutorEngine(legacyEmployee.agentType),
  };
}
