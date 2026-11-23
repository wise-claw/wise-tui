import { Graph, type Node as X6Node } from "@antv/x6";
import type { WorkflowGraphNodeData } from "../../types";
import { normalizeWorkflowVariables } from "../../utils/workflowVariables";
import { branchPortLabelFromId, normalizeBranchConditions } from "../../services/workflowBranchEvaluation";
import { normalizeLoopExitConditions, normalizeLoopMaxIterations } from "../../services/workflowLoop";
import { normalizeVariableAssignments } from "../../services/workflowVariableAssign";
import { normalizeEndOutputVariables } from "../../services/workflowEndOutput";
import { normalizeWorkflowStageOutcomeCriteria } from "../../utils/workflowStageOutcomeCriteria";
import {
  STAGE_TASK_BASIS_REF_SEPARATOR,
  normalizeStageTaskBasisRefsFromNodeData,
} from "../../services/workflowGraphRuntime";
import type { CanvasEdgeItem, CanvasNodeItem, CanvasSnapshot, MaterialTheme } from "../workflowGraph/workflowX6CanvasShared";

export function isWorkflowMaterialX6Node(node: X6Node): boolean {
  if (node.shape === "wise-material-card") return true;
  const data = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
  return data.kind === "material";
}

/** 画布快照为权威数据源（与 React state 同步）；避免仅读 X6 时落后于 value 的更新。 */
export function isMaterialSnapshotNode(node: CanvasNodeItem): boolean {
  if (node.kind === "material") return true;
  if (node.kind === "start" || node.kind === "end") return false;
  return Boolean(node.materialKey === "employee" || node.materialKey === "gateway" || node.employeeId);
}

export function buildStageTaskBasisOptionsFromCanvasSnapshot(snapshot: CanvasSnapshot): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (const node of snapshot.nodes) {
    if (!isMaterialSnapshotNode(node)) continue;
    const stageLabel = (node.title || node.id).trim() || node.id;
    const list = normalizeWorkflowStageOutcomeCriteria(node.stageSuccessCriteria);
    list.forEach((c, index) => {
      const name = c.name.trim() || `成果 ${index + 1}`;
      out.push({
        value: `${node.id}${STAGE_TASK_BASIS_REF_SEPARATOR}${index}`,
        label: `${stageLabel} · ${name}`,
      });
    });
  }
  return out;
}

export function buildStageTaskBasisOptionsFromGraph(graph: Graph): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (const cell of graph.getNodes()) {
    if (!isWorkflowMaterialX6Node(cell)) continue;
    const data = (cell.getData() ?? {}) as Partial<CanvasNodeItem>;
    const stageLabel = ((data.title as string) || cell.id).trim() || cell.id;
    const list = normalizeWorkflowStageOutcomeCriteria(data.stageSuccessCriteria);
    list.forEach((c, index) => {
      const name = c.name.trim() || `成果 ${index + 1}`;
      out.push({
        value: `${cell.id}${STAGE_TASK_BASIS_REF_SEPARATOR}${index}`,
        label: `${stageLabel} · ${name}`,
      });
    });
  }
  return out;
}

export function mergeStageTaskBasisOptionLists(
  primary: { value: string; label: string }[],
  secondary: { value: string; label: string }[],
): { value: string; label: string }[] {
  const map = new Map<string, string>();
  for (const option of primary) map.set(option.value, option.label);
  for (const option of secondary) {
    if (!map.has(option.value)) map.set(option.value, option.label);
  }
  return [...map.entries()].map(([value, label]) => ({ value, label }));
}

export function buildMergedStageTaskBasisSelectOptions(snapshot: CanvasSnapshot, graph: Graph | null): { value: string; label: string }[] {
  const fromSnapshot = buildStageTaskBasisOptionsFromCanvasSnapshot(snapshot);
  if (!graph) return fromSnapshot;
  return mergeStageTaskBasisOptionLists(fromSnapshot, buildStageTaskBasisOptionsFromGraph(graph));
}

export function dirnameFromAbsolutePath(path: string): string {
  const i = path.lastIndexOf("/");
  if (i <= 0) return path;
  return path.slice(0, i);
}

export function toErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return fallback;
}

