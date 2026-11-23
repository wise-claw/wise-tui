import {
  ApartmentOutlined,
  AppstoreAddOutlined,
  BorderOutlined,
  CompressOutlined,
  DragOutlined,
  FullscreenOutlined,
  MinusOutlined,
  PlusOutlined,
  QuestionCircleOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { Button, Dropdown, Form, Modal, Popover, Space, Tooltip, Typography, message } from "antd";
import { Graph, MiniMap, Selection, Snapline, type Edge as X6Edge, type Node as X6Node } from "@antv/x6";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EmployeeItem } from "../../types";
import type { AssistantEntry } from "../../types/assistant";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { McpServer } from "../../services/mcp";
import type { WiseChannelStatusSnapshot, WiseSkillOption } from "../../services/wiseCapabilityGraph";
import type { WorkflowGraphValidationError } from "../../services/workflowGraphs";
import { buildWorkflowExecutorCatalog } from "../../utils/workflowExecutorRef";
import { normalizeWorkflowStageOutcomeCriteria } from "../../utils/workflowStageOutcomeCriteria";
import type { CanvasNodeItem, CanvasSnapshot, MaterialItem } from "../workflowGraph/workflowX6CanvasShared";
import {
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  LOOP_NODE_HEIGHT,
  LOOP_NODE_WIDTH,
  MATERIALS,
  MATERIAL_NODE_HEIGHT,
  MATERIAL_NODE_WIDTH,
  NOTE_NODE_HEIGHT,
  NOTE_NODE_WIDTH,
  buildEmployeeNodeSummary,
  createBranchPorts,
  createGraphNodeFromSnapshotNode,
  createStarterCanvasSnapshot,
  defaultNodeFieldsForMaterial,
  defaultTitleForMaterialKey,
  ensureWorkflowX6Nodes,
  getEmployeeNodeHeight,
  getMaterialNodeStyle,
  getNoteNodeStyle,
  isAgentMaterialKey,
  isPortConnected,
  refreshNodePorts,
  setPortColor,
  setPortVisible,
  summarizePassthroughNode,
} from "../workflowGraph/workflowX6CanvasShared";
import { WORKFLOW_MATERIAL_CATEGORIES } from "../workflowGraph/workflowMaterialsCatalog";
import {
  buildOptimizeTonePrompt,
  isOptimizeTone,
  WORKFLOW_NODE_OPTIMIZE_TONE_STORAGE_KEY,
  type OptimizeTone,
} from "./optimizeTone";
import { runClaudeQuick } from "../../services/claudeQuick";
import { WorkflowNodeEditModal, type WorkflowNodeEditFormValues } from "./WorkflowNodeEditModal";
import { WorkflowStartNodeEditModal, type WorkflowStartNodeFormValues } from "./WorkflowStartNodeEditModal";
import { WorkflowKnowledgeNodeEditModal, type WorkflowKnowledgeNodeFormValues } from "./WorkflowKnowledgeNodeEditModal";
import { WorkflowBranchNodeEditModal, type WorkflowBranchNodeFormValues } from "./WorkflowBranchNodeEditModal";
import { WorkflowPromptNodeEditModal, type WorkflowPromptNodeFormValues } from "./WorkflowPromptNodeEditModal";
import { WorkflowCodeNodeEditModal, type WorkflowCodeNodeFormValues } from "./WorkflowCodeNodeEditModal";
import { WorkflowLoopNodeEditModal, type WorkflowLoopNodeFormValues } from "./WorkflowLoopNodeEditModal";
import { WorkflowNodePalette } from "./WorkflowNodePalette";
import { WorkflowNodeInspector } from "./WorkflowNodeInspector";
import type { WorkflowExecutorQuickAction } from "./WorkflowExecutorSelector";
import { WorkflowDryRunPanel, type DryRunHighlightState } from "./WorkflowDryRunPanel";
import { canvasSnapshotToWorkflowGraph } from "./workflowGraphMapping";
import { normalizeLoopExitConditions, normalizeLoopMaxIterations, summarizeLoopConfig } from "../../services/workflowLoop";
import { normalizePromptMessages, promptConfigFromNodeData, serializePromptConfigToNodeData } from "../../services/workflowPromptTemplate";
import { codeConfigFromNodeData, serializeCodeConfigToNodeData } from "../../services/workflowCodeExecution";
import { knowledgeConfigFromNodeData, serializeKnowledgeConfigToNodeData } from "../../services/workflowKnowledgeRetrieval";
import { branchPortLabelFromId, normalizeBranchConditions } from "../../services/workflowBranchEvaluation";
import {
  buildMergedStageTaskBasisSelectOptions,
  canvasNodeItemFromX6Node,
  normalizeStageTaskBasisRefsForNode,
  snapshotFromWorkflowGraph,
  toErrorMessage,
} from "./workflowCanvasHelpers";
import { snapshotFingerprint } from "./workflowHistoryReducer";

interface Props {
  value: CanvasSnapshot;
  onChange: (next: CanvasSnapshot) => void;
  employees: EmployeeItem[];
  selectableEmployeeIds: string[];
  collabAgents?: CollabAgentSummary[];
  assistants?: AssistantEntry[];
  availableSkills?: WiseSkillOption[];
  availableMcpServers?: McpServer[];
  channelStatus?: WiseChannelStatusSnapshot | null;
  repositoryPath?: string | null;
  validationErrors?: WorkflowGraphValidationError[];
  focusRequest?: { nodeId: string; seq: number } | null;
  dryRunOpen?: boolean;
  onCloseDryRun?: () => void;
  onOpenTemplateGallery?: () => void;
  onRequestUndo?: () => void;
  onRequestRedo?: () => void;
  onAutoLayout?: (direction: "LR" | "TB") => void;
  onExecutorQuickAction?: (
    action: WorkflowExecutorQuickAction,
    onSelectCreated?: (executorId: string) => void,
  ) => void;
}

function resolveEdgeStroke(sourcePort?: string, targetPort?: string): string {
  if (targetPort === "loop-back-in" || sourcePort === "loop-back") return "#FA8C16";
  if (sourcePort === "else") return "#FF4D4F";
  if (sourcePort === "if" || sourcePort === "loop-next") return "#52C41A";
  if (sourcePort === "loop-body") return "#9254DE";
  if (sourcePort && sourcePort.startsWith("branch-")) return "#9254DE";
  return "#5F95FF";
}

function isEditableInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  if (target.closest(".monaco-editor") || target.closest(".ProseMirror")) return true;
  return false;
}

function pickPreferredOutgoingPort(graph: Graph, sourceNode: X6Node): { sourcePort: string; label?: string } {
  const data = (sourceNode.getData() ?? {}) as Partial<CanvasNodeItem>;
  const edges = graph.getOutgoingEdges(sourceNode) ?? [];
  const usedPorts = new Set(edges.map((e) => e.getSourcePortId()).filter(Boolean));

  if (data.kind === "loop") {
    if (!usedPorts.has("loop-body")) return { sourcePort: "loop-body", label: "循环体" };
    return { sourcePort: "loop-next", label: "下一步" };
  }
  const hasPassReject =
    data.materialKey === "gateway" ||
    (data.materialKey === "employee" && Boolean(data.acceptanceEnabled)) ||
    (data.materialKey === "human" && data.humanApprovalMode !== "confirm_only");
  if (hasPassReject) {
    if (!usedPorts.has("if")) return { sourcePort: "if", label: "通过" };
    return { sourcePort: "else", label: "驳回" };
  }
  if (data.materialKey === "branch") {
    const conditions = normalizeBranchConditions(data.branchConditions);
    const unused = conditions.find((c) => !usedPorts.has(c.portId)) ?? conditions[0];
    if (unused) return { sourcePort: unused.portId, label: unused.label };
  }
  return { sourcePort: "right" };
}

