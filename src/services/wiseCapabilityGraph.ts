import type {
  EmployeeItem,
  WorkflowGraph,
  WorkflowTaskItem,
  WorkflowTemplateItem,
} from "../types";
import type { AssistantEntry } from "../types/assistant";
import type { CollabAgentSummary } from "../types/collaboration";
import type { UnifiedScheduledTask } from "./unifiedScheduledTasks";
import type { AgentAutomation } from "./collaboration/agentAutomations";
import { getWebhookBridgeInfo } from "./collaboration/agentAutomations";
import { parseWorkflowExecutorRef } from "../utils/workflowExecutorRef";
import { detectExternalSkillPaths, scanSkillPath } from "./skills";
import { listMcpServers, type McpServer } from "./mcp";
import {
  genericWsStatus,
  loadFeishuConfig,
  loadTelegramConfig,
  loadWecomConfig,
} from "./remoteChannels";
import { dingtalkStreamGatewayStatus } from "./dingtalkStreamGateway";
import { loadDingTalkEnterpriseBotConfig } from "./dingtalkEnterpriseBot";

export interface WiseSkillOption {
  id: string;
  name: string;
  location: string;
  source: string;
}

export interface WiseChannelStatusSnapshot {
  dingtalkConfigured?: boolean;
  feishuConfigured: boolean;
  wecomConfigured: boolean;
  telegramConfigured: boolean;
  dingtalkRunning: boolean;
  genericWsRunning: boolean;
  webhookBaseUrl: string | null;
  configuredOutboundCount: number;
  connectedGatewayCount: number;
}

export interface WiseAvailableCapabilities {
  skills: WiseSkillOption[];
  mcpServers: McpServer[];
  channels: WiseChannelStatusSnapshot;
}

export interface WorkflowCapabilityLinkSummary {
  workflowId: string;
  agentIds: string[];
  assistantIds: string[];
  employeeIds: string[];
  a2aAgentIds: string[];
  skillIds: string[];
  mcpServerIds: string[];
  notifyChannels: string[];
  scheduledTasks: UnifiedScheduledTask[];
  recentTasks: WorkflowTaskItem[];
  runningTaskCount: number;
}

export interface AgentWorkflowReference {
  workflowId: string;
  workflowName: string;
  nodeLabels: string[];
}

export interface AgentCapabilityLinkSummary {
  agentId: string;
  workflows: AgentWorkflowReference[];
  automations: AgentAutomation[];
}

