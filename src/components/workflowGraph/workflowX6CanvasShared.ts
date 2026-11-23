/**
 * Shared X6 workflow canvas types and graph ↔ snapshot helpers used by
 * WorkflowConfigModal and read-only viewers (e.g. progress monitor).
 */
import { Graph, type Node as X6Node } from "@antv/x6";
import type { WorkflowGraph, WorkflowGraphNodeData, WorkflowStageOutcomeCriterion, WorkflowVariableDefinition } from "../../types";
import type { WorkflowBranchCondition } from "../../types/workflowBranch";
import { DEFAULT_WORKFLOW_BRANCH_CONDITIONS } from "../../types/workflowBranch";
import { normalizeWorkflowVariables } from "../../utils/workflowVariables";
import { normalizeBranchConditions, summarizeBranchCondition } from "../../services/workflowBranchEvaluation";
import { codeConfigFromNodeData, summarizeCodeConfig } from "../../services/workflowCodeExecution";
import { knowledgeConfigFromNodeData, summarizeKnowledgeConfig } from "../../services/workflowKnowledgeRetrieval";
import { promptConfigFromNodeData, summarizePromptConfig } from "../../services/workflowPromptTemplate";
import { normalizeWorkflowStageOutcomeCriteria } from "../../utils/workflowStageOutcomeCriteria";
import { normalizeLoopExitConditions, normalizeLoopMaxIterations, summarizeLoopConfig } from "../../services/workflowLoop";
import { normalizeStageTaskBasisRefsFromNodeData } from "../../services/workflowGraphRuntime";
import { normalizeVariableAssignments, summarizeVariableAssignments } from "../../services/workflowVariableAssign";
import { httpConfigFromNodeData, summarizeHttpConfig } from "../../services/workflowHttpRequest";
import { humanConfigFromNodeData, summarizeHumanConfig } from "../../services/workflowHumanApproval";
import { notifyConfigFromNodeData, summarizeNotifyConfig } from "../../services/workflowChannelNotify";
import { endOutputConfigFromNodeData } from "../../services/workflowEndOutput";
import {
  DEFAULT_WORKFLOW_HTTP_CONFIG,
  DEFAULT_WORKFLOW_HUMAN_CONFIG,
  DEFAULT_WORKFLOW_NOTIFY_CONFIG,
  type WorkflowEndOutputVariable,
  type WorkflowHttpHeader,
  type WorkflowHttpMethod,
  type WorkflowHumanApprovalMode,
  type WorkflowNoteColor,
  type WorkflowNotifyChannel,
  type WorkflowVariableAssignment,
} from "../../types/workflowNodes";

export type MaterialTheme = "blue" | "green" | "orange" | "purple" | "cyan" | "magenta" | "amber" | "slate";

export interface MaterialItem {
  key: string;
  iconText: string;
  title: string;
  desc: string;
  inputPlaceholder: string;
  theme: MaterialTheme;
}

export interface CanvasNodeItem {
  id: string;
  kind: "start" | "material" | "end" | "loop";
  x: number;
  y: number;
  title: string;
  materialKey?: string;
  theme?: MaterialTheme;
  stageTask?: string;
  employeeId?: string;
  skillIds?: string[];
  mcpServerIds?: string[];
  stageSuccessCriteria?: WorkflowStageOutcomeCriterion[];
  stageTaskBasisRefs?: string[];
  stageTaskBasisRef?: string;
  acceptanceEnabled?: boolean;
  acceptanceCriteria?: string;
  promptTemplate?: string;
  promptMessages?: import("../../types/workflowPrompt").WorkflowPromptMessage[];
  promptInjectionMode?: import("../../types/workflowPrompt").WorkflowPromptInjectionMode;
  promptRequireAcknowledgement?: boolean;
  knowledgeQuery?: string;
  knowledgeSearchMode?: import("../../types/workflowKnowledge").WorkflowKnowledgeSearchMode;
  knowledgeNodeKinds?: import("../../types/workflowKnowledge").WorkflowKnowledgeNodeKindFilter[];
  knowledgeTopK?: number;
  knowledgeSubgraphHop?: number;
  knowledgeSubgraphDirection?: import("../../types/workflowKnowledge").WorkflowKnowledgeSubgraphDirection;
  knowledgePathPrefix?: string;
  knowledgeOutputMode?: import("../../types/workflowKnowledge").WorkflowKnowledgeOutputMode;
  knowledgeRequireCitation?: boolean;
  knowledgeOutputVariable?: string;
  knowledgeSupplementQueries?: string[];
  codeScript?: string;
  codeMode?: import("../../types/workflowCode").WorkflowCodeExecutionMode;
  codeLanguage?: import("../../types/workflowCode").WorkflowCodeLanguage;
  codeSource?: string;
  codeInputBindings?: import("../../types/workflowCode").WorkflowCodeInputBinding[];
  codeOutputVariables?: import("../../types/workflowCode").WorkflowCodeOutputVariable[];
  codeRequireStructuredOutput?: boolean;
  codeWorkingDirectory?: string;
  codeTimeoutSeconds?: number;
  branchCriteria?: string;
  branchConditions?: WorkflowBranchCondition[];
  workflowVariables?: WorkflowVariableDefinition[];
  loopVariables?: WorkflowVariableDefinition[];
  loopExitConditions?: WorkflowBranchCondition[];
  loopMaxIterations?: number;
  variableAssignments?: WorkflowVariableAssignment[];
  httpMethod?: WorkflowHttpMethod;
  httpUrl?: string;
  httpHeaders?: WorkflowHttpHeader[];
  httpBody?: string;
  httpTimeoutSeconds?: number;
  httpResponseVariable?: string;
  httpContinueOnError?: boolean;
  humanPrompt?: string;
  humanApprovalMode?: WorkflowHumanApprovalMode;
  humanAssigneeHint?: string;
  humanTimeoutMinutes?: number;
  endOutputTemplate?: string;
  endOutputVariables?: WorkflowEndOutputVariable[];
  notifyChannel?: WorkflowNotifyChannel;
  notifyTitle?: string;
  notifyMessage?: string;
  notifyContinueOnError?: boolean;
  noteText?: string;
  noteColor?: WorkflowNoteColor;
  passthroughData?: Record<string, unknown>;
}

export interface CanvasEdgeItem {
  id: string;
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
  label?: string;
}

export interface CanvasSnapshot {
  nodes: CanvasNodeItem[];
  edges: CanvasEdgeItem[];
}