export function canvasNodeItemFromX6Node(node: X6Node): CanvasNodeItem {
  const raw = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
  const basisRefsNormalized = normalizeStageTaskBasisRefsFromNodeData({
    label: (raw.title as string) || "",
    stageTaskBasisRefs: Array.isArray(raw.stageTaskBasisRefs) ? raw.stageTaskBasisRefs : undefined,
    stageTaskBasisRef: typeof raw.stageTaskBasisRef === "string" ? raw.stageTaskBasisRef : undefined,
  } as WorkflowGraphNodeData);
  return {
    id: node.id,
    kind: (raw.kind as CanvasNodeItem["kind"]) ?? "material",
    x: node.position().x,
    y: node.position().y,
    title: raw.title || "节点",
    materialKey: raw.materialKey,
    theme: raw.theme,
    stageTask: raw.stageTask || "",
    employeeId: raw.employeeId,
    ...(Array.isArray(raw.skillIds) && raw.skillIds.length > 0 ? { skillIds: raw.skillIds } : {}),
    ...(Array.isArray(raw.mcpServerIds) && raw.mcpServerIds.length > 0
      ? { mcpServerIds: raw.mcpServerIds }
      : {}),
    stageSuccessCriteria: normalizeWorkflowStageOutcomeCriteria(raw.stageSuccessCriteria),
    ...(basisRefsNormalized.length > 0 ? { stageTaskBasisRefs: basisRefsNormalized } : {}),
    acceptanceEnabled: raw.acceptanceEnabled ?? false,
    acceptanceCriteria: raw.acceptanceCriteria || "",
    promptTemplate: raw.promptTemplate || "",
    promptMessages: Array.isArray(raw.promptMessages) ? raw.promptMessages : undefined,
    promptInjectionMode: raw.promptInjectionMode as CanvasNodeItem["promptInjectionMode"],
    promptRequireAcknowledgement: Boolean(raw.promptRequireAcknowledgement),
    knowledgeQuery: raw.knowledgeQuery || "",
    knowledgeSearchMode: raw.knowledgeSearchMode as CanvasNodeItem["knowledgeSearchMode"],
    knowledgeNodeKinds: Array.isArray(raw.knowledgeNodeKinds) ? raw.knowledgeNodeKinds : undefined,
    knowledgeTopK: typeof raw.knowledgeTopK === "number" ? raw.knowledgeTopK : undefined,
    knowledgeSubgraphHop: typeof raw.knowledgeSubgraphHop === "number" ? raw.knowledgeSubgraphHop : undefined,
    knowledgeSubgraphDirection: raw.knowledgeSubgraphDirection as CanvasNodeItem["knowledgeSubgraphDirection"],
    knowledgePathPrefix: raw.knowledgePathPrefix,
    knowledgeOutputMode: raw.knowledgeOutputMode as CanvasNodeItem["knowledgeOutputMode"],
    knowledgeRequireCitation: typeof raw.knowledgeRequireCitation === "boolean" ? raw.knowledgeRequireCitation : undefined,
    knowledgeOutputVariable: raw.knowledgeOutputVariable,
    knowledgeSupplementQueries: Array.isArray(raw.knowledgeSupplementQueries) ? raw.knowledgeSupplementQueries : undefined,
    codeScript: raw.codeScript || "",
    codeMode: raw.codeMode as CanvasNodeItem["codeMode"],
    codeLanguage: raw.codeLanguage as CanvasNodeItem["codeLanguage"],
    codeSource: raw.codeSource,
    codeInputBindings: Array.isArray(raw.codeInputBindings) ? raw.codeInputBindings : undefined,
    codeOutputVariables: Array.isArray(raw.codeOutputVariables) ? raw.codeOutputVariables : undefined,
    codeRequireStructuredOutput: Boolean(raw.codeRequireStructuredOutput),
    codeWorkingDirectory: raw.codeWorkingDirectory,
    codeTimeoutSeconds: typeof raw.codeTimeoutSeconds === "number" ? raw.codeTimeoutSeconds : undefined,
    branchCriteria: raw.branchCriteria || "",
    branchConditions: normalizeBranchConditions(raw.branchConditions),
    loopVariables: normalizeWorkflowVariables(raw.loopVariables),
    loopExitConditions: normalizeLoopExitConditions(raw.loopExitConditions),
    loopMaxIterations: normalizeLoopMaxIterations(raw.loopMaxIterations),
    workflowVariables: normalizeWorkflowVariables(raw.workflowVariables),
    variableAssignments: normalizeVariableAssignments(raw.variableAssignments),
    httpMethod: raw.httpMethod as CanvasNodeItem["httpMethod"],
    httpUrl: raw.httpUrl,
    httpHeaders: Array.isArray(raw.httpHeaders) ? raw.httpHeaders : undefined,
    httpBody: raw.httpBody,
    httpTimeoutSeconds: typeof raw.httpTimeoutSeconds === "number" ? raw.httpTimeoutSeconds : undefined,
    httpResponseVariable: raw.httpResponseVariable,
    httpContinueOnError: typeof raw.httpContinueOnError === "boolean" ? raw.httpContinueOnError : undefined,
    humanPrompt: raw.humanPrompt,
    humanApprovalMode: raw.humanApprovalMode as CanvasNodeItem["humanApprovalMode"],
    humanAssigneeHint: raw.humanAssigneeHint,
    humanTimeoutMinutes: typeof raw.humanTimeoutMinutes === "number" ? raw.humanTimeoutMinutes : undefined,
    endOutputTemplate: raw.endOutputTemplate,
    endOutputVariables: normalizeEndOutputVariables(raw.endOutputVariables),
    notifyChannel: raw.notifyChannel as CanvasNodeItem["notifyChannel"],
    notifyTitle: raw.notifyTitle,
    notifyMessage: raw.notifyMessage,
    notifyContinueOnError: typeof raw.notifyContinueOnError === "boolean" ? raw.notifyContinueOnError : undefined,
    noteText: raw.noteText,
    noteColor: raw.noteColor as CanvasNodeItem["noteColor"],
    passthroughData: raw.passthroughData,
  };
}