export function WorkflowCanvasEditor({
  value,
  onChange,
  employees,
  selectableEmployeeIds,
  collabAgents = [],
  assistants = [],
  availableSkills = [],
  availableMcpServers = [],
  channelStatus = null,
  repositoryPath,
  validationErrors = [],
  focusRequest = null,
  dryRunOpen = false,
  onCloseDryRun,
  onOpenTemplateGallery,
  onRequestUndo,
  onRequestRedo,
  onAutoLayout,
  onExecutorQuickAction,
}: Props) {
  const graphContainerRef = useRef<HTMLDivElement | null>(null);
  const minimapContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const minimapPluginRef = useRef<MiniMap | null>(null);
  const employeeNameByIdRef = useRef<Record<string, string>>({});
  const syncingRef = useRef(false);
  const connectingRef = useRef(false);
  const lastLocalFingerprintRef = useRef<string | null>(null);
  const valueFingerprintRef = useRef<string>(snapshotFingerprint(value));
  valueFingerprintRef.current = snapshotFingerprint(value);
  const prevNodeCountRef = useRef(0);

  const [draggingMaterialKey, setDraggingMaterialKey] = useState<string | null>(null);
  const [paletteCollapsed, setPaletteCollapsed] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [interactionMode, setInteractionMode] = useState<"pan" | "select">("pan");
  const [zoomPercent, setZoomPercent] = useState(100);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [addDownstreamFromId, setAddDownstreamFromId] = useState<string | null>(null);
  const [quickAddStandaloneOpen, setQuickAddStandaloneOpen] = useState(false);
  const [dryRunHighlight, setDryRunHighlight] = useState<DryRunHighlightState | null>(null);

  const [editingNode, setEditingNode] = useState<CanvasNodeItem | null>(null);
  const [stageTaskBasisSelectOptions, setStageTaskBasisSelectOptions] = useState<{ value: string; label: string }[]>([]);
  const [optimizingField, setOptimizingField] = useState<"stageTask" | "acceptanceCriteria" | null>(null);
  const [optimizingInspectorNodeId, setOptimizingInspectorNodeId] = useState<string | null>(null);
  const [optimizeToneByField, setOptimizeToneByField] = useState<Record<"stageTask" | "acceptanceCriteria", OptimizeTone>>({
    stageTask: "structured",
    acceptanceCriteria: "acceptance",
  });

  const [editForm] = Form.useForm<WorkflowNodeEditFormValues>();
  const [startEditForm] = Form.useForm<WorkflowStartNodeFormValues>();
  const [knowledgeEditForm] = Form.useForm<WorkflowKnowledgeNodeFormValues>();
  const [branchEditForm] = Form.useForm<WorkflowBranchNodeFormValues>();
  const [promptEditForm] = Form.useForm<WorkflowPromptNodeFormValues>();
  const [codeEditForm] = Form.useForm<WorkflowCodeNodeFormValues>();
  const [loopEditForm] = Form.useForm<WorkflowLoopNodeFormValues>();

  const taskContentPreview = useMemo(() => {
    const start = value.nodes.find((node) => node.kind === "start");
    return start?.title?.trim() ? `（开始节点：${start.title}）` : "";
  }, [value.nodes]);

  const workflowVariableOptions = useMemo(() => {
    const start = value.nodes.find((node) => node.kind === "start");
    return (start?.workflowVariables ?? []).map((item) => ({
      value: item.name,
      label: item.label?.trim() ? `${item.label} (${item.name})` : item.name,
    }));
  }, [value.nodes]);

  const selectedNode = useMemo(
    () => (selectedNodeId ? value.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [value.nodes, selectedNodeId],
  );
  const selectedEdge = useMemo(
    () => (selectedEdgeId ? value.edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [value.edges, selectedEdgeId],
  );

  const executorCatalog = useMemo(
    () =>
      buildWorkflowExecutorCatalog({
        employees,
        selectableEmployeeIds,
        collabAgents,
        assistants,
        selectedId: (editingNode?.employeeId ?? selectedNode?.employeeId)?.trim(),
      }),
    [employees, selectableEmployeeIds, collabAgents, assistants, editingNode?.employeeId, selectedNode?.employeeId],
  );
  const fallbackEmployeeId = executorCatalog.defaultExecutorId;

  const dryRunGraph = useMemo(
    () => canvasSnapshotToWorkflowGraph(value, fallbackEmployeeId),
    [value, fallbackEmployeeId],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(WORKFLOW_NODE_OPTIMIZE_TONE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<Record<"stageTask" | "acceptanceCriteria", unknown>>;
      setOptimizeToneByField((prev) => ({
        stageTask: isOptimizeTone(parsed.stageTask) ? parsed.stageTask : prev.stageTask,
        acceptanceCriteria: isOptimizeTone(parsed.acceptanceCriteria) ? parsed.acceptanceCriteria : prev.acceptanceCriteria,
      }));
    } catch {
      // ignore invalid local storage payload
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WORKFLOW_NODE_OPTIMIZE_TONE_STORAGE_KEY, JSON.stringify(optimizeToneByField));
    } catch {
      // ignore write failures
    }
  }, [optimizeToneByField]);

  const employeeNameById = executorCatalog.nameById;
  const employeeOptions = executorCatalog.options;

  useEffect(() => {
    employeeNameByIdRef.current = employeeNameById;
    const graph = graphRef.current;
    if (!graph) return;
    graph.getNodes().forEach((node) => {
      const data = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
      if (data.kind === "material" && isAgentMaterialKey(data.materialKey)) {
        const summary = buildEmployeeNodeSummary(data, employeeNameById);
        node.setAttrByPath("desc1/text", summary.assignee);
      }
    });
  }, [employeeNameById]);

  const mergedBasisOptions = useMemo(
    () => buildMergedStageTaskBasisSelectOptions(value, graphRef.current),
    [value],
  );

  const selectedNodeErrors = useMemo(
    () => (selectedNodeId ? validationErrors.filter((err) => err.nodeId === selectedNodeId) : []),
    [validationErrors, selectedNodeId],
  );

  const emitSnapshot = useCallback(() => {
    if (!graphRef.current) return;
    const next = snapshotFromWorkflowGraph(graphRef.current);
    const nextFp = snapshotFingerprint(next);
    if (nextFp === valueFingerprintRef.current) {
      return;
    }
    lastLocalFingerprintRef.current = nextFp;
    onChange(next);
  }, [onChange]);

  const applyNodeVisual = useCallback(
    (node: X6Node, data: Partial<CanvasNodeItem>) => {
      if (data.kind === "start" || data.kind === "end") {
        node.setAttrByPath("label/text", data.title ?? (data.kind === "start" ? "开始" : "结束"));
        return;
      }
      if (data.kind === "loop") {
        node.setAttrByPath("label/text", data.title ?? "循环");
        node.setAttrByPath(
          "desc/text",
          summarizeLoopConfig({
            label: data.title ?? "循环",
            loopVariables: data.loopVariables,
            loopExitConditions: data.loopExitConditions,
            loopMaxIterations: data.loopMaxIterations,
          }),
        );
        return;
      }
      if (data.kind === "material" && data.materialKey === "note") {
        const noteStyle = getNoteNodeStyle(data.noteColor ?? "yellow");
        node.setAttrs({
          body: { fill: noteStyle.fill, stroke: noteStyle.stroke },
          label: { text: `📝 ${data.title || "画布便签"}`, fill: noteStyle.title },
          desc: { text: (data.noteText || "").trim() || "点击编辑便签说明…", fill: noteStyle.body },
        });
        return;
      }
      const material = MATERIALS[data.materialKey || "employee"] ?? MATERIALS.employee;
      const title = data.title || material.title;
      const isEmployeeNode = isAgentMaterialKey(data.materialKey);
      const employeeSummary = isEmployeeNode ? buildEmployeeNodeSummary(data, employeeNameByIdRef.current) : null;
      const passthroughSummary = !isEmployeeNode ? summarizePassthroughNode(data) : "";
      node.resize(MATERIAL_NODE_WIDTH, isEmployeeNode ? getEmployeeNodeHeight(data) : MATERIAL_NODE_HEIGHT);
      node.setAttrByPath("title/text", title);
      node.setAttrByPath("desc1/text", isEmployeeNode ? employeeSummary?.assignee ?? "" : material.desc);
      node.setAttrByPath("desc2/text", isEmployeeNode ? employeeSummary?.task ?? "" : passthroughSummary);
      node.setAttrByPath("desc3/text", isEmployeeNode ? employeeSummary?.acceptance ?? "" : "");
      node.setAttrByPath("desc4/text", isEmployeeNode ? employeeSummary?.stageSuccess ?? "" : "");
    },
    [],
  );

  async function handleAiOptimizeField(field: "stageTask" | "acceptanceCriteria") {
    const current = String(editForm.getFieldValue(field) ?? "").trim();
    if (!current) {
      message.warning(field === "stageTask" ? "执行任务为空，无法优化。" : "评判标准为空，无法优化。");
      return;
    }
    if (!repositoryPath) {
      message.warning("未关联仓库，无法执行 AI 优化。");
      return;
    }
    const prompt = buildOptimizeTonePrompt({
      field,
      current,
      title: String(editForm.getFieldValue("title") ?? "").trim(),
      tone: optimizeToneByField[field],
    });
    setOptimizingField(field);
    try {
      const cleaned = (
        await runClaudeQuick({
          projectPath: repositoryPath,
          prompt,
          timeoutMs: 120_000,
        })
      )
        .replace(/^```[a-zA-Z]*\s*/g, "")
        .replace(/```$/g, "")
        .trim();
      if (!cleaned) {
        message.warning("AI 优化未返回有效内容。");
        return;
      }
      editForm.setFieldValue(field, cleaned);
    } catch (err) {
      message.error(`AI 优化失败：${toErrorMessage(err, "未知错误")}`);
    } finally {
      setOptimizingField(null);
    }
  }

  const handlePatchNode = useCallback(
    (nodeId: string, patch: Partial<CanvasNodeItem>, opts?: { refreshPorts?: boolean }) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(nodeId);
      if (!cell || !cell.isNode()) return;
      const node = cell as X6Node;
      const currentData = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
      const nextData: Partial<CanvasNodeItem> = {
        ...currentData,
        ...patch,
      };
      node.setData(nextData, { overwrite: true });
      if (opts?.refreshPorts && nextData.kind === "material") {
        node.setProp(
          "ports",
          createBranchPorts(nextData.materialKey, nextData.branchConditions, {
            acceptanceEnabled: nextData.acceptanceEnabled || nextData.materialKey === "gateway",
            humanApprovalMode: nextData.humanApprovalMode,
          }),
        );
        refreshNodePorts(graph, node, false);
      }
      applyNodeVisual(node, nextData);
      emitSnapshot();
    },
    [applyNodeVisual, emitSnapshot],
  );

  const handleAiOptimizeInspectorTask = useCallback(
    async (nodeId: string, currentText: string, title: string) => {
      if (!currentText.trim()) {
        message.warning("阶段任务为空，无法优化。");
        return;
      }
      if (!repositoryPath) {
        message.warning("未关联仓库，无法执行 AI 润色。");
        return;
      }
      setOptimizingInspectorNodeId(nodeId);
      try {
        const prompt = buildOptimizeTonePrompt({
          field: "stageTask",
          current: currentText.trim(),
          title: title.trim(),
          tone: optimizeToneByField.stageTask,
        });
        const cleaned = (
          await runClaudeQuick({
            projectPath: repositoryPath,
            prompt,
            timeoutMs: 120_000,
          })
        )
          .replace(/^```[a-zA-Z]*\s*/g, "")
          .replace(/```$/g, "")
          .trim();
        if (!cleaned) {
          message.warning("AI 润色未返回有效内容。");
          return;
        }
        handlePatchNode(nodeId, { stageTask: cleaned });
        message.success("已完成 AI 润色");
      } catch (err) {
        message.error(`AI 润色失败：${toErrorMessage(err, "未知错误")}`);
      } finally {
        setOptimizingInspectorNodeId(null);
      }
    },
    [repositoryPath, optimizeToneByField.stageTask, handlePatchNode],
  );

  const handlePatchEdge = useCallback(
    (edgeId: string, patch: { label?: string }) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(edgeId);
      if (!cell || !cell.isEdge()) return;
      const edge = cell as X6Edge;
      const text = (patch.label ?? "").trim();
      if (text) {
        edge.setLabels([{ attrs: { label: { text, fill: "#595959", fontSize: 11 } } }]);
      } else {
        edge.setLabels([]);
      }
      emitSnapshot();
    },
    [emitSnapshot],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(nodeId);
      if (cell) {
        graph.removeCell(cell);
        setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
        emitSnapshot();
      }
    },
    [emitSnapshot],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(edgeId);
      if (cell) {
        graph.removeCell(cell);
        setSelectedEdgeId((prev) => (prev === edgeId ? null : prev));
        emitSnapshot();
      }
    },
    [emitSnapshot],
  );

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(nodeId);
      if (!cell || !cell.isNode()) return;
      const item = canvasNodeItemFromX6Node(cell as X6Node);
      if (item.kind === "start" || item.kind === "end") {
        message.warning("开始/结束节点不支持复制");
        return;
      }
      const newId = `${item.kind === "loop" ? "loop" : `node-${item.materialKey || "item"}`}-${crypto.randomUUID().slice(0, 8)}`;
      const cloned: CanvasNodeItem = {
        ...item,
        id: newId,
        title: `${item.title} 副本`,
        x: item.x + 48,
        y: item.y + 48,
      };
      const added = graph.addNode(createGraphNodeFromSnapshotNode(cloned, employeeNameByIdRef.current));
      refreshNodePorts(graph, added, false);
      setSelectedNodeId(newId);
      setSelectedEdgeId(null);
      emitSnapshot();
    },
    [emitSnapshot],
  );

  const openEditModal = useCallback(
    (node: X6Node) => {
      const payload = canvasNodeItemFromX6Node(node);
      if (payload.kind === "start") {
        setEditingNode(payload);
        startEditForm.setFieldsValue({
          title: payload.title,
          workflowVariables: payload.workflowVariables ?? [],
        });
        return;
      }
      if (payload.kind === "loop") {
        setEditingNode(payload);
        loopEditForm.setFieldsValue({
          title: payload.title,
          loopMaxIterations: normalizeLoopMaxIterations(payload.loopMaxIterations),
          loopVariables: payload.loopVariables ?? [],
          loopExitConditions: normalizeLoopExitConditions(payload.loopExitConditions),
        });
        return;
      }
      if (payload.kind === "material" && payload.materialKey === "branch") {
        setEditingNode(payload);
        branchEditForm.setFieldsValue({
          title: payload.title,
          branchCriteria: payload.branchCriteria || "",
          branchConditions: normalizeBranchConditions(payload.branchConditions),
        });
        return;
      }
      if (payload.kind === "material" && payload.materialKey === "prompt") {
        setEditingNode(payload);
        const config = promptConfigFromNodeData({
          label: payload.title,
          promptTemplate: payload.promptTemplate,
          promptMessages: payload.promptMessages,
          promptInjectionMode: payload.promptInjectionMode,
          promptRequireAcknowledgement: payload.promptRequireAcknowledgement,
        });
        promptEditForm.setFieldsValue({
          title: payload.title,
          messages: config.messages,
          injectionMode: config.injectionMode,
          requireAcknowledgement: config.requireAcknowledgement,
        });
        return;
      }
      if (payload.kind === "material" && payload.materialKey === "code") {
        setEditingNode(payload);
        const config = codeConfigFromNodeData({
          label: payload.title,
          codeScript: payload.codeScript,
          codeMode: payload.codeMode,
          codeLanguage: payload.codeLanguage,
          codeSource: payload.codeSource,
          codeInputBindings: payload.codeInputBindings,
          codeOutputVariables: payload.codeOutputVariables,
          codeRequireStructuredOutput: payload.codeRequireStructuredOutput,
          codeWorkingDirectory: payload.codeWorkingDirectory,
          codeTimeoutSeconds: payload.codeTimeoutSeconds,
        });
        codeEditForm.setFieldsValue({
          title: payload.title,
          mode: config.mode,
          language: config.language,
          source: config.source,
          inputBindings: config.inputBindings,
          outputVariables: config.outputVariables,
          requireStructuredOutput: config.requireStructuredOutput,
          workingDirectory: config.workingDirectory ?? "",
          timeoutSeconds: config.timeoutSeconds,
        });
        return;
      }
      if (payload.kind === "material" && payload.materialKey === "knowledge") {
        setEditingNode(payload);
        const config = knowledgeConfigFromNodeData({
          label: payload.title,
          knowledgeQuery: payload.knowledgeQuery,
          knowledgeSearchMode: payload.knowledgeSearchMode,
          knowledgeNodeKinds: payload.knowledgeNodeKinds,
          knowledgeTopK: payload.knowledgeTopK,
          knowledgeSubgraphHop: payload.knowledgeSubgraphHop,
          knowledgeSubgraphDirection: payload.knowledgeSubgraphDirection,
          knowledgePathPrefix: payload.knowledgePathPrefix,
          knowledgeOutputMode: payload.knowledgeOutputMode,
          knowledgeRequireCitation: payload.knowledgeRequireCitation,
          knowledgeOutputVariable: payload.knowledgeOutputVariable,
          knowledgeSupplementQueries: payload.knowledgeSupplementQueries,
        });
        knowledgeEditForm.setFieldsValue({
          title: payload.title,
          query: config.query,
          searchMode: config.searchMode,
          nodeKinds: config.nodeKinds,
          topK: config.topK,
          subgraphHop: config.subgraphHop,
          subgraphDirection: config.subgraphDirection,
          pathPrefix: config.pathPrefix ?? "",
          outputMode: config.outputMode,
          requireCitation: config.requireCitation,
          outputVariable: config.outputVariable ?? "",
          supplementQueries: config.supplementQueries,
        });
        return;
      }
      if (payload.kind !== "material" || !isAgentMaterialKey(payload.materialKey)) {
        return;
      }
      const basisRefsNormalized = normalizeStageTaskBasisRefsForNode(payload);
      setEditingNode(payload);
      setStageTaskBasisSelectOptions(buildMergedStageTaskBasisSelectOptions(value, graphRef.current));
      const stageList = normalizeWorkflowStageOutcomeCriteria(payload.stageSuccessCriteria);
      editForm.setFieldsValue({
        title: payload.title,
        stageTask: payload.stageTask || "",
        stageTaskBasisRefs: basisRefsNormalized.length > 0 ? basisRefsNormalized : undefined,
        employeeId: payload.employeeId,
        stageSuccessCriteria: stageList.length > 0 ? stageList : [],
        acceptanceEnabled: payload.acceptanceEnabled ?? false,
        acceptanceCriteria: payload.acceptanceCriteria || "",
      });
    },
    [value, editForm, startEditForm, loopEditForm, branchEditForm, promptEditForm, codeEditForm, knowledgeEditForm],
  );

  const openEditModalById = useCallback(
    (nodeId: string) => {
      const graph = graphRef.current;
      if (!graph) return;
      const cell = graph.getCellById(nodeId);
      if (cell?.isNode()) {
        openEditModal(cell as X6Node);
      }
    },
    [openEditModal],
  );

  const openEditModalRef = useRef(openEditModal);
  openEditModalRef.current = openEditModal;

  useEffect(() => {
    if (!graphContainerRef.current) return;
    ensureWorkflowX6Nodes();
    const graph = new Graph({
      container: graphContainerRef.current,
      async: false,
      grid: {
        size: 14,
        visible: true,
        type: "dot",
        args: { color: "#d9dde5", thickness: 1.5 },
      },
      panning: true,
      mousewheel: { enabled: true, minScale: 0.4, maxScale: 2.5 },
      connecting: {
        allowBlank: false,
        allowLoop: false,
        allowNode: false,
        allowEdge: false,
        snap: { radius: 26 },
        connector: "smooth",
        connectionPoint: "anchor",
        highlight: true,
        validateMagnet({ magnet }) {
          return Boolean(magnet) && magnet?.getAttribute("magnet") !== "false";
        },
        validateConnection({ targetMagnet }) {
          return Boolean(targetMagnet);
        },
      },
      highlighting: {
        magnetAdsorbed: {
          name: "stroke",
          args: {
            attrs: {
              fill: "#5F95FF",
              stroke: "#5F95FF",
            },
          },
        },
      },
    });

    graph.use(
      new Snapline({
        enabled: true,
        sharp: true,
      }),
    );
    graph.use(
      new Selection({
        enabled: true,
        multiple: true,
        rubberband: false,
        movable: true,
        showNodeSelectionBox: true,
        pointerEvents: "none",
      }),
    );

    graphRef.current = graph;

    const loadSnapshot = (snapshot: CanvasSnapshot, center: boolean) => {
      syncingRef.current = true;
      connectingRef.current = false;
      const selectionPlugin = graph.getPlugin<Selection>("selection");
      selectionPlugin?.clean();
      const cells = [
        ...snapshot.nodes.map((node) =>
          graph.createNode(createGraphNodeFromSnapshotNode(node, employeeNameByIdRef.current)),
        ),
        ...snapshot.edges.map((edge) =>
          graph.createEdge({
            id: edge.id,
            source: { cell: edge.source, port: edge.sourcePort },
            target: { cell: edge.target, port: edge.targetPort },
            labels: edge.label
              ? [{ attrs: { label: { text: edge.label, fill: "#595959", fontSize: 11 } } }]
              : undefined,
            attrs: {
              line: {
                stroke: resolveEdgeStroke(edge.sourcePort, edge.targetPort),
                strokeWidth: 2,
                targetMarker: "classic",
              },
            },
          }),
        ),
      ];
      graph.resetCells(cells);
      graph.getNodes().forEach((node) => {
        node.getPorts().forEach((port) => {
          const portId = String(port.id);
          setPortColor(node, portId, portId ? isPortConnected(graph, node, portId) : false);
          setPortVisible(node, portId, false);
        });
        refreshNodePorts(graph, node, false);
      });
      if (center && snapshot.nodes.length > 0) {
        graph.centerContent();
      }
      prevNodeCountRef.current = snapshot.nodes.length;
      syncingRef.current = false;
    };

    loadSnapshot(value, true);

    let disposed = false;
    let resizeRaf1 = 0;
    let resizeRaf2 = 0;
    const resizeGraph = () => {
      if (disposed) return;
      const el = graphContainerRef.current;
      if (!el) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width > 0 && height > 0) {
        graph.resize(width, height);
      }
    };
    const scheduleResizeGraph = () => {
      resizeGraph();
      resizeRaf1 = window.requestAnimationFrame(() => {
        resizeRaf1 = 0;
        resizeGraph();
        if (disposed) return;
        resizeRaf2 = window.requestAnimationFrame(() => {
          resizeRaf2 = 0;
          resizeGraph();
        });
      });
    };
    scheduleResizeGraph();
    const resizeAfterLayoutId = window.setTimeout(resizeGraph, 120);
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resizeGraph) : null;
    resizeObserver?.observe(graphContainerRef.current);
    if (canvasWrapperRef.current) {
      resizeObserver?.observe(canvasWrapperRef.current);
    }

    const handleChange = () => {
      if (!syncingRef.current) emitSnapshot();
    };
    const updateZoom = () => {
      setZoomPercent(Math.round(graph.zoom() * 100));
    };

    graph.on("node:mouseup", handleChange);
    graph.on("edge:removed", handleChange);
    graph.on("edge:connected", handleChange);
    graph.on("scale", updateZoom);

    graph.on("node:click", ({ node }: { node: X6Node }) => {
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
    });
    graph.on("edge:click", ({ edge }: { edge: X6Edge }) => {
      setSelectedEdgeId(edge.id);
      setSelectedNodeId(null);
    });
    graph.on("blank:click", () => {
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
    });

    graph.on("node:mouseenter", ({ node }: { node: X6Node }) => {
      const data = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
      const tools: Array<{ name: string; args?: Record<string, unknown> }> = [];
      if (data.kind !== "end" && data.materialKey !== "note") {
        tools.push({
          name: "button",
          args: {
            x: "100%",
            y: 0,
            offset: { x: -38, y: 10 },
            markup: [
              {
                tagName: "circle",
                selector: "button",
                attrs: { r: 9, fill: "#1677ff", stroke: "#fff", strokeWidth: 1.5, cursor: "pointer" },
              },
              {
                tagName: "path",
                selector: "icon",
                attrs: {
                  d: "M -4 0 L 4 0 M 0 -4 L 0 4",
                  stroke: "#fff",
                  strokeWidth: 1.6,
                  strokeLinecap: "round",
                  pointerEvents: "none",
                },
              },
            ],
            onClick({ cell }: { cell: X6Node }) {
              setAddDownstreamFromId(cell.id);
            },
          },
        });
      }
      tools.push({ name: "button-remove", args: { x: "100%", y: 0, offset: { x: -12, y: 10 } } });
      node.addTools(tools);
      refreshNodePorts(graph, node, true);
    });
    graph.on("node:mouseleave", ({ node }: { node: X6Node }) => {
      node.removeTools();
      if (connectingRef.current) return;
      refreshNodePorts(graph, node, false);
    });
    graph.on("node:port:mousedown", () => {
      connectingRef.current = true;
      graph.getNodes().forEach((node) => refreshNodePorts(graph, node, true));
    });
    graph.on("node:dblclick", ({ node }: { node: X6Node }) => {
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      openEditModalRef.current(node);
    });
    graph.on("edge:mouseenter", ({ edge }: { edge: X6Edge }) => {
      edge.addTools([
        { name: "vertices" },
        { name: "source-arrowhead" },
        { name: "target-arrowhead" },
        { name: "button-remove", args: { distance: -38 } },
      ]);
    });
    graph.on("edge:mouseleave", ({ edge }: { edge: X6Edge }) => {
      edge.removeTools();
    });
    graph.on("edge:added", ({ edge }) => {
      if (syncingRef.current) return;
      connectingRef.current = true;
      const sourceId = edge.getSourceCellId();
      const sourcePort = edge.getSourcePortId();
      const targetId = edge.getTargetCellId();
      const targetPort = edge.getTargetPortId();
      if (sourceId && sourcePort) {
        const sourceNode = graph.getCellById(sourceId);
        if (sourceNode && sourceNode.isNode()) refreshNodePorts(graph, sourceNode, false);
      }
      if (targetId && targetPort) {
        const targetNode = graph.getCellById(targetId);
        if (targetNode && targetNode.isNode()) refreshNodePorts(graph, targetNode, false);
      }
    });
    graph.on("edge:removed", ({ edge }) => {
      if (syncingRef.current) return;
      const sourceId = edge.getSourceCellId();
      const targetId = edge.getTargetCellId();
      if (sourceId) {
        const sourceNode = graph.getCellById(sourceId);
        if (sourceNode && sourceNode.isNode()) refreshNodePorts(graph, sourceNode, false);
      }
      if (targetId) {
        const targetNode = graph.getCellById(targetId);
        if (targetNode && targetNode.isNode()) refreshNodePorts(graph, targetNode, false);
      }
    });
    graph.on("edge:connected", ({ edge }) => {
      connectingRef.current = false;
      const sourcePort = edge.getSourcePortId();
      const targetPort = edge.getTargetPortId();
      const sourceId = edge.getSourceCellId();
      if (sourceId) {
        const sourceNode = graph.getCellById(sourceId);
        if (sourceNode?.isNode()) {
          const data = (sourceNode.getData() ?? {}) as Partial<CanvasNodeItem>;
          const label =
            targetPort === "loop-back-in"
              ? "返回循环"
              : data.materialKey === "branch" && sourcePort
                ? branchPortLabelFromId(sourcePort, data.branchConditions)
                : data.kind === "loop"
                  ? sourcePort === "loop-body"
                    ? "循环体"
                    : sourcePort === "loop-next"
                      ? "下一步"
                      : undefined
                  : sourcePort === "loop-back"
                    ? "返回循环"
                    : sourcePort === "if"
                      ? "通过"
                      : sourcePort === "else"
                        ? "驳回"
                        : undefined;
          if (label) {
            edge.setLabels([{ attrs: { label: { text: label, fill: "#595959", fontSize: 11 } } }]);
          }
          edge.setAttrByPath("line/stroke", resolveEdgeStroke(sourcePort, targetPort));
        }
      }
      graph.getNodes().forEach((node) => refreshNodePorts(graph, node, false));
      if (!syncingRef.current) emitSnapshot();
    });
    graph.on("node:mouseup", () => {
      if (!connectingRef.current) return;
      connectingRef.current = false;
      graph.getNodes().forEach((node) => refreshNodePorts(graph, node, false));
    });
    graph.on("blank:mouseup", () => {
      connectingRef.current = false;
      graph.getNodes().forEach((node) => refreshNodePorts(graph, node, false));
    });

    return () => {
      disposed = true;
      if (resizeRaf1) window.cancelAnimationFrame(resizeRaf1);
      if (resizeRaf2) window.cancelAnimationFrame(resizeRaf2);
      window.clearTimeout(resizeAfterLayoutId);
      resizeObserver?.disconnect();
      minimapPluginRef.current = null;
      graph.dispose();
      graphRef.current = null;
    };
  }, []);

  // Toggle pan vs rubberband selection mode
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const selection = graph.getPlugin<Selection>("selection");
    if (interactionMode === "select") {
      graph.disablePanning();
      selection?.enableRubberband();
    } else {
      selection?.disableRubberband();
      graph.enablePanning();
    }
  }, [interactionMode]);

  // Mount/unmount MiniMap dynamically
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    if (showMinimap && minimapContainerRef.current) {
      if (!minimapPluginRef.current) {
        const plugin = new MiniMap({
          container: minimapContainerRef.current,
          width: 196,
          height: 124,
          padding: 8,
          scalable: true,
        });
        graph.use(plugin);
        minimapPluginRef.current = plugin;
      }
    } else if (!showMinimap && minimapPluginRef.current) {
      minimapPluginRef.current.dispose();
      minimapPluginRef.current = null;
      if (minimapContainerRef.current) {
        minimapContainerRef.current.innerHTML = "";
      }
    }
  }, [showMinimap]);

  // External snapshot sync (template load / undo / redo / auto-layout)
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const incomingFp = snapshotFingerprint(value);
    if (lastLocalFingerprintRef.current !== null && lastLocalFingerprintRef.current === incomingFp) {
      lastLocalFingerprintRef.current = null;
      prevNodeCountRef.current = value.nodes.length;
      return;
    }
    lastLocalFingerprintRef.current = null;
    ensureWorkflowX6Nodes();
    syncingRef.current = true;
    connectingRef.current = false;
    const selectionPlugin = graph.getPlugin<Selection>("selection");
    selectionPlugin?.clean();
    const cells = [
      ...value.nodes.map((node) =>
        graph.createNode(createGraphNodeFromSnapshotNode(node, employeeNameByIdRef.current)),
      ),
      ...value.edges.map((edge) =>
        graph.createEdge({
          id: edge.id,
          source: { cell: edge.source, port: edge.sourcePort },
          target: { cell: edge.target, port: edge.targetPort },
          labels: edge.label
            ? [{ attrs: { label: { text: edge.label, fill: "#595959", fontSize: 11 } } }]
            : undefined,
          attrs: {
            line: {
              stroke: resolveEdgeStroke(edge.sourcePort, edge.targetPort),
              strokeWidth: 2,
              targetMarker: "classic",
            },
          },
        }),
      ),
    ];
    graph.resetCells(cells);
    graph.getNodes().forEach((node) => refreshNodePorts(graph, node, false));
    if (prevNodeCountRef.current === 0 && value.nodes.length > 0) {
      graph.centerContent();
    }
    prevNodeCountRef.current = value.nodes.length;
    syncingRef.current = false;
  }, [value]);

  // Apply validation error & dry-run highlight styles on X6 nodes
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const invalidNodeIds = new Set(validationErrors.map((e) => e.nodeId).filter(Boolean));
    const visitedSet = new Set(dryRunHighlight?.visitedNodeIds ?? []);
    const activeId = dryRunHighlight?.activeNodeId ?? null;

    graph.getNodes().forEach((node) => {
      const data = (node.getData() ?? {}) as Partial<CanvasNodeItem>;
      let defaultStroke = "#5F95FF";
      let defaultWidth = 1.2;
      if (data.kind === "start") {
        defaultStroke = "#1677FF";
        defaultWidth = 1.5;
      } else if (data.kind === "end") {
        defaultStroke = "#FF4D4F";
        defaultWidth = 1.5;
      } else if (data.kind === "loop") {
        defaultStroke = "#9254DE";
        defaultWidth = 1.5;
      } else if (data.materialKey === "note") {
        defaultStroke = getNoteNodeStyle(data.noteColor ?? "yellow").stroke;
      } else {
        defaultStroke = getMaterialNodeStyle(data.theme ?? "green").border;
      }

      if (activeId && node.id === activeId) {
        node.setAttrByPath("body/stroke", "#1677FF");
        node.setAttrByPath("body/strokeWidth", 3);
      } else if (visitedSet.has(node.id)) {
        node.setAttrByPath("body/stroke", "#52C41A");
        node.setAttrByPath("body/strokeWidth", 2.5);
      } else if (invalidNodeIds.has(node.id)) {
        node.setAttrByPath("body/stroke", "#FF4D4F");
        node.setAttrByPath("body/strokeWidth", 2.4);
      } else if (selectedNodeId === node.id) {
        node.setAttrByPath("body/stroke", "#1677FF");
        node.setAttrByPath("body/strokeWidth", 2.2);
      } else {
        node.setAttrByPath("body/stroke", defaultStroke);
        node.setAttrByPath("body/strokeWidth", defaultWidth);
      }
    });
  }, [validationErrors, dryRunHighlight, selectedNodeId, value]);

  // Focus & select node on external request (e.g. from Validation Checklist click)
  useEffect(() => {
    if (!focusRequest?.nodeId) return;
    const graph = graphRef.current;
    if (!graph) return;
    const cell = graph.getCellById(focusRequest.nodeId);
    if (cell?.isNode()) {
      graph.centerCell(cell);
      setSelectedNodeId(cell.id);
      setSelectedEdgeId(null);
    }
  }, [focusRequest]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (editingNode) return;
      if (isEditableInputTarget(event.target)) return;

      const isMod = event.metaKey || event.ctrlKey;
      if (isMod && event.key.toLowerCase() === "z" && !event.shiftKey) {
        if (onRequestUndo) {
          event.preventDefault();
          onRequestUndo();
        }
        return;
      }
      if ((isMod && event.key.toLowerCase() === "z" && event.shiftKey) || (isMod && event.key.toLowerCase() === "y")) {
        if (onRequestRedo) {
          event.preventDefault();
          onRequestRedo();
        }
        return;
      }
      if (isMod && event.key.toLowerCase() === "d") {
        if (selectedNodeId) {
          event.preventDefault();
          handleDuplicateNode(selectedNodeId);
        }
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (selectedNodeId) {
          event.preventDefault();
          handleDeleteNode(selectedNodeId);
        } else if (selectedEdgeId) {
          event.preventDefault();
          handleDeleteEdge(selectedEdgeId);
        }
        return;
      }
      if (event.key === "Escape") {
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
        setAddDownstreamFromId(null);
        setQuickAddStandaloneOpen(false);
        return;
      }
      if (!isMod && (event.key === "0" || (event.shiftKey && event.key === "!"))) {
        event.preventDefault();
        zoomToFit();
        return;
      }
      if (!isMod && (event.key === "=" || event.key === "+")) {
        event.preventDefault();
        zoomIn();
        return;
      }
      if (!isMod && event.key === "-") {
        event.preventDefault();
        zoomOut();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    editingNode,
    selectedNodeId,
    selectedEdgeId,
    onRequestUndo,
    onRequestRedo,
    handleDuplicateNode,
    handleDeleteNode,
    handleDeleteEdge,
  ]);

  function appendMaterialNode(
    material: MaterialItem,
    x?: number,
    y?: number,
    connectFromNodeId?: string,
  ): X6Node | null {
    const graph = graphRef.current;
    if (!graph) return null;

    let createdNode: X6Node | null = null;
    const sourceNode = connectFromNodeId ? graph.getCellById(connectFromNodeId) : null;
    const sourcePos = sourceNode?.isNode() ? (sourceNode as X6Node).position() : null;
    const sourceSize = sourceNode?.isNode() ? (sourceNode as X6Node).size() : null;

    const smartX = x ?? (sourcePos && sourceSize ? sourcePos.x + sourceSize.width + 92 : undefined);
    const smartY = y ?? (sourcePos ? sourcePos.y : undefined);

    if (material.key === "loop") {
      const id = `loop-${crypto.randomUUID().slice(0, 8)}`;
      const existing = graph.getNodes().filter((node) => (node.getData() as Partial<CanvasNodeItem>)?.kind === "loop").length;
      createdNode = graph.addNode(
        createGraphNodeFromSnapshotNode(
          {
            id,
            kind: "loop",
            title: material.title,
            x: smartX ?? 240 + (existing % 2) * 280,
            y: smartY ?? 100 + Math.floor(existing / 2) * 140,
            ...defaultNodeFieldsForMaterial("loop"),
          },
          employeeNameByIdRef.current,
        ),
      );
    } else if (material.key === "start" || material.key === "end") {
      const targetKind = material.key as "start" | "end";
      const exists = graph
        .getNodes()
        .some((node) => ((node.getData() as Partial<CanvasNodeItem> | undefined)?.kind ?? "") === targetKind);
      if (exists) {
        message.warning(`${material.title}节点已存在`);
        return null;
      }
      const existingFlowCount = graph.getNodes().filter((node) => {
        const kind = (node.getData() as Partial<CanvasNodeItem> | undefined)?.kind;
        return kind === "start" || kind === "end";
      }).length;
      createdNode = graph.addNode(
        createGraphNodeFromSnapshotNode(
          {
            id: `${targetKind}-${crypto.randomUUID().slice(0, 8)}`,
            kind: targetKind,
            title: material.title,
            x: smartX ?? 80 + existingFlowCount * 280,
            y: smartY ?? 160,
          },
          employeeNameByIdRef.current,
        ),
      );
    } else {
      const id = `node-${material.key}-${crypto.randomUUID().slice(0, 8)}`;
      const existing = graph.getNodes().filter((node) => (node.getData() as Partial<CanvasNodeItem>)?.kind === "material").length;
      const defaultEmployeeId = isAgentMaterialKey(material.key) ? fallbackEmployeeId : undefined;
      createdNode = graph.addNode(
        createGraphNodeFromSnapshotNode(
          {
            id,
            kind: "material",
            title: defaultTitleForMaterialKey(material.key),
            materialKey: material.key,
            theme: material.theme,
            employeeId: defaultEmployeeId,
            x: smartX ?? 240 + (existing % 3) * 240,
            y: smartY ?? 80 + Math.floor(existing / 3) * 150,
            ...defaultNodeFieldsForMaterial(material.key),
          },
          employeeNameByIdRef.current,
        ),
      );
    }

    if (createdNode) {
      refreshNodePorts(graph, createdNode, false);
      if (sourceNode?.isNode() && material.key !== "note" && material.key !== "start") {
        const { sourcePort, label } = pickPreferredOutgoingPort(graph, sourceNode as X6Node);
        const stroke = resolveEdgeStroke(sourcePort, "left");
        graph.addEdge({
          id: `edge-${crypto.randomUUID().slice(0, 8)}`,
          source: { cell: sourceNode.id, port: sourcePort },
          target: { cell: createdNode.id, port: "left" },
          labels: label ? [{ attrs: { label: { text: label, fill: "#595959", fontSize: 11 } } }] : undefined,
          attrs: { line: { stroke, strokeWidth: 2, targetMarker: "classic" } },
        });
        refreshNodePorts(graph, sourceNode as X6Node, false);
        refreshNodePorts(graph, createdNode, false);
      }
      setSelectedNodeId(createdNode.id);
      setSelectedEdgeId(null);
      emitSnapshot();
    }
    return createdNode;
  }

  function handleCanvasDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const materialKey = event.dataTransfer.getData("application/x-wise-material") || draggingMaterialKey;
    setDraggingMaterialKey(null);
    if (!materialKey || !MATERIALS[materialKey]) return;
    const container = graphContainerRef.current;
    const graph = graphRef.current;
    if (!container || !graph) return;
    const rect = container.getBoundingClientRect();
    const dropLocal = graph.clientToLocal(event.clientX, event.clientY);
    const centerLocal = graph.clientToLocal(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const zoom = graph.zoom() || 1;
    const localViewportWidth = rect.width / zoom;
    const localViewportHeight = rect.height / zoom;
    const padding = 12;
    const nodeWidth =
      materialKey === "start" || materialKey === "end"
        ? FLOW_NODE_WIDTH
        : materialKey === "loop"
          ? LOOP_NODE_WIDTH
          : materialKey === "note"
            ? NOTE_NODE_WIDTH
            : MATERIAL_NODE_WIDTH;
    const nodeHeight =
      materialKey === "start" || materialKey === "end"
        ? FLOW_NODE_HEIGHT
        : materialKey === "loop"
          ? LOOP_NODE_HEIGHT
          : materialKey === "note"
            ? NOTE_NODE_HEIGHT
            : MATERIAL_NODE_HEIGHT;
    const minX = centerLocal.x - localViewportWidth / 2 + padding;
    const maxX = centerLocal.x + localViewportWidth / 2 - nodeWidth - padding;
    const minY = centerLocal.y - localViewportHeight / 2 + padding;
    const maxY = centerLocal.y + localViewportHeight / 2 - nodeHeight - padding;
    const desiredX = dropLocal.x - nodeWidth / 2;
    const desiredY = dropLocal.y - nodeHeight / 2;
    const clampedX = Math.min(Math.max(desiredX, minX), Math.max(minX, maxX));
    const clampedY = Math.min(Math.max(desiredY, minY), Math.max(minY, maxY));
    appendMaterialNode(MATERIALS[materialKey], clampedX, clampedY);
  }

  function zoomIn() {
    const graph = graphRef.current;
    if (!graph) return;
    graph.zoom(0.1, { minScale: 0.4, maxScale: 2.5 });
    setZoomPercent(Math.round(graph.zoom() * 100));
  }

  function zoomOut() {
    const graph = graphRef.current;
    if (!graph) return;
    graph.zoom(-0.1, { minScale: 0.4, maxScale: 2.5 });
    setZoomPercent(Math.round(graph.zoom() * 100));
  }

  function resetZoom() {
    const graph = graphRef.current;
    if (!graph) return;
    graph.zoomTo(1);
    setZoomPercent(100);
  }

  function zoomToFit() {
    const graph = graphRef.current;
    if (!graph) return;
    graph.zoomToFit({ padding: 36, maxScale: 1.5 });
    setZoomPercent(Math.round(graph.zoom() * 100));
  }

  function focusNodeById(nodeId: string) {
    const graph = graphRef.current;
    if (!graph) return;
    const cell = graph.getCellById(nodeId);
    if (cell?.isNode()) {
      graph.centerCell(cell);
    }
  }

  async function handleSubmitStartNodeEdit() {
    if (!editingNode || editingNode.kind !== "start" || !graphRef.current) return;
    const values = await startEditForm.validateFields();
    handlePatchNode(editingNode.id, {
      title: values.title.trim(),
      workflowVariables: values.workflowVariables ?? [],
    });
    setEditingNode(null);
  }

  async function handleSubmitLoopNodeEdit() {
    if (!editingNode || editingNode.kind !== "loop" || !graphRef.current) return;
    const values = await loopEditForm.validateFields();
    handlePatchNode(editingNode.id, {
      title: values.title.trim(),
      loopMaxIterations: normalizeLoopMaxIterations(values.loopMaxIterations),
      loopVariables: values.loopVariables ?? [],
      loopExitConditions: normalizeLoopExitConditions(values.loopExitConditions),
    });
    setEditingNode(null);
  }

  async function handleSubmitBranchNodeEdit() {
    if (!editingNode || editingNode.materialKey !== "branch" || !graphRef.current) return;
    const values = await branchEditForm.validateFields();
    const branchConditions = normalizeBranchConditions(values.branchConditions);
    handlePatchNode(
      editingNode.id,
      {
        title: values.title.trim(),
        branchCriteria: values.branchCriteria?.trim() ?? "",
        branchConditions,
      },
      { refreshPorts: true },
    );
    setEditingNode(null);
  }

  async function handleSubmitPromptNodeEdit() {
    if (!editingNode || editingNode.materialKey !== "prompt" || !graphRef.current) return;
    const values = await promptEditForm.validateFields();
    const messages = normalizePromptMessages(values.messages);
    if (!messages.some((m) => m.content.trim())) {
      message.error("请至少填写一条有效消息内容。");
      return;
    }
    const serialized = serializePromptConfigToNodeData({
      messages,
      injectionMode: values.injectionMode,
      requireAcknowledgement: values.requireAcknowledgement,
    });
    handlePatchNode(editingNode.id, {
      title: values.title.trim(),
      ...serialized,
    });
    setEditingNode(null);
  }

  async function handleSubmitCodeNodeEdit() {
    if (!editingNode || editingNode.kind !== "material" || !graphRef.current) return;
    const values = await codeEditForm.validateFields();
    const serialized = serializeCodeConfigToNodeData({
      mode: values.mode,
      language: values.language,
      source: values.source,
      inputBindings: values.inputBindings ?? [],
      outputVariables: values.outputVariables ?? [],
      requireStructuredOutput: values.requireStructuredOutput,
      workingDirectory: values.workingDirectory?.trim() || undefined,
      timeoutSeconds: values.timeoutSeconds,
    });
    handlePatchNode(editingNode.id, {
      title: values.title.trim(),
      ...serialized,
    });
    setEditingNode(null);
  }

  async function handleSubmitKnowledgeNodeEdit() {
    if (!editingNode || editingNode.kind !== "material" || !graphRef.current) return;
    const values = await knowledgeEditForm.validateFields();
    const serialized = serializeKnowledgeConfigToNodeData({
      query: values.query,
      searchMode: values.searchMode,
      nodeKinds: values.nodeKinds ?? [],
      topK: values.topK,
      subgraphHop: values.subgraphHop,
      subgraphDirection: values.subgraphDirection,
      pathPrefix: values.pathPrefix?.trim() || undefined,
      outputMode: values.outputMode,
      requireCitation: values.requireCitation,
      outputVariable: values.outputVariable?.trim() || undefined,
      supplementQueries: (values.supplementQueries ?? []).map((item) => String(item ?? "").trim()).filter(Boolean),
    });
    handlePatchNode(editingNode.id, {
      title: values.title.trim(),
      ...serialized,
    });
    setEditingNode(null);
  }

  async function handleSubmitNodeEdit() {
    if (!editingNode || !graphRef.current) return;
    const values = await editForm.validateFields();
    const stageSuccessCriteria = normalizeWorkflowStageOutcomeCriteria(values.stageSuccessCriteria);
    const basisRefsRaw = values.stageTaskBasisRefs;
    const basisRefs = Array.isArray(basisRefsRaw)
      ? [...new Set(basisRefsRaw.filter((ref): ref is string => typeof ref === "string").map((ref) => ref.trim()).filter(Boolean))]
      : [];
    if (basisRefs.length > 0) {
      const validRefs = new Set(buildMergedStageTaskBasisSelectOptions(value, graphRef.current).map((option) => option.value));
      for (const ref of basisRefs) {
        if (!validRefs.has(ref)) {
          message.error("阶段任务依据中有成果已不存在，请重新选择或清空。");
          return;
        }
      }
    }
    const patch: Partial<CanvasNodeItem> = {
      title: values.title.trim(),
      stageTask: values.stageTask.trim(),
      employeeId: values.employeeId,
      acceptanceEnabled: values.acceptanceEnabled,
      acceptanceCriteria: values.acceptanceEnabled ? values.acceptanceCriteria.trim() : "",
      stageTaskBasisRefs: basisRefs.length > 0 ? basisRefs : undefined,
      stageTaskBasisRef: undefined,
      stageSuccessCriteria: stageSuccessCriteria.length > 0 ? stageSuccessCriteria : undefined,
    };
    handlePatchNode(editingNode.id, patch, { refreshPorts: true });
    setEditingNode(null);
    setStageTaskBasisSelectOptions([]);
  }

  function handleCloseNodeEdit() {
    setEditingNode(null);
    setStageTaskBasisSelectOptions([]);
    setOptimizingField(null);
  }

  const editingAgentNode =
    editingNode && editingNode.kind === "material" && isAgentMaterialKey(editingNode.materialKey) ? editingNode : null;
  const editingStartNode = editingNode && editingNode.kind === "start" ? editingNode : null;
  const editingKnowledgeNode =
    editingNode && editingNode.kind === "material" && editingNode.materialKey === "knowledge" ? editingNode : null;
  const editingLoopNode = editingNode && editingNode.kind === "loop" ? editingNode : null;
  const editingBranchNode =
    editingNode && editingNode.kind === "material" && editingNode.materialKey === "branch" ? editingNode : null;
  const editingPromptNode =
    editingNode && editingNode.kind === "material" && editingNode.materialKey === "prompt" ? editingNode : null;
  const editingCodeNode =
    editingNode && editingNode.kind === "material" && editingNode.materialKey === "code" ? editingNode : null;

  const showRightInspector = !dryRunOpen && Boolean(selectedNode || selectedEdge);

  return (
    <>
      <div className="app-workflow-x6" ref={canvasWrapperRef}>
        <WorkflowNodePalette
          collapsed={paletteCollapsed}
          onToggleCollapse={() => setPaletteCollapsed((prev) => !prev)}
          onDragStartMaterial={setDraggingMaterialKey}
          onDragEndMaterial={() => setDraggingMaterialKey(null)}
          onClickMaterial={(item) => appendMaterialNode(item, undefined, undefined, selectedNodeId ?? undefined)}
          onOpenTemplateGallery={onOpenTemplateGallery}
        />

        <div
          className={`app-workflow-x6__canvas${draggingMaterialKey ? " app-workflow-x6__canvas--dragging" : ""}`}
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDrop={handleCanvasDrop}
        >
          <div className="app-workflow-x6__graph-host" ref={graphContainerRef} />

          {/* 空画布快速引导 */}
          {value.nodes.length === 0 ? (
            <div className="app-workflow-x6__empty-guide">
              <Typography.Title level={5} style={{ margin: "0 0 6px" }}>
                开始编排你的智能体工作流
              </Typography.Title>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 14, fontSize: 12 }}>
                从左侧拖拽或点击节点添加到画布，或直接一键生成标准起步骨架与主流模板。
              </Typography.Paragraph>
              <Space size={8} wrap>
                <Button
                  type="primary"
                  size="small"
                  icon={<ThunderboltOutlined />}
                  onClick={() => onChange(createStarterCanvasSnapshot(fallbackEmployeeId))}
                >
                  生成起步流程（开始 → Agent → 结束）
                </Button>
                {onOpenTemplateGallery ? (
                  <Button size="small" icon={<AppstoreAddOutlined />} onClick={onOpenTemplateGallery}>
                    浏览预设模板库
                  </Button>
                ) : null}
              </Space>
            </div>
          ) : null}

          {/* 迷你地图容器 */}
          <div
            ref={minimapContainerRef}
            className={`app-workflow-x6__minimap${showMinimap ? " app-workflow-x6__minimap--visible" : ""}`}
          />

          {/* 主流底部悬浮控制栏 */}
          <div className="app-workflow-x6__bottom-dock">
            <Tooltip title={selectedNodeId ? "在当前选中节点后快速添加下游节点" : "快速添加节点到画布"}>
              <Button
                size="small"
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => {
                  if (selectedNodeId) {
                    setAddDownstreamFromId(selectedNodeId);
                  } else {
                    setQuickAddStandaloneOpen(true);
                  }
                }}
              >
                添加节点
              </Button>
            </Tooltip>

            <span className="app-workflow-x6__dock-divider" />

            <Tooltip title={interactionMode === "pan" ? "当前：拖动画布模式（点击切换框选）" : "当前：框选模式（点击切换拖动）"}>
              <Button
                size="small"
                type={interactionMode === "select" ? "primary" : "text"}
                icon={interactionMode === "pan" ? <DragOutlined /> : <BorderOutlined />}
                onClick={() => setInteractionMode((m) => (m === "pan" ? "select" : "pan"))}
                aria-label="切换画布交互模式"
              />
            </Tooltip>

            <span className="app-workflow-x6__dock-divider" />

            <Tooltip title="缩小画布 (-)">
              <Button size="small" type="text" icon={<MinusOutlined />} onClick={zoomOut} aria-label="缩小画布" />
            </Tooltip>
            <Tooltip title="点击重置为 100%">
              <button type="button" className="app-workflow-x6__zoom-pill" onClick={resetZoom}>
                {zoomPercent}%
              </button>
            </Tooltip>
            <Tooltip title="放大画布 (+)">
              <Button size="small" type="text" icon={<PlusOutlined />} onClick={zoomIn} aria-label="放大画布" />
            </Tooltip>
            <Tooltip title="适配全部节点到视口 (0)">
              <Button size="small" type="text" icon={<FullscreenOutlined />} onClick={zoomToFit} aria-label="适配画布" />
            </Tooltip>

            <span className="app-workflow-x6__dock-divider" />

            {onAutoLayout ? (
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    { key: "LR", label: "水平整理（左 → 右）", onClick: () => onAutoLayout("LR") },
                    { key: "TB", label: "垂直整理（上 → 下）", onClick: () => onAutoLayout("TB") },
                  ],
                }}
              >
                <Tooltip title="一键自动整理布局">
                  <Button size="small" type="text" icon={<ApartmentOutlined />}>
                    整理
                  </Button>
                </Tooltip>
              </Dropdown>
            ) : null}

            <Tooltip title={showMinimap ? "隐藏小地图" : "显示小地图"}>
              <Button
                size="small"
                type={showMinimap ? "primary" : "text"}
                icon={<CompressOutlined />}
                onClick={() => setShowMinimap((v) => !v)}
                aria-label="切换小地图"
              />
            </Tooltip>

            <Popover
              placement="top"
              title="画布快捷键"
              content={
                <div className="app-workflow-x6__shortcuts-list">
                  <div><kbd>点击节点</kbd> 右侧属性面板实时编辑</div>
                  <div><kbd>双击节点</kbd> 打开宽屏富文本 / Monaco 弹窗</div>
                  <div><kbd>⌘S</kbd> 保存草稿 · <kbd>⌘Z / ⌘⇧Z</kbd> 撤销 / 重做</div>
                  <div><kbd>⌘D</kbd> 复制选中节点 · <kbd>Delete</kbd> 删除节点或连线</div>
                  <div><kbd>0</kbd> 适配全图 · <kbd>+ / -</kbd> 缩放画布 · <kbd>拖拽空白</kbd> 平移</div>
                </div>
              }
            >
              <Button size="small" type="text" icon={<QuestionCircleOutlined />} aria-label="快捷键说明" />
            </Popover>
          </div>
        </div>

        {/* 右侧动态面板：试运行调试器 OR 节点/连线属性面板 */}
        {dryRunOpen ? (
          <WorkflowDryRunPanel
            graph={dryRunGraph}
            snapshot={value}
            onClose={() => onCloseDryRun?.()}
            onHighlightChange={setDryRunHighlight}
            onFocusNode={focusNodeById}
          />
        ) : showRightInspector ? (
          <WorkflowNodeInspector
            selectedNode={selectedNode}
            selectedEdge={selectedEdge}
            allNodes={value.nodes}
            allEdges={value.edges}
            onSelectNode={(nodeId) => {
              setSelectedNodeId(nodeId);
              setSelectedEdgeId(null);
              focusNodeById(nodeId);
            }}
            employees={employees}
            selectableEmployeeIds={selectableEmployeeIds}
            collabAgents={collabAgents}
            assistants={assistants}
            availableSkills={availableSkills}
            availableMcpServers={availableMcpServers}
            channelStatus={channelStatus}
            onExecutorQuickAction={
              onExecutorQuickAction
                ? (action, targetNodeId) =>
                    onExecutorQuickAction(action, (executorId) => {
                      handlePatchNode(targetNodeId, { employeeId: executorId });
                    })
                : undefined
            }
            stageTaskBasisSelectOptions={mergedBasisOptions}
            variableOptions={workflowVariableOptions}
            nodeErrors={selectedNodeErrors}
            onPatchNode={handlePatchNode}
            onPatchEdge={handlePatchEdge}
            onDeleteNode={handleDeleteNode}
            onDeleteEdge={handleDeleteEdge}
            onDuplicateNode={handleDuplicateNode}
            onAddDownstream={(nodeId) => setAddDownstreamFromId(nodeId)}
            onOpenAdvancedModal={openEditModalById}
            onAiOptimizeStageTask={handleAiOptimizeInspectorTask}
            optimizingNodeId={optimizingInspectorNodeId}
            canOptimize={Boolean(repositoryPath)}
            onClose={() => {
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
            }}
          />
        ) : null}
      </div>

      {/* 快速添加节点弹窗（支持自动连接下游或直接添加到画布） */}
      <Modal
        title={addDownstreamFromId ? "选择要添加并连接的下游节点" : "快速添加节点到画布"}
        open={Boolean(addDownstreamFromId) || quickAddStandaloneOpen}
        onCancel={() => {
          setAddDownstreamFromId(null);
          setQuickAddStandaloneOpen(false);
        }}
        footer={null}
        width={520}
        zIndex={1250}
        destroyOnHidden
      >
        <div className="app-workflow-quick-add-grid">
          {WORKFLOW_MATERIAL_CATEGORIES.flatMap((cat) => cat.materialKeys)
            .filter((key) => (addDownstreamFromId ? key !== "start" && key !== "note" : true))
            .map((key) => {
              const item = MATERIALS[key];
              if (!item) return null;
              return (
                <button
                  key={item.key}
                  type="button"
                  className="app-workflow-x6__material-item"
                  onClick={() => {
                    appendMaterialNode(item, undefined, undefined, addDownstreamFromId ?? undefined);
                    setAddDownstreamFromId(null);
                    setQuickAddStandaloneOpen(false);
                  }}
                >
                  <span className={`app-workflow-x6__material-icon app-workflow-x6__material-icon--${item.theme}`}>
                    {item.iconText}
                  </span>
                  <span className="app-workflow-x6__material-body">
                    <span className="app-workflow-x6__material-title">{item.title}</span>
                    <span className="app-workflow-x6__material-desc">{item.desc}</span>
                  </span>
                </button>
              );
            })}
        </div>
      </Modal>

      {/* 保留原有宽屏高级编辑弹窗，供双击或点击「高级弹窗」时使用 */}
      <WorkflowNodeEditModal
        editingNode={editingAgentNode}
        form={editForm}
        stageTaskBasisSelectOptions={stageTaskBasisSelectOptions}
        employeeOptions={employeeOptions}
        employees={employees}
        selectableEmployeeIds={selectableEmployeeIds}
        collabAgents={collabAgents}
        assistants={assistants}
        onExecutorQuickAction={
          onExecutorQuickAction
            ? (action) =>
                onExecutorQuickAction(action, (executorId) => {
                  editForm.setFieldValue("employeeId", executorId);
                })
            : undefined
        }
        optimizeToneByField={optimizeToneByField}
        optimizingField={optimizingField}
        canOptimize={Boolean(repositoryPath)}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitNodeEdit()}
        onOptimize={(field) => void handleAiOptimizeField(field)}
        onOptimizeToneChange={(field, tone) => setOptimizeToneByField((prev) => ({ ...prev, [field]: tone }))}
      />
      <WorkflowStartNodeEditModal
        editingNode={editingStartNode}
        form={startEditForm}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitStartNodeEdit()}
      />
      <WorkflowKnowledgeNodeEditModal
        editingNode={editingKnowledgeNode}
        form={knowledgeEditForm}
        variableOptions={workflowVariableOptions}
        taskContentPreview={taskContentPreview}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitKnowledgeNodeEdit()}
      />
      <WorkflowLoopNodeEditModal
        editingNode={editingLoopNode}
        form={loopEditForm}
        variableOptions={workflowVariableOptions}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitLoopNodeEdit()}
      />
      <WorkflowBranchNodeEditModal
        editingNode={editingBranchNode}
        form={branchEditForm}
        variableOptions={workflowVariableOptions}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitBranchNodeEdit()}
      />
      <WorkflowPromptNodeEditModal
        editingNode={editingPromptNode}
        form={promptEditForm}
        variableOptions={workflowVariableOptions}
        taskContentPreview={taskContentPreview}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitPromptNodeEdit()}
      />
      <WorkflowCodeNodeEditModal
        editingNode={editingCodeNode}
        form={codeEditForm}
        variableOptions={workflowVariableOptions}
        taskContentPreview={taskContentPreview}
        onCancel={handleCloseNodeEdit}
        onSubmit={() => void handleSubmitCodeNodeEdit()}
      />
    </>
  );
}