export function normalizeCanvasSnapshot(snapshot: CanvasSnapshot): CanvasSnapshot {
  const startNodes = snapshot.nodes.filter((node) => node.kind === "start");
  const endNodes = snapshot.nodes.filter((node) => node.kind === "end");
  const loopNodes = snapshot.nodes.filter((node) => node.kind === "loop");
  const materialNodes = snapshot.nodes.filter((node) => node.kind === "material");

  const canonicalStart = startNodes[0];
  const canonicalEnd = endNodes[0];

  const remap = new Map<string, string>();
  if (canonicalStart) {
    startNodes.slice(1).forEach((node) => remap.set(node.id, canonicalStart.id));
  }
  if (canonicalEnd) {
    endNodes.slice(1).forEach((node) => remap.set(node.id, canonicalEnd.id));
  }

  const nodes: CanvasNodeItem[] = [...materialNodes, ...loopNodes];
  if (canonicalStart) nodes.unshift(canonicalStart);
  if (canonicalEnd) nodes.push(canonicalEnd);
  const nodeIdSet = new Set(nodes.map((node) => node.id));
  const edgeKeySet = new Set<string>();
  const edges = snapshot.edges
    .map((edge) => ({
      ...edge,
      source: remap.get(edge.source) ?? edge.source,
      target: remap.get(edge.target) ?? edge.target,
    }))
    .filter((edge) => edge.source && edge.target && nodeIdSet.has(edge.source) && nodeIdSet.has(edge.target))
    .filter((edge) => {
      const key = `${edge.source}:${edge.sourcePort ?? ""}->${edge.target}:${edge.targetPort ?? ""}`;
      if (edgeKeySet.has(key)) return false;
      edgeKeySet.add(key);
      return true;
    });

  return { nodes, edges };
}

export const MATERIAL_NODE_WIDTH = 204;
export const MATERIAL_NODE_HEIGHT = 78;
export const FLOW_NODE_WIDTH = 128;
export const FLOW_NODE_HEIGHT = 52;
export const EMPLOYEE_NODE_HEIGHT = 124;
export const EMPLOYEE_NODE_HEIGHT_WITH_ACCEPTANCE = 148;
export const EMPLOYEE_NODE_HEIGHT_STAGE_SUCCESS_EXTRA = 22;
export const EMPLOYEE_NODE_HEIGHT_TASK_BASIS_EXTRA = 18;

export const LOOP_NODE_WIDTH = 240;
export const LOOP_NODE_HEIGHT = 96;

export const MATERIALS: Record<string, MaterialItem> = {
  start: {
    key: "start",
    iconText: "S",
    title: "开始",
    desc: "流程入口，可定义工作流变量。",
    inputPlaceholder: "",
    theme: "blue",
  },
  end: {
    key: "end",
    iconText: "E",
    title: "结束",
    desc: "流程结束节点。",
    inputPlaceholder: "",
    theme: "orange",
  },
  employee: {
    key: "employee",
    iconText: "AGT",
    title: "Agent",
    desc: "指派角色执行阶段任务。",
    inputPlaceholder: "输入阶段任务",
    theme: "green",
  },
  gateway: {
    key: "gateway",
    iconText: "GW",
    title: "验收网关",
    desc: "执行并验收上阶段成果，支持通过/驳回分支。",
    inputPlaceholder: "输入评判标准",
    theme: "green",
  },
  branch: {
    key: "branch",
    iconText: "IF",
    title: "条件分支",
    desc: "按条件路由：验收、变量规则或表达式，支持多出口。",
    inputPlaceholder: "分支说明（可选）",
    theme: "purple",
  },
  loop: {
    key: "loop",
    iconText: "∞",
    title: "循环",
    desc: "重复执行循环体内节点，支持终止条件与最大次数。",
    inputPlaceholder: "",
    theme: "purple",
  },
  prompt: {
    key: "prompt",
    iconText: "TPL",
    title: "提示词模板",
    desc: "多段 System/User/Assistant 消息，支持变量与派发预览。",
    inputPlaceholder: "输入提示词模板",
    theme: "cyan",
  },
  knowledge: {
    key: "knowledge",
    iconText: "KB",
    title: "知识检索",
    desc: "配置检索策略、图谱过滤与输出格式后注入检索说明。",
    inputPlaceholder: "输入检索关键词或问题",
    theme: "cyan",
  },
  code: {
    key: "code",
    iconText: "RUN",
    title: "代码执行",
    desc: "配置命令/脚本、变量映射与输出结构后注入执行说明。",
    inputPlaceholder: "输入脚本或命令说明",
    theme: "magenta",
  },
  human: {
    key: "human",
    iconText: "HITL",
    title: "人工审批",
    desc: "暂停等待人工确认或审批，支持通过/驳回双出口。",
    inputPlaceholder: "输入审批说明",
    theme: "amber",
  },
  variable: {
    key: "variable",
    iconText: "SET",
    title: "变量赋值",
    desc: "在运行时设置、追加或清空工作流变量，驱动分支与循环。",
    inputPlaceholder: "",
    theme: "cyan",
  },
  http: {
    key: "http",
    iconText: "API",
    title: "HTTP 请求",
    desc: "调用外部 Webhook 或 REST API，支持变量替换与响应绑定。",
    inputPlaceholder: "https://api.example.com/webhook",
    theme: "blue",
  },
  notify: {
    key: "notify",
    iconText: "MSG",
    title: "通道通知",
    desc: "通过 Wise 已配置的飞书 / 企微 / Telegram 推送结果或审批提醒。",
    inputPlaceholder: "输入通知内容",
    theme: "orange",
  },
  note: {
    key: "note",
    iconText: "NOTE",
    title: "画布便签",
    desc: "添加流程注释与分区说明，不影响运行时执行。",
    inputPlaceholder: "输入备注说明",
    theme: "slate",
  },
};

export const MATERIAL_KEYS = Object.keys(MATERIALS);

export function isAgentMaterialKey(materialKey: string | undefined): boolean {
  return materialKey === "employee" || materialKey === "gateway";
}

export function isTransformGraphMaterialKey(materialKey: string | undefined): boolean {
  return (
    materialKey === "prompt" ||
    materialKey === "knowledge" ||
    materialKey === "code" ||
    materialKey === "branch" ||
    materialKey === "variable" ||
    materialKey === "http" ||
    materialKey === "human" ||
    materialKey === "notify" ||
    materialKey === "note"
  );
}

export function defaultTitleForMaterialKey(materialKey: string): string {
  if (materialKey === "employee") return "智能体阶段";
  if (materialKey === "gateway") return "验收网关";
  return MATERIALS[materialKey]?.title ?? "节点";
}