export function normalizeStageTaskBasisRefsForNode(node: CanvasNodeItem): string[] {
  return normalizeStageTaskBasisRefsFromNodeData({
    label: node.title,
    stageTaskBasisRefs: Array.isArray(node.stageTaskBasisRefs) ? node.stageTaskBasisRefs : undefined,
    stageTaskBasisRef: typeof node.stageTaskBasisRef === "string" ? node.stageTaskBasisRef : undefined,
  } as WorkflowGraphNodeData);
}

export function snapshotFromWorkflowGraph(graph: Graph): CanvasSnapshot {
  const rawNodes: CanvasNodeItem[] = graph.getNodes().map((node) => {
    const data = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
    const pos = node.position();
    const kindFromData = data.kind;
    const inferredKind: CanvasNodeItem["kind"] =
      kindFromData === "start" || kindFromData === "end" || kindFromData === "material" || kindFromData === "loop"
        ? kindFromData
        : node.id === "start"
          ? "start"
          : node.id === "end"
            ? "end"
            : "material";
    const mergedRefs = normalizeStageTaskBasisRefsForNode({
      id: node.id,
      kind: inferredKind,
      title: (data.title as string) || "",
      x: pos.x,
      y: pos.y,
      stageTaskBasisRefs: Array.isArray(data.stageTaskBasisRefs) ? data.stageTaskBasisRefs : undefined,
      stageTaskBasisRef: typeof data.stageTaskBasisRef === "string" ? data.stageTaskBasisRef : undefined,
    });
    const stageSuccessCriteria = normalizeWorkflowStageOutcomeCriteria(data.stageSuccessCriteria);
    return {
      id: node.id,
      kind: inferredKind,
      title: (data.title as string) ?? (inferredKind === "start" ? "开始" : inferredKind === "end" ? "结束" : "节点"),
      materialKey: data.materialKey as string | undefined,
      theme: data.theme as MaterialTheme | undefined,
      stageTask: (data.stageTask as string | undefined) ?? "",
      employeeId: data.employeeId as string | undefined,
      ...(Array.isArray(data.skillIds) && data.skillIds.length > 0 ? { skillIds: data.skillIds as string[] } : {}),
      ...(Array.isArray(data.mcpServerIds) && data.mcpServerIds.length > 0
        ? { mcpServerIds: data.mcpServerIds as string[] }
        : {}),
      ...(stageSuccessCriteria.length > 0 ? { stageSuccessCriteria } : {}),
      ...(mergedRefs.length > 0 ? { stageTaskBasisRefs: mergedRefs } : {}),
      acceptanceEnabled: Boolean(data.acceptanceEnabled),
      acceptanceCriteria: (data.acceptanceCriteria as string | undefined) ?? "",
      promptTemplate: (data.promptTemplate as string | undefined) ?? "",
      promptMessages: Array.isArray(data.promptMessages) ? (data.promptMessages as CanvasNodeItem["promptMessages"]) : undefined,
      promptInjectionMode: data.promptInjectionMode as CanvasNodeItem["promptInjectionMode"],
      promptRequireAcknowledgement: Boolean(data.promptRequireAcknowledgement),
      knowledgeQuery: (data.knowledgeQuery as string | undefined) ?? "",
      knowledgeSearchMode: data.knowledgeSearchMode as CanvasNodeItem["knowledgeSearchMode"],
      knowledgeNodeKinds: Array.isArray(data.knowledgeNodeKinds)
        ? (data.knowledgeNodeKinds as CanvasNodeItem["knowledgeNodeKinds"])
        : undefined,
      knowledgeTopK: typeof data.knowledgeTopK === "number" ? data.knowledgeTopK : undefined,
      knowledgeSubgraphHop: typeof data.knowledgeSubgraphHop === "number" ? data.knowledgeSubgraphHop : undefined,
      knowledgeSubgraphDirection: data.knowledgeSubgraphDirection as CanvasNodeItem["knowledgeSubgraphDirection"],
      knowledgePathPrefix: data.knowledgePathPrefix as string | undefined,
      knowledgeOutputMode: data.knowledgeOutputMode as CanvasNodeItem["knowledgeOutputMode"],
      knowledgeRequireCitation:
        typeof data.knowledgeRequireCitation === "boolean" ? data.knowledgeRequireCitation : undefined,
      knowledgeOutputVariable: data.knowledgeOutputVariable as string | undefined,
      knowledgeSupplementQueries: Array.isArray(data.knowledgeSupplementQueries)
        ? (data.knowledgeSupplementQueries as string[])
        : undefined,
      codeScript: (data.codeScript as string | undefined) ?? "",
      codeMode: data.codeMode as CanvasNodeItem["codeMode"],
      codeLanguage: data.codeLanguage as CanvasNodeItem["codeLanguage"],
      codeSource: data.codeSource as string | undefined,
      codeInputBindings: Array.isArray(data.codeInputBindings)
        ? (data.codeInputBindings as CanvasNodeItem["codeInputBindings"])
        : undefined,
      codeOutputVariables: Array.isArray(data.codeOutputVariables)
        ? (data.codeOutputVariables as CanvasNodeItem["codeOutputVariables"])
        : undefined,
      codeRequireStructuredOutput: Boolean(data.codeRequireStructuredOutput),
      codeWorkingDirectory: data.codeWorkingDirectory as string | undefined,
      codeTimeoutSeconds: typeof data.codeTimeoutSeconds === "number" ? data.codeTimeoutSeconds : undefined,
      branchCriteria: (data.branchCriteria as string | undefined) ?? "",
      branchConditions: normalizeBranchConditions(data.branchConditions),
      loopVariables: normalizeWorkflowVariables(data.loopVariables),
      loopExitConditions: normalizeLoopExitConditions(data.loopExitConditions),
      loopMaxIterations: normalizeLoopMaxIterations(data.loopMaxIterations),
      workflowVariables: normalizeWorkflowVariables(data.workflowVariables),
      variableAssignments: normalizeVariableAssignments(data.variableAssignments),
      httpMethod: data.httpMethod as CanvasNodeItem["httpMethod"],
      httpUrl: data.httpUrl as string | undefined,
      httpHeaders: Array.isArray(data.httpHeaders) ? (data.httpHeaders as CanvasNodeItem["httpHeaders"]) : undefined,
      httpBody: data.httpBody as string | undefined,
      httpTimeoutSeconds: typeof data.httpTimeoutSeconds === "number" ? data.httpTimeoutSeconds : undefined,
      httpResponseVariable: data.httpResponseVariable as string | undefined,
      httpContinueOnError: typeof data.httpContinueOnError === "boolean" ? data.httpContinueOnError : undefined,
      humanPrompt: data.humanPrompt as string | undefined,
      humanApprovalMode: data.humanApprovalMode as CanvasNodeItem["humanApprovalMode"],
      humanAssigneeHint: data.humanAssigneeHint as string | undefined,
      humanTimeoutMinutes: typeof data.humanTimeoutMinutes === "number" ? data.humanTimeoutMinutes : undefined,
      endOutputTemplate: data.endOutputTemplate as string | undefined,
      endOutputVariables: normalizeEndOutputVariables(data.endOutputVariables),
      notifyChannel: data.notifyChannel as CanvasNodeItem["notifyChannel"],
      notifyTitle: data.notifyTitle as string | undefined,
      notifyMessage: data.notifyMessage as string | undefined,
      notifyContinueOnError: typeof data.notifyContinueOnError === "boolean" ? data.notifyContinueOnError : undefined,
      noteText: data.noteText as string | undefined,
      noteColor: data.noteColor as CanvasNodeItem["noteColor"],
      passthroughData: data.passthroughData as Record<string, unknown> | undefined,
      x: pos.x,
      y: pos.y,
    };
  });
  const nodesById = new Map<string, CanvasNodeItem>();
  rawNodes.forEach((node) => nodesById.set(node.id, node));
  const dedupedByIdNodes = Array.from(nodesById.values());
  const uniqueStart = dedupedByIdNodes.find((node) => node.kind === "start");
  const uniqueEnd = dedupedByIdNodes.find((node) => node.kind === "end");
  const loopNodes = dedupedByIdNodes.filter((node) => node.kind === "loop");
  const nodes = dedupedByIdNodes.filter((node) => node.kind === "material");
  if (uniqueStart) nodes.unshift(uniqueStart);
  loopNodes.forEach((loopNode) => nodes.splice(Math.max(nodes.length - (uniqueEnd ? 1 : 0), 1), 0, loopNode));
  if (uniqueEnd) nodes.push(uniqueEnd);
  const startIdRemap = new Map<string, string>();
  const endIdRemap = new Map<string, string>();
  if (uniqueStart) {
    dedupedByIdNodes
      .filter((node) => node.kind === "start" && node.id !== uniqueStart.id)
      .forEach((node) => startIdRemap.set(node.id, uniqueStart.id));
  }
  if (uniqueEnd) {
    dedupedByIdNodes
      .filter((node) => node.kind === "end" && node.id !== uniqueEnd.id)
      .forEach((node) => endIdRemap.set(node.id, uniqueEnd.id));
  }
  const nodeIdSet = new Set(nodes.map((node) => node.id));
  const edgeKeySet = new Set<string>();
  const edges: CanvasEdgeItem[] = graph
    .getEdges()
    .map((edge, index) => {
      const rawSource = edge.getSourceCellId() || "";
      const rawTarget = edge.getTargetCellId() || "";
      const sourcePort = edge.getSourcePortId() || undefined;
      const targetPort = edge.getTargetPortId() || undefined;
      const labels = edge.getLabels();
      const labelFromEdge =
        labels.length > 0
          ? String((labels[0] as { attrs?: { label?: { text?: string } } })?.attrs?.label?.text ?? "").trim()
          : "";
      const source = startIdRemap.get(rawSource) ?? endIdRemap.get(rawSource) ?? rawSource;
      const target = startIdRemap.get(rawTarget) ?? endIdRemap.get(rawTarget) ?? rawTarget;
      const sourceNode = nodesById.get(source) ?? dedupedByIdNodes.find((node) => node.id === source);
      const branchLabel =
        sourcePort && sourceNode?.materialKey === "branch"
          ? branchPortLabelFromId(sourcePort, sourceNode.branchConditions)
          : undefined;
      return {
        id: edge.id || `edge-${index + 1}`,
        source,
        target,
        sourcePort,
        targetPort,
        label:
          labelFromEdge ||
          branchLabel ||
          (targetPort === "loop-back-in"
            ? "返回循环"
            : sourcePort === "if"
              ? "通过"
              : sourcePort === "else"
                ? "驳回"
                : sourcePort === "loop-body"
                  ? "循环体"
                  : sourcePort === "loop-next"
                    ? "下一步"
                    : sourcePort === "loop-back"
                      ? "返回循环"
                      : undefined),
      };
    })
    .filter((edge) => edge.source && edge.target && nodeIdSet.has(edge.source) && nodeIdSet.has(edge.target))
    .filter((edge) => {
      const key = `${edge.source}:${edge.sourcePort ?? ""}->${edge.target}:${edge.targetPort ?? ""}`;
      if (edgeKeySet.has(key)) return false;
      edgeKeySet.add(key);
      return true;
    });
  return { nodes, edges };
}