export interface WiseCapabilityOverviewSnapshot {
  agentCount: number;
  enabledAgentCount: number;
  assistantCount: number;
  employeeCount: number;
  skillCount: number;
  mcpCount: number;
  workflowCount: number;
  publishedWorkflowCount: number;
  runningWorkflowTaskCount: number;
  totalWorkflowTaskCount: number;
  scheduledTaskCount: number;
  workflowBoundScheduleCount: number;
  agentAutomationCount: number;
  configuredChannelCount: number;
  webhookBridgeReady: boolean;
  worktreeReadyForReviewCount: number;
  worktreeActiveCount: number;
  incidentActiveCount: number;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function extractGraphCapabilities(graph: WorkflowGraph | null | undefined): {
  agentIds: string[];
  assistantIds: string[];
  employeeIds: string[];
  a2aAgentIds: string[];
  skillIds: string[];
  mcpServerIds: string[];
  notifyChannels: string[];
} {
  const agentIds = new Set<string>();
  const assistantIds = new Set<string>();
  const employeeIds = new Set<string>();
  const a2aAgentIds = new Set<string>();
  const skillIds = new Set<string>();
  const mcpServerIds = new Set<string>();
  const notifyChannels = new Set<string>();

  if (!graph?.nodes) {
    return {
      agentIds: [],
      assistantIds: [],
      employeeIds: [],
      a2aAgentIds: [],
      skillIds: [],
      mcpServerIds: [],
      notifyChannels: [],
    };
  }

  for (const node of graph.nodes) {
    const rawEmpId = typeof node.data.employeeId === "string" ? node.data.employeeId.trim() : "";
    if (rawEmpId) {
      const parsed = parseWorkflowExecutorRef(rawEmpId);
      if (parsed?.kind === "collab_agent") agentIds.add(parsed.id);
      else if (parsed?.kind === "assistant") assistantIds.add(parsed.id);
      else if (parsed?.kind === "a2a_agent") a2aAgentIds.add(parsed.id);
      else if (parsed?.kind === "employee") employeeIds.add(parsed.id);
    }

    for (const skillId of normalizeStringArray(node.data.skillIds)) {
      skillIds.add(skillId);
    }
    for (const serverId of normalizeStringArray(node.data.mcpServerIds)) {
      mcpServerIds.add(serverId);
    }

    if (node.type === "notify") {
      const ch = typeof node.data.notifyChannel === "string" && node.data.notifyChannel.trim()
        ? node.data.notifyChannel.trim()
        : "all";
      notifyChannels.add(ch);
    }
  }

  return {
    agentIds: [...agentIds],
    assistantIds: [...assistantIds],
    employeeIds: [...employeeIds],
    a2aAgentIds: [...a2aAgentIds],
    skillIds: [...skillIds],
    mcpServerIds: [...mcpServerIds],
    notifyChannels: [...notifyChannels],
  };
}

export function indexWorkflowCapabilityLinks(input: {
  templates: readonly WorkflowTemplateItem[];
  graphsByWorkflowId: Record<string, WorkflowGraph | undefined>;
  scheduledTasks: readonly UnifiedScheduledTask[];
  workflowTasks: readonly WorkflowTaskItem[];
}): Record<string, WorkflowCapabilityLinkSummary> {
  const result: Record<string, WorkflowCapabilityLinkSummary> = {};
  for (const tpl of input.templates) {
    const graph = input.graphsByWorkflowId[tpl.id];
    const extracted = extractGraphCapabilities(graph);
    const scheduled = input.scheduledTasks.filter(
      (entry) => entry.task.workflowId?.trim() === tpl.id,
    );
    const recentTasks = input.workflowTasks
      .filter((task) => task.workflowId === tpl.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const runningTaskCount = recentTasks.filter((task) => task.status === "in_progress").length;

    result[tpl.id] = {
      workflowId: tpl.id,
      ...extracted,
      scheduledTasks: scheduled,
      recentTasks,
      runningTaskCount,
    };
  }
  return result;
}

export function indexAgentCapabilityLinks(input: {
  agents: readonly Pick<CollabAgentSummary, "id">[];
  templates: readonly WorkflowTemplateItem[];
  graphsByWorkflowId: Record<string, WorkflowGraph | undefined>;
  automations: readonly AgentAutomation[];
}): Record<string, AgentCapabilityLinkSummary> {
  const result: Record<string, AgentCapabilityLinkSummary> = {};
  for (const agent of input.agents) {
    result[agent.id] = {
      agentId: agent.id,
      workflows: [],
      automations: [],
    };
  }

  for (const tpl of input.templates) {
    const graph = input.graphsByWorkflowId[tpl.id];
    if (!graph?.nodes) continue;
    const labelsByAgentId = new Map<string, string[]>();
    for (const node of graph.nodes) {
      const rawEmpId = typeof node.data.employeeId === "string" ? node.data.employeeId.trim() : "";
      if (!rawEmpId) continue;
      const parsed = parseWorkflowExecutorRef(rawEmpId);
      if (!parsed || parsed.kind !== "collab_agent") continue;
      const label = (typeof node.data.label === "string" && node.data.label.trim()) || node.id;
      const list = labelsByAgentId.get(parsed.id) ?? [];
      list.push(label);
      labelsByAgentId.set(parsed.id, list);
    }
    for (const [agentId, nodeLabels] of labelsByAgentId.entries()) {
      const bucket = result[agentId] ?? { agentId, workflows: [], automations: [] };
      bucket.workflows.push({
        workflowId: tpl.id,
        workflowName: tpl.name,
        nodeLabels,
      });
      result[agentId] = bucket;
    }
  }

  for (const automation of input.automations) {
    const agentId = automation.agentId?.trim();
    if (!agentId) continue;
    const bucket = result[agentId] ?? { agentId, workflows: [], automations: [] };
    bucket.automations.push(automation);
    result[agentId] = bucket;
  }

  return result;
}

export function summarizeWiseCapabilityOverview(input: {
  agents?: readonly CollabAgentSummary[];
  assistants?: readonly AssistantEntry[];
  employees?: readonly EmployeeItem[];
  skills?: readonly WiseSkillOption[];
  mcpServers?: readonly McpServer[];
  templates?: readonly WorkflowTemplateItem[];
  graphStatusByWorkflowId?: Record<string, string | undefined>;
  workflowTasks?: readonly WorkflowTaskItem[];
  scheduledTasks?: readonly UnifiedScheduledTask[];
  agentAutomations?: readonly AgentAutomation[];
  channels?: WiseChannelStatusSnapshot | null;
  worktreeReadyForReviewCount?: number;
  worktreeActiveCount?: number;
  incidentActiveCount?: number;
}): WiseCapabilityOverviewSnapshot {
  const agents = input.agents ?? [];
  const templates = input.templates ?? [];
  const graphStatus = input.graphStatusByWorkflowId ?? {};
  const workflowTasks = input.workflowTasks ?? [];
  const scheduledTasks = input.scheduledTasks ?? [];
  const channels = input.channels;

  const enabledAgentCount = agents.filter((item) => item.status === "enabled").length;
  const publishedWorkflowCount = templates.filter(
    (tpl) => (graphStatus[tpl.id] ?? "").toLowerCase() === "published",
  ).length;
  const runningWorkflowTaskCount = workflowTasks.filter((task) => task.status === "in_progress").length;
  const workflowBoundScheduleCount = scheduledTasks.filter((entry) => Boolean(entry.task.workflowId?.trim())).length;

  return {
    agentCount: agents.filter((item) => item.status !== "archived").length,
    enabledAgentCount,
    assistantCount: (input.assistants ?? []).length,
    employeeCount: (input.employees ?? []).length,
    skillCount: (input.skills ?? []).length,
    mcpCount: (input.mcpServers ?? []).filter((s) => s.enabled).length,
    workflowCount: templates.length,
    publishedWorkflowCount,
    runningWorkflowTaskCount,
    totalWorkflowTaskCount: workflowTasks.length,
    scheduledTaskCount: scheduledTasks.length,
    workflowBoundScheduleCount,
    agentAutomationCount: (input.agentAutomations ?? []).length,
    configuredChannelCount:
      (channels?.configuredOutboundCount ?? 0) + (channels?.connectedGatewayCount ?? 0),
    webhookBridgeReady: Boolean(channels?.webhookBaseUrl),
    worktreeReadyForReviewCount: input.worktreeReadyForReviewCount ?? 0,
    worktreeActiveCount: input.worktreeActiveCount ?? 0,
    incidentActiveCount: input.incidentActiveCount ?? 0,
  };
}

export async function loadWiseChannelStatusSnapshot(): Promise<WiseChannelStatusSnapshot> {
  const [dingtalkCfg, feishu, wecom, telegram, dingtalk, ws, bridge] = await Promise.all([
    loadDingTalkEnterpriseBotConfig().catch(() => null),
    loadFeishuConfig().catch(() => null),
    loadWecomConfig().catch(() => null),
    loadTelegramConfig().catch(() => null),
    dingtalkStreamGatewayStatus().catch(() => null),
    genericWsStatus().catch(() => null),
    getWebhookBridgeInfo().catch(() => null),
  ]);

  const dingtalkConfigured = Boolean(
    dingtalkCfg?.appKey?.trim() &&
      dingtalkCfg.appSecret?.trim() &&
      dingtalkCfg.robotCode?.trim() &&
      dingtalkCfg.defaultUserId?.trim(),
  );
  const feishuConfigured = Boolean(feishu?.webhookUrl?.trim());
  const wecomConfigured = Boolean(wecom?.webhookUrl?.trim());
  const telegramConfigured = Boolean(telegram?.botToken?.trim() && telegram?.defaultChatId?.trim());
  const dingtalkRunning = Boolean(dingtalk?.running);
  const genericWsRunning = Boolean(ws?.running);
  const webhookBaseUrl = bridge?.baseUrl?.trim() || null;

  return {
    dingtalkConfigured,
    feishuConfigured,
    wecomConfigured,
    telegramConfigured,
    dingtalkRunning,
    genericWsRunning,
    webhookBaseUrl,
    configuredOutboundCount: [dingtalkConfigured, feishuConfigured, wecomConfigured, telegramConfigured].filter(Boolean).length,
    connectedGatewayCount: [dingtalkRunning, genericWsRunning].filter(Boolean).length,
  };
}

export async function loadWiseInstalledSkills(): Promise<WiseSkillOption[]> {
  try {
    const paths = await detectExternalSkillPaths();
    const existingPaths = paths.filter((p) => p.exists && p.path.trim());
    const scannedGroups = await Promise.all(
      existingPaths.map((p) => scanSkillPath(p.path).catch(() => [])),
    );
    const byName = new Map<string, WiseSkillOption>();
    for (const group of scannedGroups) {
      for (const skill of group) {
        const name = skill.name.trim();
        if (!name || byName.has(name)) continue;
        byName.set(name, {
          id: name,
          name,
          location: skill.location,
          source: skill.source,
        });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  } catch {
    return [];
  }
}

export async function loadWiseAvailableCapabilities(): Promise<WiseAvailableCapabilities> {
  const [skills, mcpServers, channels] = await Promise.all([
    loadWiseInstalledSkills(),
    listMcpServers().catch(() => [] as McpServer[]),
    loadWiseChannelStatusSnapshot(),
  ]);
  return {
    skills,
    mcpServers,
    channels,
  };
}