export function defaultNodeFieldsForMaterial(materialKey: string): Partial<CanvasNodeItem> {
  if (materialKey === "gateway") {
    return { acceptanceEnabled: true };
  }
  if (materialKey === "branch") {
    return {
      branchConditions: DEFAULT_WORKFLOW_BRANCH_CONDITIONS.map((item) => ({
        ...item,
        rules: item.rules.map((rule) => ({ ...rule })),
      })),
    };
  }
  if (materialKey === "loop") {
    return {
      loopMaxIterations: 10,
      loopVariables: [],
      loopExitConditions: [],
    };
  }
  if (materialKey === "variable") {
    return {
      variableAssignments: [{ id: `va-${Date.now()}`, variable: "status", operation: "set", value: "ready" }],
    };
  }
  if (materialKey === "http") {
    return {
      httpMethod: DEFAULT_WORKFLOW_HTTP_CONFIG.method,
      httpUrl: "",
      httpHeaders: DEFAULT_WORKFLOW_HTTP_CONFIG.headers.map((h) => ({ ...h })),
      httpBody: '{\n  "content": "{{last_output}}"\n}',
      httpTimeoutSeconds: DEFAULT_WORKFLOW_HTTP_CONFIG.timeoutSeconds,
      httpResponseVariable: DEFAULT_WORKFLOW_HTTP_CONFIG.responseVariable,
      httpContinueOnError: false,
    };
  }
  if (materialKey === "human") {
    return {
      humanPrompt: DEFAULT_WORKFLOW_HUMAN_CONFIG.prompt,
      humanApprovalMode: DEFAULT_WORKFLOW_HUMAN_CONFIG.approvalMode,
      humanAssigneeHint: "",
      humanTimeoutMinutes: DEFAULT_WORKFLOW_HUMAN_CONFIG.timeoutMinutes,
    };
  }
  if (materialKey === "notify") {
    return {
      notifyChannel: DEFAULT_WORKFLOW_NOTIFY_CONFIG.channel,
      notifyTitle: DEFAULT_WORKFLOW_NOTIFY_CONFIG.title,
      notifyMessage: DEFAULT_WORKFLOW_NOTIFY_CONFIG.message,
      notifyContinueOnError: DEFAULT_WORKFLOW_NOTIFY_CONFIG.continueOnError,
    };
  }
  if (materialKey === "note") {
    return {
      noteText: "在此记录该流程区域的设计说明或注意事项。",
      noteColor: "yellow",
    };
  }
  return {};
}

export function createDefaultCanvasSnapshot(): CanvasSnapshot {
  return {
    nodes: [],
    edges: [],
  };
}

/** 新建工作流时的默认起步骨架：开始 → 智能体阶段 → 结束 */
export function createStarterCanvasSnapshot(fallbackEmployeeId?: string): CanvasSnapshot {
  const startId = `start-${crypto.randomUUID().slice(0, 8)}`;
  const agentId = `node-employee-${crypto.randomUUID().slice(0, 8)}`;
  const endId = `end-${crypto.randomUUID().slice(0, 8)}`;
  return {
    nodes: [
      {
        id: startId,
        kind: "start",
        title: "开始",
        x: 80,
        y: 180,
        workflowVariables: [],
      },
      {
        id: agentId,
        kind: "material",
        materialKey: "employee",
        theme: "green",
        title: "执行阶段",
        stageTask: "根据输入的任务要求完成分析与交付。",
        employeeId: fallbackEmployeeId,
        acceptanceEnabled: false,
        x: 310,
        y: 144,
      },
      {
        id: endId,
        kind: "end",
        title: "结束",
        x: 610,
        y: 180,
        endOutputTemplate: "{{last_output}}",
        endOutputVariables: [],
      },
    ],
    edges: [
      {
        id: `edge-${crypto.randomUUID().slice(0, 8)}`,
        source: startId,
        target: agentId,
        sourcePort: "right",
        targetPort: "left",
      },
      {
        id: `edge-${crypto.randomUUID().slice(0, 8)}`,
        source: agentId,
        target: endId,
        sourcePort: "right",
        targetPort: "left",
      },
    ],
  };
}

function graphNodeTypeToMaterialKey(node: { type: string; data: WorkflowGraphNodeData }): string {
  const fromData = typeof node.data.materialKey === "string" ? node.data.materialKey.trim() : "";
  if (fromData && MATERIALS[fromData]) return fromData;
  switch (node.type) {
    case "prompt":
      return "prompt";
    case "knowledge":
      return "knowledge";
    case "code":
      return "code";
    case "branch":
      return "branch";
    case "loop":
      return "loop";
    case "variable":
      return "variable";
    case "http":
      return "http";
    case "human":
      return "human";
    case "notify":
      return "notify";
    case "note":
      return "note";
    default:
      return "employee";
  }
}

