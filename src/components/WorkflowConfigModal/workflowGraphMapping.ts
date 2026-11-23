import type { EmployeeItem, WorkflowGraph, WorkflowGraphNode, WorkflowGraphNodeData, WorkflowTemplateStage } from "../../types";
import { normalizeWorkflowStageOutcomeCriteria } from "../../utils/workflowStageOutcomeCriteria";
import { branchPortLabelFromId, normalizeBranchConditions } from "../../services/workflowBranchEvaluation";
import { normalizePromptMessages, serializePromptConfigToNodeData } from "../../services/workflowPromptTemplate";
import { codeConfigFromNodeData, serializeCodeConfigToNodeData } from "../../services/workflowCodeExecution";
import { knowledgeConfigFromNodeData, serializeKnowledgeConfigToNodeData } from "../../services/workflowKnowledgeRetrieval";
import { normalizeStageTaskBasisRefsFromNodeData } from "../../services/workflowGraphRuntime";
import { normalizeLoopExitConditions, normalizeLoopMaxIterations } from "../../services/workflowLoop";
import { normalizeVariableAssignments } from "../../services/workflowVariableAssign";
import { httpConfigFromNodeData, serializeHttpConfigToNodeData } from "../../services/workflowHttpRequest";
import { humanConfigFromNodeData, serializeHumanConfigToNodeData } from "../../services/workflowHumanApproval";
import { notifyConfigFromNodeData, serializeNotifyConfigToNodeData } from "../../services/workflowChannelNotify";
import { normalizeEndOutputVariables } from "../../services/workflowEndOutput";
import { isCollabOrAssistantExecutorId } from "../../utils/workflowExecutorRef";
import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";
import {
  isAgentMaterialKey,
  isTransformGraphMaterialKey,
  normalizeCanvasSnapshot,
  workflowGraphToCanvasSnapshot,
} from "../workflowGraph/workflowX6CanvasShared";

function materialKeyToGraphType(materialKey: string): WorkflowGraphNode["type"] {
  if (materialKey === "prompt") return "prompt";
  if (materialKey === "knowledge") return "knowledge";
  if (materialKey === "code") return "code";
  if (materialKey === "branch") return "branch";
  if (materialKey === "loop") return "loop";
  if (materialKey === "variable") return "variable";
  if (materialKey === "http") return "http";
  if (materialKey === "human") return "human";
  if (materialKey === "notify") return "notify";
  if (materialKey === "note") return "note";
  return "approval";
}

export function canvasSnapshotToWorkflowGraph(snapshot: CanvasSnapshot, fallbackEmployeeId?: string): WorkflowGraph {
  const normalizedSnapshot = normalizeCanvasSnapshot(snapshot);
  return {
    nodes: normalizedSnapshot.nodes.map((node) => {
      if (node.kind === "start") {
        return {
          id: node.id,
          type: "start",
          position: { x: node.x, y: node.y },
          data: {
            ...node.passthroughData,
            label: node.title || "开始",
            ...(node.workflowVariables && node.workflowVariables.length > 0
              ? { workflowVariables: node.workflowVariables }
              : {}),
          },
        };
      }
      if (node.kind === "end") {
        const endVars = normalizeEndOutputVariables(node.endOutputVariables);
        return {
          id: node.id,
          type: "end",
          position: { x: node.x, y: node.y },
          data: {
            ...node.passthroughData,
            label: node.title || "结束",
            ...(node.endOutputTemplate?.trim() ? { endOutputTemplate: node.endOutputTemplate } : {}),
            ...(endVars.length > 0 ? { endOutputVariables: endVars } : {}),
          },
        };
      }
      if (node.kind === "loop") {
        return {
          id: node.id,
          type: "loop",
          position: { x: node.x, y: node.y },
          data: {
            ...node.passthroughData,
            label: node.title || "循环",
            materialKey: "loop",
            loopVariables: node.loopVariables,
            loopExitConditions: normalizeLoopExitConditions(node.loopExitConditions),
            loopMaxIterations: normalizeLoopMaxIterations(node.loopMaxIterations),
          },
        };
      }
      const materialKey = node.materialKey || "employee";
      const graphType = materialKeyToGraphType(materialKey);
      if (isTransformGraphMaterialKey(materialKey)) {
        return {
          id: node.id,
          type: graphType,
          position: { x: node.x, y: node.y },
          data: {
            ...node.passthroughData,
            label: node.title || MATERIAL_FALLBACK_LABEL[materialKey] || "节点",
            materialKey,
            ...(materialKey === "prompt"
              ? serializePromptConfigToNodeData({
                  messages: normalizePromptMessages(node.promptMessages),
                  injectionMode: node.promptInjectionMode === "user_prefix" ? "user_prefix" : "structured_block",
                  requireAcknowledgement: Boolean(node.promptRequireAcknowledgement),
                })
              : {}),
            ...(materialKey === "knowledge"
              ? serializeKnowledgeConfigToNodeData(
                  knowledgeConfigFromNodeData({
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
                  }),
                )
              : {}),
            ...(materialKey === "code"
              ? serializeCodeConfigToNodeData(
                  codeConfigFromNodeData({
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
                  }),
                )
              : {}),
            ...(materialKey === "branch"
              ? {
                  branchCriteria: node.branchCriteria || "",
                  branchConditions: normalizeBranchConditions(node.branchConditions),
                }
              : {}),
            ...(materialKey === "variable"
              ? {
                  variableAssignments: normalizeVariableAssignments(node.variableAssignments),
                }
              : {}),
            ...(materialKey === "http"
              ? serializeHttpConfigToNodeData(
                  httpConfigFromNodeData({
                    label: node.title || "",
                    httpMethod: node.httpMethod,
                    httpUrl: node.httpUrl,
                    httpHeaders: node.httpHeaders,
                    httpBody: node.httpBody,
                    httpTimeoutSeconds: node.httpTimeoutSeconds,
                    httpResponseVariable: node.httpResponseVariable,
                    httpContinueOnError: node.httpContinueOnError,
                  }),
                )
              : {}),
            ...(materialKey === "human"
              ? serializeHumanConfigToNodeData(
                  humanConfigFromNodeData({
                    label: node.title || "",
                    humanPrompt: node.humanPrompt,
                    humanApprovalMode: node.humanApprovalMode,
                    humanAssigneeHint: node.humanAssigneeHint,
                    humanTimeoutMinutes: node.humanTimeoutMinutes,
                  }),
                )
              : {}),
            ...(materialKey === "notify"
              ? serializeNotifyConfigToNodeData(
                  notifyConfigFromNodeData({
                    label: node.title || "",
                    notifyChannel: node.notifyChannel,
                    notifyTitle: node.notifyTitle,
                    notifyMessage: node.notifyMessage,
                    notifyContinueOnError: node.notifyContinueOnError,
                  }),
                )
              : {}),
            ...(materialKey === "note"
              ? {
                  noteText: node.noteText ?? "",
                  noteColor: node.noteColor ?? "yellow",
                }
              : {}),
          },
        };
      }
      const stageSuccess = normalizeWorkflowStageOutcomeCriteria(node.stageSuccessCriteria);
      const basisRefs = normalizeStageTaskBasisRefsFromNodeData({
        label: node.title || "",
        stageTaskBasisRefs: node.stageTaskBasisRefs,
        stageTaskBasisRef: typeof node.stageTaskBasisRef === "string" ? node.stageTaskBasisRef : undefined,
      } as WorkflowGraphNodeData);
      const acceptanceEnabled = node.acceptanceEnabled || materialKey === "gateway";
      return {
        id: node.id,
        type: "approval",
        position: { x: node.x, y: node.y },
        data: {
          ...node.passthroughData,
          label: node.title || "审批节点",
          employeeId: node.employeeId || fallbackEmployeeId,
          employeePrompt: node.stageTask || "",
          ...(Array.isArray(node.skillIds) && node.skillIds.length > 0 ? { skillIds: node.skillIds } : {}),
          ...(Array.isArray(node.mcpServerIds) && node.mcpServerIds.length > 0
            ? { mcpServerIds: node.mcpServerIds }
            : {}),
          conditionIfPrompt: acceptanceEnabled ? node.acceptanceCriteria || "" : "",
          conditionElsePrompt: acceptanceEnabled ? "acceptance_enabled" : "",
          materialKey,
          ...(stageSuccess.length > 0 ? { stageSuccessCriteria: stageSuccess } : {}),
          ...(basisRefs.length > 0 ? { stageTaskBasisRefs: basisRefs } : {}),
        },
      };
    }),
    edges: normalizedSnapshot.edges.map((edge, index) => ({
      id: edge.id || `edge-${index + 1}`,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourcePort,
      targetHandle: edge.targetPort,
      label: edge.label || edgeLabelFromSourcePort(edge.sourcePort, snapshot.nodes),
      data: {
        sourcePort: edge.sourcePort,
        targetPort: edge.targetPort,
        ...(edge.label ? { label: edge.label } : {}),
      },
    })),
  };
}