export function workflowGraphToCanvasSnapshot(graph: WorkflowGraph | null | undefined): CanvasSnapshot {
  if (!graph || graph.nodes.length === 0) return createDefaultCanvasSnapshot();
  const nodes: CanvasNodeItem[] = graph.nodes.map((node, index) => {
    if (node.type === "start") {
      return {
        id: node.id,
        kind: "start",
        title: node.data.label || "开始",
        x: node.position.x,
        y: node.position.y,
        workflowVariables: normalizeWorkflowVariables(node.data.workflowVariables),
        passthroughData: omitGraphNodeMappedData(node.data, "start"),
      };
    }
    if (node.type === "end") {
      const endConfig = endOutputConfigFromNodeData(node.data);
      return {
        id: node.id,
        kind: "end",
        title: node.data.label || "结束",
        x: node.position.x,
        y: node.position.y,
        endOutputTemplate: endConfig.outputTemplate,
        endOutputVariables: endConfig.outputVariables,
        passthroughData: omitGraphNodeMappedData(node.data, "end"),
      };
    }
    if (node.type === "loop") {
      return {
        id: node.id,
        kind: "loop",
        title: node.data.label || "循环",
        x: node.position.x,
        y: node.position.y,
        loopVariables: normalizeWorkflowVariables(node.data.loopVariables),
        loopExitConditions: normalizeLoopExitConditions(node.data.loopExitConditions),
        loopMaxIterations: normalizeLoopMaxIterations(node.data.loopMaxIterations),
        passthroughData: omitGraphNodeMappedData(node.data, "loop"),
      };
    }
    const key = graphNodeTypeToMaterialKey(node);
    const promptConfig = key === "prompt" ? promptConfigFromNodeData(node.data) : null;
    const codeConfig = key === "code" ? codeConfigFromNodeData(node.data) : null;
    const knowledgeConfig = key === "knowledge" ? knowledgeConfigFromNodeData(node.data) : null;
    const httpConfig = key === "http" ? httpConfigFromNodeData(node.data) : null;
    const humanConfig = key === "human" ? humanConfigFromNodeData(node.data) : null;
    const notifyConfig = key === "notify" ? notifyConfigFromNodeData(node.data) : null;
    const skillIds = Array.isArray(node.data.skillIds)
      ? node.data.skillIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : undefined;
    const mcpServerIds = Array.isArray(node.data.mcpServerIds)
      ? node.data.mcpServerIds.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : undefined;
    return {
      id: node.id,
      kind: "material",
      title: node.data.label || `节点${index + 1}`,
      materialKey: key,
      theme: MATERIALS[key]?.theme ?? MATERIALS.employee.theme,
      stageTask: typeof node.data.employeePrompt === "string" ? node.data.employeePrompt : "",
      employeeId: typeof node.data.employeeId === "string" ? node.data.employeeId : undefined,
      ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
      ...(mcpServerIds && mcpServerIds.length > 0 ? { mcpServerIds } : {}),
      stageSuccessCriteria: normalizeWorkflowStageOutcomeCriteria(node.data.stageSuccessCriteria),
      stageTaskBasisRefs: normalizeStageTaskBasisRefsFromNodeData(node.data as WorkflowGraphNodeData),
      acceptanceEnabled: typeof node.data.conditionElsePrompt === "string" ? node.data.conditionElsePrompt === "acceptance_enabled" : false,
      acceptanceCriteria: typeof node.data.conditionIfPrompt === "string" && node.data.conditionIfPrompt !== "rollback" ? node.data.conditionIfPrompt : "",
      promptTemplate: promptConfig ? promptConfig.messages.map((m) => m.content).join("\n\n") : typeof node.data.promptTemplate === "string" ? node.data.promptTemplate : "",
      ...(promptConfig
        ? {
            promptMessages: promptConfig.messages,
            promptInjectionMode: promptConfig.injectionMode,
            promptRequireAcknowledgement: promptConfig.requireAcknowledgement,
          }
        : {}),
      knowledgeQuery: knowledgeConfig ? knowledgeConfig.query : typeof node.data.knowledgeQuery === "string" ? node.data.knowledgeQuery : "",
      ...(knowledgeConfig
        ? {
            knowledgeSearchMode: knowledgeConfig.searchMode,
            knowledgeNodeKinds: knowledgeConfig.nodeKinds,
            knowledgeTopK: knowledgeConfig.topK,
            knowledgeSubgraphHop: knowledgeConfig.subgraphHop,
            knowledgeSubgraphDirection: knowledgeConfig.subgraphDirection,
            knowledgeOutputMode: knowledgeConfig.outputMode,
            knowledgeRequireCitation: knowledgeConfig.requireCitation,
            knowledgeSupplementQueries: knowledgeConfig.supplementQueries,
            ...(knowledgeConfig.pathPrefix ? { knowledgePathPrefix: knowledgeConfig.pathPrefix } : {}),
            ...(knowledgeConfig.outputVariable ? { knowledgeOutputVariable: knowledgeConfig.outputVariable } : {}),
          }
        : {}),
      codeScript: codeConfig ? codeConfig.source : typeof node.data.codeScript === "string" ? node.data.codeScript : "",
      ...(codeConfig
        ? {
            codeMode: codeConfig.mode,
            codeLanguage: codeConfig.language,
            codeSource: codeConfig.source,
            codeInputBindings: codeConfig.inputBindings,
            codeOutputVariables: codeConfig.outputVariables,
            codeRequireStructuredOutput: codeConfig.requireStructuredOutput,
            ...(codeConfig.workingDirectory ? { codeWorkingDirectory: codeConfig.workingDirectory } : {}),
            ...(codeConfig.timeoutSeconds ? { codeTimeoutSeconds: codeConfig.timeoutSeconds } : {}),
          }
        : {}),
      branchCriteria: typeof node.data.branchCriteria === "string" ? node.data.branchCriteria : "",
      branchConditions: normalizeBranchConditions(node.data.branchConditions),
      ...(key === "variable"
        ? { variableAssignments: normalizeVariableAssignments(node.data.variableAssignments) }
        : {}),
      ...(httpConfig
        ? {
            httpMethod: httpConfig.method,
            httpUrl: httpConfig.url,
            httpHeaders: httpConfig.headers,
            httpBody: httpConfig.body,
            httpTimeoutSeconds: httpConfig.timeoutSeconds,
            httpResponseVariable: httpConfig.responseVariable,
            httpContinueOnError: httpConfig.continueOnError,
          }
        : {}),
      ...(humanConfig
        ? {
            humanPrompt: humanConfig.prompt,
            humanApprovalMode: humanConfig.approvalMode,
            humanAssigneeHint: humanConfig.assigneeHint,
            humanTimeoutMinutes: humanConfig.timeoutMinutes,
          }
        : {}),
      ...(notifyConfig
        ? {
            notifyChannel: notifyConfig.channel,
            notifyTitle: notifyConfig.title,
            notifyMessage: notifyConfig.message,
            notifyContinueOnError: notifyConfig.continueOnError,
          }
        : {}),
      ...(key === "note"
        ? {
            noteText: typeof node.data.noteText === "string" ? node.data.noteText : "",
            noteColor: (node.data.noteColor as WorkflowNoteColor | undefined) ?? "yellow",
          }
        : {}),
      passthroughData: omitGraphNodeMappedData(node.data, "material"),
      x: node.position.x,
      y: node.position.y,
    };
  });
  const edges = graph.edges.map((edge, index) => {
    const rawSource = edge.source as unknown;
    const rawTarget = edge.target as unknown;
    const sourceObj = rawSource && typeof rawSource === "object" ? (rawSource as Record<string, unknown>) : null;
    const targetObj = rawTarget && typeof rawTarget === "object" ? (rawTarget as Record<string, unknown>) : null;
    const source =
      typeof rawSource === "string"
        ? rawSource
        : sourceObj && typeof sourceObj.cell === "string"
          ? sourceObj.cell
          : "";
    const target =
      typeof rawTarget === "string"
        ? rawTarget
        : targetObj && typeof targetObj.cell === "string"
          ? targetObj.cell
          : "";
    const sourcePort =
      (typeof edge.sourceHandle === "string" && edge.sourceHandle) ||
      (sourceObj && typeof sourceObj.port === "string" ? sourceObj.port : undefined) ||
      (edge.data && typeof edge.data.sourcePort === "string" ? edge.data.sourcePort : undefined);
    const targetPort =
      (typeof edge.targetHandle === "string" && edge.targetHandle) ||
      (targetObj && typeof targetObj.port === "string" ? targetObj.port : undefined) ||
      (edge.data && typeof edge.data.targetPort === "string" ? edge.data.targetPort : undefined);
    return {
      id: edge.id || `edge-${index + 1}`,
      source,
      target,
      sourcePort,
      targetPort,
      label: typeof edge.label === "string" ? edge.label : typeof edge.data?.label === "string" ? edge.data.label : undefined,
    };
  });
  return normalizeCanvasSnapshot({ nodes, edges });
}

function omitGraphNodeMappedData(
  data: WorkflowGraphNodeData,
  kind: CanvasNodeItem["kind"],
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...data };
  delete out.label;
  if (kind === "start") {
    delete out.workflowVariables;
  }
  if (kind === "end") {
    delete out.endOutputTemplate;
    delete out.endOutputVariables;
  }
  if (kind === "loop") {
    delete out.loopVariables;
    delete out.loopExitConditions;
    delete out.loopMaxIterations;
    delete out.materialKey;
  }
  if (kind === "material") {
    delete out.materialKey;
    delete out.employeePrompt;
    delete out.employeeId;
    delete out.skillIds;
    delete out.mcpServerIds;
    delete out.conditionIfPrompt;
    delete out.conditionElsePrompt;
    delete out.stageSuccessCriteria;
    delete out.stageTaskBasisRefs;
    delete out.stageTaskBasisRef;
    delete out.promptTemplate;
    delete out.promptMessages;
    delete out.promptInjectionMode;
    delete out.promptRequireAcknowledgement;
    delete out.knowledgeQuery;
    delete out.knowledgeSearchMode;
    delete out.knowledgeNodeKinds;
    delete out.knowledgeTopK;
    delete out.knowledgeSubgraphHop;
    delete out.knowledgeSubgraphDirection;
    delete out.knowledgePathPrefix;
    delete out.knowledgeOutputMode;
    delete out.knowledgeRequireCitation;
    delete out.knowledgeOutputVariable;
    delete out.knowledgeSupplementQueries;
    delete out.codeScript;
    delete out.codeMode;
    delete out.codeLanguage;
    delete out.codeSource;
    delete out.codeInputBindings;
    delete out.codeOutputVariables;
    delete out.codeRequireStructuredOutput;
    delete out.codeWorkingDirectory;
    delete out.codeTimeoutSeconds;
    delete out.branchCriteria;
    delete out.branchConditions;
    delete out.variableAssignments;
    delete out.httpMethod;
    delete out.httpUrl;
    delete out.httpHeaders;
    delete out.httpBody;
    delete out.httpTimeoutSeconds;
    delete out.httpResponseVariable;
    delete out.httpContinueOnError;
    delete out.humanPrompt;
    delete out.humanApprovalMode;
    delete out.humanAssigneeHint;
    delete out.humanTimeoutMinutes;
    delete out.notifyChannel;
    delete out.notifyTitle;
    delete out.notifyMessage;
    delete out.notifyContinueOnError;
    delete out.noteText;
    delete out.noteColor;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function getMaterialNodeStyle(theme: MaterialTheme) {
  if (theme === "green") return { body: "#E6FFFB", border: "#13C2C2", text: "#006D75" };
  if (theme === "orange") return { body: "#FFF7E6", border: "#FA8C16", text: "#AD4E00" };
  if (theme === "purple") return { body: "#F9F0FF", border: "#9254DE", text: "#531DAB" };
  if (theme === "cyan") return { body: "#E6FFFB", border: "#36CFC9", text: "#08979C" };
  if (theme === "magenta") return { body: "#FFF0F6", border: "#EB2F96", text: "#9E1068" };
  if (theme === "amber") return { body: "#FFFBE6", border: "#FAAD14", text: "#AD6800" };
  if (theme === "slate") return { body: "#F5F7FA", border: "#8C9BAB", text: "#434E5E" };
  return { body: "#F0F5FF", border: "#5F95FF", text: "#1D39C4" };
}

export function getNoteNodeStyle(color: WorkflowNoteColor = "yellow") {
  if (color === "blue") return { fill: "#F0F7FF", stroke: "#91CAFF", title: "#0958D9", body: "#1D39C4" };
  if (color === "green") return { fill: "#F6FFED", stroke: "#B7EB8F", title: "#389E0D", body: "#237804" };
  if (color === "pink") return { fill: "#FFF0F6", stroke: "#FFADD2", title: "#C41D7F", body: "#9E1068" };
  return { fill: "#FFFBE6", stroke: "#FFE58F", title: "#AD6800", body: "#614700" };
}

export const NOTE_NODE_WIDTH = 220;
export const NOTE_NODE_HEIGHT = 112;

export function summarizePassthroughNode(node: Partial<CanvasNodeItem>): string {
  const materialKey = node.materialKey;
  if (materialKey === "prompt") {
    const config = promptConfigFromNodeData({
      label: node.title || "",
      promptTemplate: node.promptTemplate,
      promptMessages: node.promptMessages,
      promptInjectionMode: node.promptInjectionMode,
      promptRequireAcknowledgement: node.promptRequireAcknowledgement,
    });
    return summarizePromptConfig(config);
  }
  if (materialKey === "knowledge") {
    const config = knowledgeConfigFromNodeData({
      label: node.title || "",
      knowledgeQuery: node.knowledgeQuery,
      knowledgeSearchMode: node.knowledgeSearchMode,
      knowledgeNodeKinds: node.knowledgeNodeKinds,
      knowledgeTopK: node.knowledgeTopK,
      knowledgeSubgraphHop: node.knowledgeSubgraphHop,
      knowledgeSubgraphDirection: node.knowledgeSubgraphDirection,
      knowledgePathPrefix: node.knowledgePathPrefix,
      knowledgeOutputMode: node.knowledgeOutputMode,
      knowledgeRequireCitation: node.knowledgeRequireCitation,
      knowledgeOutputVariable: node.knowledgeOutputVariable,
      knowledgeSupplementQueries: node.knowledgeSupplementQueries,
    });
    return summarizeKnowledgeConfig(config);
  }
  if (materialKey === "code") {
    const config = codeConfigFromNodeData({
      label: node.title || "",
      codeScript: node.codeScript,
      codeMode: node.codeMode,
      codeLanguage: node.codeLanguage,
      codeSource: node.codeSource,
      codeInputBindings: node.codeInputBindings,
      codeOutputVariables: node.codeOutputVariables,
      codeRequireStructuredOutput: node.codeRequireStructuredOutput,
      codeWorkingDirectory: node.codeWorkingDirectory,
      codeTimeoutSeconds: node.codeTimeoutSeconds,
    });
    return summarizeCodeConfig(config);
  }
  if (materialKey === "branch") {
    const conditions = normalizeBranchConditions(node.branchConditions);
    const labels = conditions
      .filter((item) => item.kind !== "default")
      .slice(0, 3)
      .map((item) => `${item.label}：${summarizeBranchCondition(item)}`);
    const more = conditions.length > 3 ? `…共 ${conditions.length} 条` : "";
    return labels.length > 0 ? labels.join(" · ") + more : "按条件路由";
  }
  if (materialKey === "variable") {
    return summarizeVariableAssignments(node.variableAssignments ?? []);
  }
  if (materialKey === "http") {
    const config = httpConfigFromNodeData({
      label: node.title || "",
      httpMethod: node.httpMethod,
      httpUrl: node.httpUrl,
      httpHeaders: node.httpHeaders,
      httpBody: node.httpBody,
      httpTimeoutSeconds: node.httpTimeoutSeconds,
      httpResponseVariable: node.httpResponseVariable,
      httpContinueOnError: node.httpContinueOnError,
    });
    return summarizeHttpConfig(config);
  }
  if (materialKey === "human") {
    const config = humanConfigFromNodeData({
      label: node.title || "",
      humanPrompt: node.humanPrompt,
      humanApprovalMode: node.humanApprovalMode,
      humanAssigneeHint: node.humanAssigneeHint,
      humanTimeoutMinutes: node.humanTimeoutMinutes,
    });
    return summarizeHumanConfig(config);
  }
  if (materialKey === "notify") {
    const config = notifyConfigFromNodeData({
      label: node.title || "",
      notifyChannel: node.notifyChannel,
      notifyTitle: node.notifyTitle,
      notifyMessage: node.notifyMessage,
      notifyContinueOnError: node.notifyContinueOnError,
    });
    return summarizeNotifyConfig(config);
  }
  if (materialKey === "note") {
    return (node.noteText || "").trim() || "空白便签";
  }
  return "";
}

let workflowX6NodeRegistered = false;

export function ensureWorkflowX6Nodes() {
  if (workflowX6NodeRegistered) return;
  Graph.registerNode(
    "wise-material-card",
    {
      inherit: "rect",
      width: MATERIAL_NODE_WIDTH,
      height: MATERIAL_NODE_HEIGHT,
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "rect", selector: "iconBg" },
        { tagName: "text", selector: "iconText" },
        { tagName: "text", selector: "title" },
        { tagName: "text", selector: "desc1" },
        { tagName: "text", selector: "desc2" },
        { tagName: "text", selector: "desc3" },
        { tagName: "text", selector: "desc4" },
      ],
      attrs: {
        body: { rx: 10, ry: 10, strokeWidth: 1 },
        iconBg: { width: 30, height: 30, rx: 8, ry: 8, refX: 10, refY: 14 },
        iconText: { refX: 25, refY: 29, textAnchor: "middle", textVerticalAnchor: "middle", fontSize: 11, fontWeight: 700 },
        title: { refX: 52, refY: 24, textAnchor: "start", textVerticalAnchor: "middle", fontSize: 13, fontWeight: 600 },
        desc1: {
          refX: 52,
          refY: 38,
          textAnchor: "start",
          textVerticalAnchor: "top",
          fontSize: 11,
          fontWeight: 600,
          textWrap: { width: 140, height: 14, ellipsis: "..." },
        },
        desc2: {
          refX: 52,
          refY: 56,
          textAnchor: "start",
          textVerticalAnchor: "top",
          fontSize: 11,
          textWrap: { width: 140, height: 34, ellipsis: "..." },
        },
        desc3: {
          refX: 52,
          refY: 92,
          textAnchor: "start",
          textVerticalAnchor: "top",
          fontSize: 11,
          textWrap: { width: 140, height: 44, ellipsis: "..." },
        },
        desc4: {
          refX: 52,
          refY: 90,
          textAnchor: "start",
          textVerticalAnchor: "middle",
          fontSize: 11,
        },
      },
    },
    true,
  );
  workflowX6NodeRegistered = true;
}