const MATERIAL_FALLBACK_LABEL: Record<string, string> = {
  prompt: "提示词模板",
  knowledge: "知识检索",
  code: "代码执行",
  branch: "条件分支",
  variable: "变量赋值",
  http: "HTTP 请求",
  human: "人工审批",
  notify: "通道通知",
  note: "画布便签",
};

function edgeLabelFromSourcePort(sourcePort?: string, nodes?: CanvasSnapshot["nodes"]): string | undefined {
  if (sourcePort === "if") return "通过";
  if (sourcePort === "else") return "驳回";
  if (sourcePort === "loop-body") return "循环体";
  if (sourcePort === "loop-next") return "下一步";
  if (sourcePort === "loop-back") return "返回循环";
  if (!sourcePort || !nodes) return undefined;
  for (const node of nodes) {
    if (node.materialKey !== "branch") continue;
    const label = branchPortLabelFromId(sourcePort, node.branchConditions);
    if (label) return label;
  }
  return undefined;
}

export function canvasSnapshotToStages(snapshot: CanvasSnapshot, employees: EmployeeItem[]): WorkflowTemplateStage[] {
  const normalizedSnapshot = normalizeCanvasSnapshot(snapshot);
  const employeeIdSet = new Set(employees.map((e) => e.id));
  const fallbackEmployeeId = employees.find((employee) => employee.enabled)?.id;
  const materialNodes = normalizedSnapshot.nodes
    .filter((node) => node.kind === "material" && (isAgentMaterialKey(node.materialKey) || Boolean(node.employeeId)))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  return materialNodes.map((node, index) => {
    const rawId = node.employeeId?.trim();
    // stage_assignees.employee_id has a SQLite FK to employees(id); only store real employee IDs here.
    // Collab agents ("agent:...") and assistants ("assistant:...") are persisted authoritatively in workflow_graphs.
    const validStageEmployeeId =
      rawId && !isCollabOrAssistantExecutorId(rawId) && (employeeIdSet.size === 0 || employeeIdSet.has(rawId))
        ? rawId
        : !rawId
          ? fallbackEmployeeId
          : undefined;
    return {
      id: node.id,
      name: node.title || `阶段${index + 1}`,
      stageOrder: index,
      passRule: "ALL_APPROVE",
      rejectRule: "ANY_REJECT_BACK",
      assignees: validStageEmployeeId
        ? [{ id: "", employeeId: validStageEmployeeId, requiredCount: 1, isRequired: true }]
        : [],
    };
  });
}

export { workflowGraphToCanvasSnapshot };