export function createPorts() {
  const base = {
    attrs: {
      circle: {
        r: 6,
        magnet: true,
        stroke: "#5F95FF",
        strokeWidth: 1,
        fill: "#fff",
        style: { visibility: "hidden", cursor: "crosshair" },
      },
    },
  };
  return {
    groups: {
      top: { ...base, position: "top" },
      right: { ...base, position: "right" },
      bottom: { ...base, position: "bottom" },
      left: { ...base, position: "left" },
    },
    items: [
      { id: "top", group: "top" },
      { id: "right", group: "right" },
      { id: "bottom", group: "bottom" },
      { id: "left", group: "left" },
    ],
  };
}

export function setPortVisible(node: X6Node, portId: string, visible: boolean) {
  node.setPortProp(portId, "attrs/circle/style/visibility", visible ? "visible" : "hidden");
}

export function setPortColor(node: X6Node, portId: string, connected: boolean) {
  const color = connected ? "#5F95FF" : "#C2C8D5";
  node.setPortProp(portId, "attrs/circle/stroke", color);
  node.setPortProp(portId, "attrs/circle/fill", connected ? "#5F95FF" : "#fff");
}

export function isPortConnected(graph: Graph, node: X6Node, portId: string) {
  const edges = graph.getConnectedEdges(node);
  return edges.some(
    (edge) =>
      (edge.getSourceCellId() === node.id && edge.getSourcePortId() === portId) ||
      (edge.getTargetCellId() === node.id && edge.getTargetPortId() === portId),
  );
}

const SEMANTIC_OUTPUT_PORT_IDS = new Set(["if", "else", "loop-body", "loop-next", "loop-back-in"]);

export function refreshNodePorts(graph: Graph, node: X6Node, showAll: boolean) {
  node.getPorts().forEach((port) => {
    const portId = String(port.id);
    const connected = isPortConnected(graph, node, portId);
    const isSemanticPort = SEMANTIC_OUTPUT_PORT_IDS.has(portId) || portId.startsWith("branch-");
    if (!isSemanticPort) {
      setPortColor(node, portId, connected);
    } else {
      node.setPortProp(portId, "attrs/circle/fill", connected ? (port.attrs?.circle?.stroke ?? "#5F95FF") : "#fff");
    }
    setPortVisible(node, portId, showAll || connected || isSemanticPort);
  });
}

export function buildEmployeeNodeSummary(node: Partial<CanvasNodeItem>, employeeNameById: Record<string, string>) {
  const task = (node.stageTask || "").trim() || "未填写";
  const assignee = node.employeeId ? employeeNameById[node.employeeId] || node.employeeId : "未选择";
  const acceptance = node.acceptanceEnabled
    ? `评判：${(node.acceptanceCriteria || "").trim() || "未填写评判标准"}`
    : "";
  const stageList = normalizeWorkflowStageOutcomeCriteria(node.stageSuccessCriteria);
  const stageN = stageList.length;
  let stageSuccess = "";
  if (stageN > 0) {
    const labels = stageList.map((c, i) => (c.name.trim() ? c.name.trim() : `成果${i + 1}`));
    const joined = labels.join("、");
    stageSuccess = joined.length > 42 ? `成果：${joined.slice(0, 42)}…` : `成果：${joined}`;
  }
  const basisRefCount = normalizeStageTaskBasisRefsFromNodeData({
    label: node.title || "",
    stageTaskBasisRefs: node.stageTaskBasisRefs,
    stageTaskBasisRef: typeof node.stageTaskBasisRef === "string" ? node.stageTaskBasisRef : undefined,
  } as WorkflowGraphNodeData).length;
  const basisLine = basisRefCount > 0 ? `依据：已选 ${basisRefCount} 项团队成果` : "";
  const taskDisplay = basisLine ? `任务：${task}\n${basisLine}` : `任务：${task}`;
  return {
    assignee: `执行：${assignee}`,
    task: taskDisplay,
    acceptance,
    stageSuccess,
  };
}

export function getEmployeeNodeHeight(node: Partial<CanvasNodeItem>): number {
  let h = node.acceptanceEnabled ? EMPLOYEE_NODE_HEIGHT_WITH_ACCEPTANCE : EMPLOYEE_NODE_HEIGHT;
  if (normalizeWorkflowStageOutcomeCriteria(node.stageSuccessCriteria).length > 0) {
    h += EMPLOYEE_NODE_HEIGHT_STAGE_SUCCESS_EXTRA;
  }
  {
    const basisN = normalizeStageTaskBasisRefsFromNodeData({
      label: node.title || "",
      stageTaskBasisRefs: node.stageTaskBasisRefs,
      stageTaskBasisRef: typeof node.stageTaskBasisRef === "string" ? node.stageTaskBasisRef : undefined,
    } as WorkflowGraphNodeData).length;
    if (basisN > 0) {
      h += EMPLOYEE_NODE_HEIGHT_TASK_BASIS_EXTRA + Math.max(0, basisN - 1) * 6;
    }
  }
  return h;
}

export function createGraphNodeFromSnapshotNode(node: CanvasNodeItem, employeeNameById: Record<string, string> = {}): any {
  if (node.kind === "start" || node.kind === "end") {
    return {
      id: node.id,
      x: node.x,
      y: node.y,
      width: FLOW_NODE_WIDTH,
      height: FLOW_NODE_HEIGHT,
      shape: "rect",
      data: {
        kind: node.kind,
        title: node.title,
        passthroughData: node.passthroughData,
        workflowVariables: node.workflowVariables,
        endOutputTemplate: node.endOutputTemplate,
        endOutputVariables: node.endOutputVariables,
      },
      attrs: {
        body: {
          fill: node.kind === "start" ? "#E6F4FF" : "#FFF1F0",
          stroke: node.kind === "start" ? "#1677FF" : "#FF4D4F",
          strokeWidth: 1.5,
          rx: 12,
          ry: 12,
        },
        label: { text: node.title, fill: "#1F1F1F", fontSize: 14, fontWeight: 600 },
      },
      ports: createPorts(),
    };
  }
  if (node.kind === "material" && node.materialKey === "note") {
    const noteColor: WorkflowNoteColor = node.noteColor ?? "yellow";
    const noteStyle = getNoteNodeStyle(noteColor);
    return {
      id: node.id,
      x: node.x,
      y: node.y,
      width: NOTE_NODE_WIDTH,
      height: NOTE_NODE_HEIGHT,
      shape: "rect",
      data: {
        kind: "material",
        materialKey: "note",
        theme: "slate",
        title: node.title || "画布便签",
        noteText: node.noteText ?? "",
        noteColor,
        passthroughData: node.passthroughData,
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
        { tagName: "text", selector: "desc" },
      ],
      attrs: {
        body: {
          fill: noteStyle.fill,
          stroke: noteStyle.stroke,
          strokeWidth: 1.2,
          strokeDasharray: "4 3",
          rx: 10,
          ry: 10,
        },
        label: {
          text: `📝 ${node.title || "画布便签"}`,
          refX: 12,
          refY: 20,
          textAnchor: "start",
          textVerticalAnchor: "middle",
          fill: noteStyle.title,
          fontSize: 12,
          fontWeight: 600,
        },
        desc: {
          text: (node.noteText || "").trim() || "点击编辑便签说明…",
          refX: 12,
          refY: 36,
          textAnchor: "start",
          textVerticalAnchor: "top",
          fill: noteStyle.body,
          fontSize: 11,
          textWrap: { width: NOTE_NODE_WIDTH - 24, height: NOTE_NODE_HEIGHT - 46, ellipsis: "..." },
        },
      },
    };
  }
  if (node.kind === "loop") {
    const summary = summarizeLoopConfig({
      label: node.title || "循环",
      loopVariables: node.loopVariables,
      loopExitConditions: node.loopExitConditions,
      loopMaxIterations: node.loopMaxIterations,
    });
    return {
      id: node.id,
      x: node.x,
      y: node.y,
      width: LOOP_NODE_WIDTH,
      height: LOOP_NODE_HEIGHT,
      shape: "rect",
      data: {
        kind: "loop",
        title: node.title || "循环",
        loopVariables: normalizeWorkflowVariables(node.loopVariables),
        loopExitConditions: normalizeLoopExitConditions(node.loopExitConditions),
        loopMaxIterations: normalizeLoopMaxIterations(node.loopMaxIterations),
        passthroughData: node.passthroughData,
      },
      attrs: {
        body: {
          fill: "#F9F0FF",
          stroke: "#9254DE",
          strokeWidth: 1.5,
          rx: 12,
          ry: 12,
          strokeDasharray: "6 4",
        },
        label: { text: node.title || "循环", refY: 28, fill: "#531DAB", fontSize: 14, fontWeight: 600 },
        desc: { text: summary, refY: 52, fill: "rgba(0,0,0,0.65)", fontSize: 11, textWrap: { width: LOOP_NODE_WIDTH - 24, height: 36, ellipsis: "..." } },
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
        { tagName: "text", selector: "desc" },
      ],
      ports: createLoopPorts(),
    };
  }
  const material = MATERIALS[node.materialKey || "employee"] ?? MATERIALS.employee;
  const theme = node.theme ?? material.theme;
  const style = getMaterialNodeStyle(theme);
  const title = node.title || material.title;
  const isEmployeeNode = isAgentMaterialKey(node.materialKey);
  const employeeSummary = isEmployeeNode ? buildEmployeeNodeSummary(node, employeeNameById) : null;
  const passthroughSummary = !isEmployeeNode ? summarizePassthroughNode(node) : "";
  return {
    id: node.id,
    x: node.x,
    y: node.y,
    width: MATERIAL_NODE_WIDTH,
    height: isEmployeeNode ? getEmployeeNodeHeight(node) : MATERIAL_NODE_HEIGHT,
    shape: "wise-material-card",
    data: {
      kind: "material",
      passthroughData: node.passthroughData,
      title,
      materialKey: material.key,
      theme,
      stageTask: node.stageTask || "",
      employeeId: node.employeeId,
      skillIds: node.skillIds,
      mcpServerIds: node.mcpServerIds,
      stageSuccessCriteria: normalizeWorkflowStageOutcomeCriteria(node.stageSuccessCriteria),
      promptTemplate: node.promptTemplate || "",
      promptMessages: node.promptMessages,
      promptInjectionMode: node.promptInjectionMode,
      promptRequireAcknowledgement: node.promptRequireAcknowledgement ?? false,
      knowledgeQuery: node.knowledgeQuery || "",
      knowledgeSearchMode: node.knowledgeSearchMode,
      knowledgeNodeKinds: node.knowledgeNodeKinds,
      knowledgeTopK: node.knowledgeTopK,
      knowledgeSubgraphHop: node.knowledgeSubgraphHop,
      knowledgeSubgraphDirection: node.knowledgeSubgraphDirection,
      knowledgePathPrefix: node.knowledgePathPrefix,
      knowledgeOutputMode: node.knowledgeOutputMode,
      knowledgeRequireCitation: node.knowledgeRequireCitation ?? true,
      knowledgeOutputVariable: node.knowledgeOutputVariable,
      knowledgeSupplementQueries: node.knowledgeSupplementQueries,
      codeScript: node.codeScript || "",
      codeMode: node.codeMode,
      codeLanguage: node.codeLanguage,
      codeSource: node.codeSource,
      codeInputBindings: node.codeInputBindings,
      codeOutputVariables: node.codeOutputVariables,
      codeRequireStructuredOutput: node.codeRequireStructuredOutput ?? false,
      codeWorkingDirectory: node.codeWorkingDirectory,
      codeTimeoutSeconds: node.codeTimeoutSeconds,
      branchCriteria: node.branchCriteria || "",
      branchConditions: normalizeBranchConditions(node.branchConditions),
      ...(() => {
        const refs = normalizeStageTaskBasisRefsFromNodeData({
          label: node.title || "",
          stageTaskBasisRefs: node.stageTaskBasisRefs,
          stageTaskBasisRef: typeof node.stageTaskBasisRef === "string" ? node.stageTaskBasisRef : undefined,
        } as WorkflowGraphNodeData);
        return {
          ...(refs.length > 0 ? { stageTaskBasisRefs: refs } : {}),
        };
      })(),
      acceptanceEnabled: node.acceptanceEnabled ?? false,
      acceptanceCriteria: node.acceptanceCriteria || "",
      variableAssignments: normalizeVariableAssignments(node.variableAssignments),
      httpMethod: node.httpMethod,
      httpUrl: node.httpUrl,
      httpHeaders: node.httpHeaders,
      httpBody: node.httpBody,
      httpTimeoutSeconds: node.httpTimeoutSeconds,
      httpResponseVariable: node.httpResponseVariable,
      httpContinueOnError: node.httpContinueOnError,
      humanPrompt: node.humanPrompt,
      humanApprovalMode: node.humanApprovalMode,
      humanAssigneeHint: node.humanAssigneeHint,
      humanTimeoutMinutes: node.humanTimeoutMinutes,
      notifyChannel: node.notifyChannel,
      notifyTitle: node.notifyTitle,
      notifyMessage: node.notifyMessage,
      notifyContinueOnError: node.notifyContinueOnError,
      noteText: node.noteText,
      noteColor: node.noteColor,
    },
    attrs: {
      body: { fill: "#fff", stroke: style.border, strokeWidth: 1.2 },
      iconBg: { fill: style.body },
      iconText: { text: material.iconText, fill: style.text },
      title: { text: title, fill: "#141414" },
      desc1: { text: isEmployeeNode ? employeeSummary?.assignee ?? "" : material.desc, fill: "rgba(0,0,0,0.78)" },
      desc2: { text: isEmployeeNode ? employeeSummary?.task ?? "" : passthroughSummary, fill: "rgba(0,0,0,0.65)" },
      desc3: { text: isEmployeeNode ? employeeSummary?.acceptance ?? "" : "", fill: "rgba(0,0,0,0.65)" },
      desc4: { text: isEmployeeNode ? employeeSummary?.stageSuccess ?? "" : "", fill: "rgba(0,0,0,0.65)" },
    },
    ports: createBranchPorts(node.materialKey, node.branchConditions, {
      acceptanceEnabled: node.acceptanceEnabled || node.materialKey === "gateway",
      humanApprovalMode: node.humanApprovalMode,
    }),
  };
}

export function createLoopPorts() {
  const base = {
    attrs: {
      circle: {
        r: 6,
        magnet: true,
        strokeWidth: 1.5,
        fill: "#fff",
        style: { visibility: "visible", cursor: "crosshair" },
      },
      text: {
        fontSize: 10,
        fill: "#595959",
      },
    },
  };
  return {
    groups: {
      left: { ...base, position: "left" },
      right: { ...base, position: "right", label: { position: { name: "right", args: { x: 8, y: -10 } } } },
      bottom: { ...base, position: "bottom", label: { position: { name: "bottom", args: { y: 12 } } } },
      top: { ...base, position: "top", label: { position: { name: "top", args: { y: -10 } } } },
    },
    items: [
      { id: "left", group: "left", attrs: { circle: { stroke: "#5F95FF" } } },
      {
        id: "loop-next",
        group: "right",
        attrs: { circle: { stroke: "#52C41A" }, text: { text: "下一步", fill: "#389E0D" } },
      },
      {
        id: "loop-body",
        group: "bottom",
        attrs: { circle: { stroke: "#9254DE" }, text: { text: "循环体", fill: "#531DAB" } },
      },
      {
        id: "loop-back-in",
        group: "top",
        attrs: { circle: { stroke: "#FA8C16" }, text: { text: "返回循环", fill: "#D46B08" } },
      },
    ],
  };
}

export function createBranchPorts(
  materialKey?: string,
  branchConditions?: WorkflowBranchCondition[],
  opts?: { acceptanceEnabled?: boolean; humanApprovalMode?: WorkflowHumanApprovalMode },
) {
  if (materialKey === "note") {
    return { groups: {}, items: [] };
  }
  const hasPassRejectPorts =
    materialKey === "gateway" ||
    (materialKey === "employee" && Boolean(opts?.acceptanceEnabled)) ||
    (materialKey === "human" && opts?.humanApprovalMode !== "confirm_only");

  if (hasPassRejectPorts) {
    const base = {
      attrs: {
        circle: {
          r: 6,
          magnet: true,
          strokeWidth: 1.5,
          fill: "#fff",
          style: { visibility: "visible", cursor: "crosshair" },
        },
        text: {
          fontSize: 10,
          fontWeight: 600,
        },
      },
    };
    return {
      groups: {
        top: { ...base, position: "top" },
        left: { ...base, position: "left" },
        "out-pass": {
          ...base,
          position: { name: "absolute", args: { x: "100%", y: "34%" } },
          label: { position: { name: "right", args: { x: 8, y: 0 } } },
        },
        "out-reject": {
          ...base,
          position: { name: "absolute", args: { x: "100%", y: "72%" } },
          label: { position: { name: "right", args: { x: 8, y: 0 } } },
        },
      },
      items: [
        { id: "top", group: "top", attrs: { circle: { stroke: "#5F95FF" } } },
        { id: "left", group: "left", attrs: { circle: { stroke: "#5F95FF" } } },
        { id: "if", group: "out-pass", attrs: { circle: { stroke: "#52C41A" }, text: { text: "通过", fill: "#389E0D" } } },
        { id: "else", group: "out-reject", attrs: { circle: { stroke: "#FF4D4F" }, text: { text: "驳回", fill: "#CF1322" } } },
      ],
    };
  }
  if (materialKey === "branch") {
    const conditions = normalizeBranchConditions(branchConditions);
    const base = {
      attrs: {
        circle: {
          r: 6,
          magnet: true,
          strokeWidth: 1.5,
          fill: "#fff",
          style: { visibility: "visible", cursor: "crosshair" },
        },
        text: {
          fontSize: 10,
          fontWeight: 500,
        },
      },
    };
    const groups: Record<string, unknown> = {
      top: { ...base, position: "top" },
      left: { ...base, position: "left" },
    };
    const items: Array<{ id: string; group: string; attrs?: Record<string, unknown> }> = [
      { id: "top", group: "top", attrs: { circle: { stroke: "#5F95FF" } } },
      { id: "left", group: "left", attrs: { circle: { stroke: "#5F95FF" } } },
    ];
    const count = Math.max(conditions.length, 2);
    conditions.forEach((condition, index) => {
      const groupId = `branch-out-${index}`;
      const ratio = (index + 1) / (count + 1);
      groups[groupId] = {
        ...base,
        position: { name: "absolute", args: { x: "100%", y: `${Math.round(ratio * 100)}%` } },
        label: { position: { name: "right", args: { x: 8, y: 0 } } },
      };
      const stroke =
        condition.kind === "acceptance_reject" || condition.portId === "else"
          ? "#FF4D4F"
          : condition.kind === "acceptance_pass" || condition.portId === "if"
            ? "#52C41A"
            : "#9254DE";
      const shortLabel = condition.label.length > 6 ? `${condition.label.slice(0, 6)}…` : condition.label;
      items.push({
        id: condition.portId || `branch-${index}`,
        group: groupId,
        attrs: { circle: { stroke }, text: { text: shortLabel, fill: stroke } },
      });
    });
    return { groups, items };
  }
  return createPorts();
}
