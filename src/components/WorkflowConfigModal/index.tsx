import {
  ApartmentOutlined,
  AppstoreAddOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  CompassOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  EllipsisOutlined,
  ExclamationCircleOutlined,
  NodeIndexOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RedoOutlined,
  RocketOutlined,
  SaveOutlined,
  SendOutlined,
  SettingOutlined,
  StarOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  UndoOutlined,
  UploadOutlined,
  UserOutlined,
} from "@ant-design/icons";
import {
  Badge,
  Button,
  Dropdown,
  Input,
  Modal,
  Popover,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  EmployeeItem,
  Repository,
  WorkflowGraph,
  WorkflowTemplateItem,
  WorkflowTemplateStage,
} from "../../types";
import type { AssistantEntry } from "../../types/assistant";
import type { CollabAgentSummary } from "../../types/collaboration";
import { listAssistants } from "../../services/assistants";
import { listCollabAgents, onCollabChanged } from "../../services/collaboration";
import {
  loadWiseAvailableCapabilities,
  type WiseAvailableCapabilities,
  type WorkflowCapabilityLinkSummary,
} from "../../services/wiseCapabilityGraph";
import { getAssistantsSnapshot, setAssistantsCache, subscribeAssistants } from "../../stores/assistantsStore";
import { buildWorkflowExecutorCatalog } from "../../utils/workflowExecutorRef";
import type {
  WorkflowGraphItem,
  WorkflowGraphValidationError,
  WorkflowGraphValidationResult,
} from "../../services/workflowGraphs";
import { validateWorkflowGraphStructure } from "../../services/workflowGraphValidation";
import { autoLayoutCanvasSnapshot, type WorkflowLayoutDirection } from "../../services/workflowAutoLayout";
import { exportWorkflowDsl, type WorkflowDslImportResult } from "../../services/workflowDsl";
import { WORKFLOW_PRESET_TEMPLATES, type WorkflowPresetTemplate } from "../../services/workflowPresets";
import { applyWorkflowValidationQuickFix, canAutoFixValidationError } from "../../services/workflowQuickFix";
import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";
import {
  createDefaultCanvasSnapshot,
  createStarterCanvasSnapshot,
  isAgentMaterialKey,
} from "../workflowGraph/workflowX6CanvasShared";
import { WorkflowCanvasEditor as WorkflowCanvasEditorImpl } from "./WorkflowCanvasEditor";
import { WorkflowTemplateGalleryModal } from "./WorkflowTemplateGalleryModal";
import { WorkflowDslImportModal } from "./WorkflowDslImportModal";
import type { WorkflowExecutorQuickAction } from "./WorkflowExecutorSelector";
import { WorkflowExecutorQuickModals } from "./WorkflowExecutorQuickModals";
import { WorkflowIntegrationModal } from "./WorkflowIntegrationModal";
import {
  WorkflowRunNowModal,
  type RunWorkflowNowInput,
  type RunWorkflowNowResult,
} from "./WorkflowRunNowModal";
import { defaultNodeFieldsForMaterial } from "../workflowGraph/workflowX6CanvasShared";
import {
  canvasSnapshotToStages as canvasSnapshotToStagesImpl,
  canvasSnapshotToWorkflowGraph as canvasSnapshotToWorkflowGraphImpl,
  workflowGraphToCanvasSnapshot as workflowGraphToCanvasSnapshotImpl,
} from "./workflowGraphMapping";
import {
  getWorkflowValidationGroupTitle as getWorkflowValidationGroupTitleImpl,
  getWorkflowValidationSuggestion as getWorkflowValidationSuggestionImpl,
} from "./workflowValidationCopy";
import {
  createWorkflowHistoryState,
  snapshotFingerprint,
  workflowHistoryReducer,
} from "./workflowHistoryReducer";
import "./index.css";

type GraphStatus = "published" | "draft" | "unknown" | "none";

function renderWorkflowGraphStatusTag(status: GraphStatus) {
  if (status === "published") return <Tag color="success">已发布</Tag>;
  if (status === "draft") return <Tag color="processing">草稿</Tag>;
  if (status === "unknown") return <Tag color="warning">未知</Tag>;
  return <Tag>未生成</Tag>;
}

function triggerJsonDownload(filename: string, content: string) {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

interface Props {
  open: boolean;
  inline?: boolean;
  loading: boolean;
  employees: EmployeeItem[];
  templates: WorkflowTemplateItem[];
  projects?: { id: string; name: string }[];
  /** workflowId -> [projectId, ...] map loaded from backend */
  workflowProjectIds?: Record<string, string[]>;
  onClose: () => void;
  onSaveTemplate: (input: {
    workflowId?: string;
    name: string;
    isDefault: boolean;
    stages: WorkflowTemplateStage[];
    projectIds?: string[];
  }) => Promise<WorkflowTemplateItem>;
  onLoadGraphItem: (workflowId: string) => Promise<WorkflowGraphItem | null>;
  onSaveGraph: (input: { workflowId: string; graph: WorkflowGraph; status?: "draft" | "published" }) => Promise<void>;
  onValidateGraph: (graph: WorkflowGraph) => Promise<WorkflowGraphValidationResult>;
  onDeleteTemplate: (workflowId: string) => Promise<void>;
  repositoryPath?: string | null;
  selectableEmployeeIds?: string[];
  initialWorkflowId?: string | null;
  runWorkflowRequest?: { workflowId: string; nonce: number } | null;
  repositories?: Repository[];
  activeRepositoryId?: number | null;
  workflowLinkSummaries?: Record<string, WorkflowCapabilityLinkSummary>;
  onRunWorkflowNow?: (input: RunWorkflowNowInput) => Promise<RunWorkflowNowResult>;
  onOpenSessionInChat?: (sessionId: string) => void;
  onOpenRunsTab?: () => void;
}

export function WorkflowConfigModal({
  open,
  inline = false,
  loading,
  employees,
  templates,
  projects,
  workflowProjectIds = {},
  onClose,
  onSaveTemplate,
  onLoadGraphItem,
  onSaveGraph,
  onValidateGraph,
  onDeleteTemplate,
  repositoryPath,
  selectableEmployeeIds = [],
  initialWorkflowId = null,
  runWorkflowRequest = null,
  repositories = [],
  activeRepositoryId = null,
  workflowLinkSummaries = {},
  onRunWorkflowNow,
  onOpenSessionInChat,
  onOpenRunsTab,
}: Props) {
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [workflowName, setWorkflowName] = useState("");
  const [workflowIsDefault, setWorkflowIsDefault] = useState(false);
  const [editingProjectIds, setEditingProjectIds] = useState<string[]>([]);
  const [history, dispatchHistory] = useReducer(
    workflowHistoryReducer,
    undefined,
    () => createWorkflowHistoryState(createDefaultCanvasSnapshot()),
  );
  const canvasSnapshot = history.present;
  const undoStack = history.past;
  const redoStack = history.future;
  const [isDirty, setIsDirty] = useState(false);

  const editingLoadSeqRef = useRef(0);
  const nameInputRef = useRef<{ focus: () => void } | null>(null);
  const presentFingerprintRef = useRef(snapshotFingerprint(canvasSnapshot));
  presentFingerprintRef.current = snapshotFingerprint(canvasSnapshot);
  const [serverValidationErrors, setServerValidationErrors] = useState<WorkflowGraphValidationError[]>([]);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number } | null>(null);
  const [graphStatusByWorkflowId, setGraphStatusByWorkflowId] = useState<Record<string, string>>({});
  const [teamKeyword, setTeamKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<GraphStatus | "all">("all");
  const [emptyPresetCategory, setEmptyPresetCategory] = useState<"全部" | WorkflowPresetTemplate["category"]>("全部");
  const [canvasEditorOpen, setCanvasEditorOpen] = useState(false);
  const [presetModalMode, setPresetModalMode] = useState<"create" | "apply" | null>(null);
  const [publishingPresetId, setPublishingPresetId] = useState<string | null>(null);
  const [publishingRowId, setPublishingRowId] = useState<string | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [localEmployees, setLocalEmployees] = useState<EmployeeItem[]>(employees);
  const [collabAgents, setCollabAgents] = useState<CollabAgentSummary[]>([]);
  const [assistants, setAssistants] = useState<AssistantEntry[]>(() => getAssistantsSnapshot());
  const [executorModalAction, setExecutorModalAction] = useState<WorkflowExecutorQuickAction | null>(null);
  const onExecutorCreatedRef = useRef<((executorId: string) => void) | undefined>(undefined);
  const [wiseCapabilities, setWiseCapabilities] = useState<WiseAvailableCapabilities>({
    skills: [],
    mcpServers: [],
    channels: {
      feishuConfigured: false,
      wecomConfigured: false,
      telegramConfigured: false,
      dingtalkRunning: false,
      genericWsRunning: false,
      webhookBaseUrl: null,
      configuredOutboundCount: 0,
      connectedGatewayCount: 0,
    },
  });
  const [integrationTarget, setIntegrationTarget] = useState<{
    workflowId: string | null;
    workflowName: string;
    graph: WorkflowGraph | null;
    fromCanvas: boolean;
  } | null>(null);
  const [runNowTarget, setRunNowTarget] = useState<{
    workflow: WorkflowTemplateItem;
    graph: WorkflowGraph | null;
  } | null>(null);

  useEffect(() => {
    setLocalEmployees(employees);
  }, [employees]);

  const reloadCollabAgents = useCallback(() => {
    void listCollabAgents(false)
      .then((items) => {
        setCollabAgents(items);
      })
      .catch(() => {
        // ignore in test or non-Tauri environments
      });
  }, []);

  const handleTriggerExecutorAction = useCallback(
    (action: WorkflowExecutorQuickAction, onSelectCreated?: (executorId: string) => void) => {
      onExecutorCreatedRef.current = onSelectCreated;
      setExecutorModalAction(action);
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlistenCollab: (() => void) | undefined;

    const loadCollabAgents = () => {
      void listCollabAgents(false)
        .then((items) => {
          if (!disposed) setCollabAgents(items);
        })
        .catch(() => {
          // ignore in test or non-Tauri environments
        });
    };

    loadCollabAgents();
    void onCollabChanged((reqId) => {
      if (reqId == null) loadCollabAgents();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenCollab = fn;
      })
      .catch(() => {});

    const unsubscribeAssistants = subscribeAssistants((rows) => {
      if (!disposed) setAssistants(rows);
    });
    void listAssistants()
      .then((rows) => {
        if (!disposed) {
          setAssistants(rows);
          setAssistantsCache(rows);
        }
      })
      .catch(() => {
        // ignore in test or non-Tauri environments
      });

    void loadWiseAvailableCapabilities()
      .then((caps) => {
        if (!disposed) setWiseCapabilities(caps);
      })
      .catch(() => {
        // ignore in test or non-Tauri environments
      });

    return () => {
      disposed = true;
      unlistenCollab?.();
      unsubscribeAssistants();
    };
  }, [open]);

  const fallbackEmployeeId = useMemo(
    () =>
      buildWorkflowExecutorCatalog({
        employees: localEmployees,
        selectableEmployeeIds,
        collabAgents,
        assistants,
      }).defaultExecutorId,
    [localEmployees, selectableEmployeeIds, collabAgents, assistants],
  );

  const projectNameById = useMemo(
    () => Object.fromEntries((projects ?? []).map((p) => [p.id, p.name])),
    [projects],
  );

  const canvasStageCount = useMemo(
    () => canvasSnapshot.nodes.filter((node) => node.kind === "material" && isAgentMaterialKey(node.materialKey)).length,
    [canvasSnapshot.nodes],
  );
  const canvasNodeCount = canvasSnapshot.nodes.length;
  const canvasAssignedAgentRoleCount = useMemo(
    () =>
      new Set(
        canvasSnapshot.nodes
          .filter((node) => node.kind === "material" && isAgentMaterialKey(node.materialKey))
          .map((node) => node.employeeId?.trim())
          .filter((employeeId): employeeId is string => Boolean(employeeId)),
      ).size,
    [canvasSnapshot.nodes],
  );
  const canvasFlowEdgeCount = canvasSnapshot.edges.length;
  const currentGraphStatus = (editingTemplateId ? graphStatusByWorkflowId[editingTemplateId] ?? "none" : "none") as GraphStatus;
  const editingTemplate = useMemo(
    () => templates.find((item) => item.id === editingTemplateId) ?? null,
    [templates, editingTemplateId],
  );

  // Live client-side structure validation for real-time Checklist & red node highlights
  const liveValidationResult = useMemo(() => {
    if (!canvasEditorOpen) return { ok: true, errors: [] as WorkflowGraphValidationError[] };
    const graph = canvasSnapshotToWorkflowGraphImpl(canvasSnapshot, fallbackEmployeeId);
    return validateWorkflowGraphStructure(graph);
  }, [canvasEditorOpen, canvasSnapshot, fallbackEmployeeId]);

  const effectiveValidationErrors = useMemo(() => {
    const merged = [...liveValidationResult.errors];
    const existingKeys = new Set(merged.map((e) => `${e.code}:${e.nodeId ?? ""}:${e.edgeId ?? ""}`));
    for (const err of serverValidationErrors) {
      const k = `${err.code}:${err.nodeId ?? ""}:${err.edgeId ?? ""}`;
      if (!existingKeys.has(k)) {
        merged.push(err);
      }
    }
    return merged;
  }, [liveValidationResult.errors, serverValidationErrors]);

  const groupedValidationErrors = useMemo(() => {
    const grouped = new Map<string, WorkflowGraphValidationError[]>();
    for (const error of effectiveValidationErrors) {
      const group = getWorkflowValidationGroupTitleImpl(error.code);
      const current = grouped.get(group) ?? [];
      current.push(error);
      grouped.set(group, current);
    }
    return Array.from(grouped.entries());
  }, [effectiveValidationErrors]);

  useEffect(() => {
    if (!open) {
      setCanvasEditorOpen(false);
      return;
    }
    const workflowId = initialWorkflowId?.trim() ?? "";
    if (!workflowId) return;
    if (editingTemplateId === workflowId) return;
    const template = templates.find((item) => item.id === workflowId);
    if (template) {
      void startEditingTemplate(template);
    }
  }, [open, initialWorkflowId, templates, editingTemplateId]);

  const handledRunRequestNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!open || !runWorkflowRequest || !onRunWorkflowNow) return;
    if (handledRunRequestNonceRef.current === runWorkflowRequest.nonce) return;
    const template = templates.find((item) => item.id === runWorkflowRequest.workflowId);
    if (!template) return;
    handledRunRequestNonceRef.current = runWorkflowRequest.nonce;
    void openRunNowForRow(template);
  }, [open, runWorkflowRequest, onRunWorkflowNow, templates]);

  const statusFilterOptions = useMemo(
    () => [
      { value: "all", label: "全部状态" },
      { value: "published", label: "已发布" },
      { value: "draft", label: "草稿" },
      { value: "unknown", label: "未知" },
      { value: "none", label: "未生成" },
    ],
    [],
  );

  const filteredTemplates = useMemo(() => {
    const keyword = teamKeyword.trim().toLowerCase();
    return templates.filter((item) => {
      const nameMatch =
        !keyword ||
        item.name.toLowerCase().includes(keyword) ||
        item.stages.some((stage) => stage.name.toLowerCase().includes(keyword));
      const status = (graphStatusByWorkflowId[item.id] ?? "none") as GraphStatus;
      const statusMatch = statusFilter === "all" || status === statusFilter;
      return nameMatch && statusMatch;
    });
  }, [graphStatusByWorkflowId, statusFilter, teamKeyword, templates]);

  useEffect(() => {
    if (!open || templates.length === 0) return;
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        templates.map(async (template) => {
          try {
            const item = await onLoadGraphItem(template.id);
            return [template.id, item?.status ?? "none"] as const;
          } catch {
            return [template.id, "unknown"] as const;
          }
        }),
      );
      if (!cancelled) {
        setGraphStatusByWorkflowId(Object.fromEntries(entries));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, templates, onLoadGraphItem]);

  useEffect(() => {
    if (!editingTemplateId) return;
    const stillExists = templates.some((item) => item.id === editingTemplateId);
    if (!stillExists) {
      forceCloseCanvasEditor();
    }
  }, [templates, editingTemplateId]);

  const commitCanvasChange = useCallback((next: CanvasSnapshot, opts?: { forceNewStep?: boolean }) => {
    const nextFp = snapshotFingerprint(next);
    if (nextFp === presentFingerprintRef.current) {
      return;
    }
    dispatchHistory({ type: "commit", snapshot: next, forceNewStep: opts?.forceNewStep });
    setServerValidationErrors([]);
    setIsDirty(true);
  }, []);

  const handleUndo = useCallback(() => {
    dispatchHistory({ type: "undo" });
    setServerValidationErrors([]);
    setIsDirty(true);
  }, []);

  const handleRedo = useCallback(() => {
    dispatchHistory({ type: "redo" });
    setServerValidationErrors([]);
    setIsDirty(true);
  }, []);

  const handleAutoLayout = useCallback(
    (direction: WorkflowLayoutDirection) => {
      const laidOut = autoLayoutCanvasSnapshot(canvasSnapshot, { direction });
      commitCanvasChange(laidOut, { forceNewStep: true });
      message.success(direction === "LR" ? "已按水平方向自动整理布局" : "已按垂直方向自动整理布局");
    },
    [canvasSnapshot, commitCanvasChange],
  );

  function resetEditorState(initialSnapshot?: CanvasSnapshot, name = "", isDefault = false) {
    setEditingTemplateId(null);
    setEditingProjectIds([]);
    dispatchHistory({ type: "reset", snapshot: initialSnapshot ?? createStarterCanvasSnapshot(fallbackEmployeeId) });
    setServerValidationErrors([]);
    setWorkflowName(name);
    setWorkflowIsDefault(isDefault);
    setDryRunOpen(false);
    setChecklistOpen(false);
    setIsDirty(false);
  }

  function forceCloseCanvasEditor() {
    setCanvasEditorOpen(false);
    resetEditorState(createDefaultCanvasSnapshot());
  }

  function requestCloseCanvasEditor() {
    if (!isDirty) {
      forceCloseCanvasEditor();
      return;
    }
    Modal.confirm({
      title: "存在未保存的画布改动",
      content: "离开工作流画布将丢弃未保存的编辑，确认返回列表吗？",
      okText: "丢弃并返回",
      cancelText: "继续编辑",
      okButtonProps: { danger: true },
      zIndex: 1300,
      onOk: () => forceCloseCanvasEditor(),
    });
  }

  function openNewProtocolEditor() {
    resetEditorState(createStarterCanvasSnapshot(fallbackEmployeeId), "", false);
    setCanvasEditorOpen(true);
  }

  function resolveUniqueWorkflowName(baseName: string): string {
    const existingNames = new Set(templates.map((t) => t.name.trim()));
    if (!existingNames.has(baseName)) return baseName;
    let idx = 2;
    while (existingNames.has(`${baseName} (${idx})`)) {
      idx += 1;
    }
    return `${baseName} (${idx})`;
  }

  function handleApplyOrCreateFromPreset(preset: WorkflowPresetTemplate) {
    const built = preset.buildSnapshot(fallbackEmployeeId);
    if (presetModalMode === "apply" && canvasEditorOpen) {
      commitCanvasChange(built, { forceNewStep: true });
      if (!workflowName.trim()) {
        setWorkflowName(preset.name);
      }
      setPresetModalMode(null);
      message.success(`已套用模板「${preset.name}」`);
      return;
    }
    resetEditorState(built, resolveUniqueWorkflowName(preset.name), false);
    setIsDirty(true);
    setPresetModalMode(null);
    setCanvasEditorOpen(true);
    message.success(`已基于模板「${preset.name}」创建画布`);
  }

  async function handleQuickPublishPreset(preset: WorkflowPresetTemplate) {
    setPublishingPresetId(preset.id);
    try {
      const built = preset.buildSnapshot(fallbackEmployeeId);
      const uniqueName = resolveUniqueWorkflowName(preset.name);
      const graph = canvasSnapshotToWorkflowGraphImpl(built, fallbackEmployeeId);
      const stages = canvasSnapshotToStagesImpl(built, localEmployees);
      if (stages.length === 0) {
        resetEditorState(built, uniqueName, false);
        setIsDirty(true);
        setPresetModalMode(null);
        setCanvasEditorOpen(true);
        message.warning("请先在画布中确认执行角色后再发布");
        return;
      }
      const validation = await onValidateGraph(graph);
      if (!validation.ok) {
        resetEditorState(built, uniqueName, false);
        setServerValidationErrors(validation.errors);
        setIsDirty(true);
        setPresetModalMode(null);
        setCanvasEditorOpen(true);
        setChecklistOpen(true);
        message.warning(`模板有 ${validation.errors.length} 项待补全（如执行角色），已为你打开画布与检查清单`);
        return;
      }
      const saved = await onSaveTemplate({
        name: uniqueName,
        isDefault: templates.length === 0,
        stages,
        projectIds: [],
      });
      await onSaveGraph({ workflowId: saved.id, graph, status: "published" });
      setGraphStatusByWorkflowId((prev) => ({ ...prev, [saved.id]: "published" }));
      setPresetModalMode(null);
      if (onRunWorkflowNow) {
        setRunNowTarget({ workflow: saved, graph });
        message.success(`已一键启用「${saved.name}」，可直接启动运行`);
      } else {
        message.success(`已一键启用并发布工作流「${saved.name}」，现在可直接运行`);
      }
    } catch (error) {
      message.error(`一键启用失败：${error instanceof Error ? error.message : "未知错误"}`);
    } finally {
      setPublishingPresetId(null);
    }
  }

  async function handleQuickPublishRow(row: WorkflowTemplateItem) {
    setPublishingRowId(row.id);
    try {
      const graphItem = await onLoadGraphItem(row.id);
      if (!graphItem?.graph || graphItem.graph.nodes.length === 0) {
        message.info("该工作流尚未生成画布，已为你打开编辑器");
        await startEditingTemplate(row);
        return;
      }
      const validation = await onValidateGraph(graphItem.graph);
      if (!validation.ok) {
        await startEditingTemplate(row);
        setServerValidationErrors(validation.errors);
        setChecklistOpen(true);
        message.warning(`画布存在 ${validation.errors.length} 项待修复问题，请按检查清单处理后发布`);
        return;
      }
      await onSaveGraph({ workflowId: row.id, graph: graphItem.graph, status: "published" });
      setGraphStatusByWorkflowId((prev) => ({ ...prev, [row.id]: "published" }));
      message.success(`已发布工作流「${row.name}」，现在可以直接运行`);
    } catch (error) {
      message.error(`发布失败：${error instanceof Error ? error.message : "未知错误"}`);
    } finally {
      setPublishingRowId(null);
    }
  }

  async function handleToggleDefaultRow(row: WorkflowTemplateItem) {
    try {
      await onSaveTemplate({
        workflowId: row.id,
        name: row.name,
        isDefault: !row.isDefault,
        stages: row.stages,
        projectIds: workflowProjectIds[row.id] ?? [],
      });
      message.success(row.isDefault ? `已取消「${row.name}」的默认工作流设置` : `已将「${row.name}」设为默认工作流`);
    } catch (error) {
      message.error(`更新默认设置失败：${error instanceof Error ? error.message : "未知错误"}`);
    }
  }

  function handleImportDsl(result: WorkflowDslImportResult) {
    const snapshot = workflowGraphToCanvasSnapshotImpl(result.graph);
    resetEditorState(snapshot, result.name, result.isDefault);
    setIsDirty(true);
    setImportModalOpen(false);
    setCanvasEditorOpen(true);
    message.success(`已导入工作流「${result.name}」，请确认角色绑定后保存或发布`);
  }

  function handleExportCurrentCanvas() {
    const graph = canvasSnapshotToWorkflowGraphImpl(canvasSnapshot, fallbackEmployeeId);
    const title = workflowName.trim() || editingTemplate?.name || "未命名工作流";
    const dslText = exportWorkflowDsl({
      name: title,
      isDefault: workflowIsDefault,
      graph,
    });
    const safeFilename = `${title.replace(/[\\/:*?"<>|]/g, "_")}.workflow.json`;
    triggerJsonDownload(safeFilename, dslText);
    message.success(`已导出工作流 JSON：${safeFilename}`);
  }

  async function handleExportRowTemplate(row: WorkflowTemplateItem) {
    try {
      const graphItem = await onLoadGraphItem(row.id);
      const graph = graphItem?.graph ?? { nodes: [], edges: [] };
      const dslText = exportWorkflowDsl({
        name: row.name,
        isDefault: row.isDefault,
        graph,
      });
      const safeFilename = `${row.name.replace(/[\\/:*?"<>|]/g, "_")}.workflow.json`;
      triggerJsonDownload(safeFilename, dslText);
      message.success(`已导出「${row.name}」`);
    } catch (err) {
      message.error(`导出失败：${err instanceof Error ? err.message : "未知错误"}`);
    }
  }

  async function handleDuplicateRowTemplate(row: WorkflowTemplateItem) {
    try {
      const graphItem = await onLoadGraphItem(row.id);
      const copyName = `${row.name}（副本）`;
      const saved = await onSaveTemplate({
        name: copyName,
        isDefault: false,
        stages: row.stages.map((s) => ({
          ...s,
          id: `${s.id}-copy-${crypto.randomUUID().slice(0, 4)}`,
          assignees: s.assignees.map((a) => ({ ...a, id: "" })),
        })),
        projectIds: workflowProjectIds[row.id] ?? [],
      });
      if (graphItem?.graph) {
        await onSaveGraph({ workflowId: saved.id, graph: graphItem.graph, status: "draft" });
        setGraphStatusByWorkflowId((prev) => ({ ...prev, [saved.id]: "draft" }));
      }
      message.success(`已复制工作流「${copyName}」`);
    } catch (err) {
      message.error(`复制工作流失败：${err instanceof Error ? err.message : "未知错误"}`);
    }
  }

  async function persistWorkflow(targetStatus: "draft" | "published", opts?: { openRunAfterPublish?: boolean }) {
    try {
      const normalizedName = workflowName.trim();
      if (!normalizedName) {
        message.warning("请输入工作流名称");
        nameInputRef.current?.focus();
        return;
      }
      setServerValidationErrors([]);
      const graph = canvasSnapshotToWorkflowGraphImpl(canvasSnapshot, fallbackEmployeeId);
      const stages = canvasSnapshotToStagesImpl(canvasSnapshot, localEmployees);
      if (stages.length === 0) {
        message.error(
          targetStatus === "published"
            ? "请至少添加一个智能体阶段后再发布工作流。"
            : "请至少添加一个智能体阶段后再保存草稿。",
        );
        return;
      }
      const validation = await onValidateGraph(graph);
      if (!validation.ok) {
        setServerValidationErrors(validation.errors);
        setChecklistOpen(true);
        message.warning(`工作流画布存在 ${validation.errors.length} 项校验问题，请点击检查清单定位修复。`);
        return;
      }
      const savedTemplate = await onSaveTemplate({
        workflowId: editingTemplate?.id,
        name: normalizedName,
        isDefault: workflowIsDefault,
        stages,
        projectIds: editingProjectIds,
      });
      try {
        await onSaveGraph({ workflowId: savedTemplate.id, graph, status: targetStatus });
        setGraphStatusByWorkflowId((prev) => ({ ...prev, [savedTemplate.id]: targetStatus }));
      } catch (error) {
        const messageText = error instanceof Error ? error.message : "未知错误";
        message.error(`工作流已保存，但工作流画布保存失败：${messageText}`);
        return;
      }
      setEditingTemplateId(savedTemplate.id);
      setWorkflowName(savedTemplate.name);
      setIsDirty(false);
      message.success(targetStatus === "published" ? "工作流已发布" : "工作流草稿已保存");
      if (targetStatus === "published" && opts?.openRunAfterPublish && onRunWorkflowNow) {
        setRunNowTarget({ workflow: savedTemplate, graph });
      }
    } catch (error) {
      const messageText = error instanceof Error ? error.message : "未知错误";
      message.error(`${targetStatus === "published" ? "发布工作流" : "保存草稿"}失败：${messageText}`);
    }
  }

  // Cmd/Ctrl + S shortcut inside studio editor
  const persistWorkflowRef = useRef(persistWorkflow);
  persistWorkflowRef.current = persistWorkflow;
  useEffect(() => {
    if (!canvasEditorOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void persistWorkflowRef.current("draft");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canvasEditorOpen]);

  async function startEditingTemplate(row: WorkflowTemplateItem) {
    const currentSeq = editingLoadSeqRef.current + 1;
    editingLoadSeqRef.current = currentSeq;
    setEditingTemplateId(row.id);
    setServerValidationErrors([]);
    setDryRunOpen(false);
    setChecklistOpen(false);
    setIsDirty(false);
    dispatchHistory({ type: "reset", snapshot: createDefaultCanvasSnapshot() });
    try {
      const graphItem = await onLoadGraphItem(row.id);
      if (editingLoadSeqRef.current !== currentSeq) return;
      const loaded = workflowGraphToCanvasSnapshotImpl(graphItem?.graph);
      dispatchHistory({
        type: "reset",
        snapshot: loaded.nodes.length > 0 ? loaded : createStarterCanvasSnapshot(fallbackEmployeeId),
      });
    } catch {
      if (editingLoadSeqRef.current !== currentSeq) return;
      dispatchHistory({ type: "reset", snapshot: createStarterCanvasSnapshot(fallbackEmployeeId) });
    }
    if (editingLoadSeqRef.current !== currentSeq) return;
    setWorkflowName(row.name);
    setWorkflowIsDefault(row.isDefault);
    setEditingProjectIds(workflowProjectIds[row.id] ?? []);
    setCanvasEditorOpen(true);
  }

  async function handleDeleteTemplate(workflowId: string) {
    await onDeleteTemplate(workflowId);
    setGraphStatusByWorkflowId((prev) => {
      const next = { ...prev };
      delete next[workflowId];
      return next;
    });
    if (editingTemplateId === workflowId) {
      forceCloseCanvasEditor();
    }
  }

  async function openIntegrationForRow(row: WorkflowTemplateItem) {
    let graph: WorkflowGraph | null = null;
    try {
      const item = await onLoadGraphItem(row.id);
      graph = item?.graph ?? null;
    } catch {
      graph = null;
    }
    setIntegrationTarget({
      workflowId: row.id,
      workflowName: row.name,
      graph,
      fromCanvas: false,
    });
  }

  async function openRunNowForRow(row: WorkflowTemplateItem) {
    let graph: WorkflowGraph | null = null;
    try {
      const item = await onLoadGraphItem(row.id);
      graph = item?.graph ?? null;
    } catch {
      graph = null;
    }
    setRunNowTarget({ workflow: row, graph });
  }

  function handleQuickAddNotifyNodeToCanvas() {
    const id = `node-notify-${crypto.randomUUID().slice(0, 8)}`;
    const maxX = canvasSnapshot.nodes.reduce((acc, n) => Math.max(acc, n.x), 80);
    const avgY =
      canvasSnapshot.nodes.length > 0
        ? Math.round(canvasSnapshot.nodes.reduce((acc, n) => acc + n.y, 0) / canvasSnapshot.nodes.length)
        : 180;
    const nextNode = {
      id,
      kind: "material" as const,
      materialKey: "notify",
      theme: "orange" as const,
      title: "通道通知",
      x: maxX + 260,
      y: avgY,
      ...defaultNodeFieldsForMaterial("notify"),
    };
    commitCanvasChange({
      ...canvasSnapshot,
      nodes: [...canvasSnapshot.nodes, nextNode],
    });
    setFocusRequest({ nodeId: id, seq: Date.now() });
    message.success("已在画布中添加「通道通知」节点，请在右侧属性面板配置推送通道与消息模板");
  }

  function handleJumpToErrorNode(nodeId?: string) {
    if (!nodeId) return;
    setDryRunOpen(false);
    setFocusRequest({ nodeId, seq: Date.now() });
    setChecklistOpen(false);
  }

  const autoFixableErrors = useMemo(
    () => effectiveValidationErrors.filter((err) => canAutoFixValidationError(err, fallbackEmployeeId)),
    [effectiveValidationErrors, fallbackEmployeeId],
  );

  const handleQuickFixErrors = useCallback(
    (errorsToFix: WorkflowGraphValidationError[]) => {
      const result = applyWorkflowValidationQuickFix({
        snapshot: canvasSnapshot,
        errors: errorsToFix,
        fallbackEmployeeId,
      });
      if (result.fixedCount === 0) {
        message.info("当前问题需要手动调整连线或配置");
        return;
      }
      commitCanvasChange(result.snapshot, { forceNewStep: true });
      message.success(`已完成自动修复：${result.summary}（支持 ⌘Z 撤销）`);
    },
    [canvasSnapshot, commitCanvasChange, fallbackEmployeeId],
  );

  const checklistContent = (
    <div className="app-workflow-checklist-popover">
      {effectiveValidationErrors.length === 0 ? (
        <Space size={8}>
          <CheckCircleOutlined style={{ color: "#52c41a", fontSize: 16 }} />
          <div>
            <Typography.Text strong style={{ display: "block" }}>
              画布结构校验通过
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              所有节点、连线与入口出口配置完整，可以安全保存或发布。
            </Typography.Text>
          </div>
        </Space>
      ) : (
        <Space orientation="vertical" size={10} style={{ width: "100%" }}>
          {autoFixableErrors.length > 0 ? (
            <Button
              size="small"
              type="primary"
              ghost
              block
              icon={<ToolOutlined />}
              onClick={() => handleQuickFixErrors(autoFixableErrors)}
            >
              一键修复可自动处理项 ({autoFixableErrors.length})
            </Button>
          ) : null}
          {groupedValidationErrors.map(([groupTitle, groupItems]) => (
            <div key={groupTitle} className="app-workflow-config-error-group">
              <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                {groupTitle} ({groupItems.length})
              </Typography.Text>
              <Space orientation="vertical" size={6} style={{ width: "100%" }}>
                {groupItems.map((item) => {
                  const targetNode = item.nodeId
                    ? canvasSnapshot.nodes.find((n) => n.id === item.nodeId)
                    : null;
                  const fixable = canAutoFixValidationError(item, fallbackEmployeeId);
                  return (
                    <div
                      key={`${item.code}-${item.nodeId ?? ""}-${item.edgeId ?? ""}`}
                      className={`app-workflow-checklist-item${item.nodeId ? " app-workflow-checklist-item--clickable" : ""}`}
                      onClick={() => handleJumpToErrorNode(item.nodeId)}
                    >
                      <div className="app-workflow-checklist-item__head">
                        <Typography.Text type="danger" style={{ fontSize: 12, fontWeight: 500 }}>
                          {item.message}
                        </Typography.Text>
                        <Space size={4}>
                          {targetNode ? <Tag color="red">{targetNode.title || targetNode.id}</Tag> : null}
                          {fixable ? (
                            <Button
                              size="small"
                              type="link"
                              style={{ padding: 0, height: "auto", fontSize: 11 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleQuickFixErrors([item]);
                              }}
                            >
                              修复
                            </Button>
                          ) : null}
                        </Space>
                      </div>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        建议：{getWorkflowValidationSuggestionImpl(item.code)}
                      </Typography.Text>
                    </div>
                  );
                })}
              </Space>
            </div>
          ))}
        </Space>
      )}
    </div>
  );

  const settingsPopoverContent = (
    <div className="app-workflow-studio-settings-popover">
      <div className="app-workflow-studio-settings-row">
        <div>
          <Typography.Text strong style={{ fontSize: 12, display: "block" }}>
            设为默认工作流
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            派发任务时默认优先选用此工作流
          </Typography.Text>
        </div>
        <Switch
          size="small"
          checked={workflowIsDefault}
          checkedChildren="是"
          unCheckedChildren="否"
          onChange={(checked) => {
            setWorkflowIsDefault(checked);
            setIsDirty(true);
          }}
        />
      </div>

      {projects && projects.length > 0 ? (
        <div className="app-workflow-studio-settings-block">
          <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
            所属工作区
          </Typography.Text>
          <Select
            mode="multiple"
            allowClear
            size="small"
            style={{ width: "100%" }}
            placeholder="选择关联工作区"
            maxTagCount="responsive"
            value={editingProjectIds}
            onChange={(value: string[]) => {
              setEditingProjectIds(value);
              setIsDirty(true);
            }}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
      ) : null}

      <div className="app-workflow-studio-settings-stats">
        <Tag icon={<NodeIndexOutlined />}>{canvasNodeCount} 节点</Tag>
        <Tag icon={<TeamOutlined />}>{canvasStageCount} 阶段 / {canvasAssignedAgentRoleCount} 角色</Tag>
        <Tag icon={<BranchesOutlined />}>{canvasFlowEdgeCount} 连线</Tag>
      </div>
    </div>
  );

  const libraryToolbar =
    templates.length > 0 ? (
      <div className="app-workflow-config-library-toolbar">
        <Input.Search
          size="small"
          allowClear
          placeholder="搜索工作流"
          value={teamKeyword}
          onChange={(event) => setTeamKeyword(event.target.value)}
          className="app-workflow-config-library-search"
        />
        <Select
          size="small"
          value={statusFilter}
          options={statusFilterOptions}
          onChange={(value) => setStatusFilter(value)}
          className="app-workflow-config-library-filter"
        />
        <Space size={6} className="app-workflow-config-library-create">
          <Button
            size="small"
            icon={<AppstoreAddOutlined />}
            onClick={() => setPresetModalMode("create")}
          >
            预设模板
          </Button>
          <Button
            size="small"
            icon={<UploadOutlined />}
            onClick={() => setImportModalOpen(true)}
          >
            导入 JSON
          </Button>
          <Button
            title="新建工作流"
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            onClick={openNewProtocolEditor}
          >
            新建工作流
          </Button>
        </Space>
      </div>
    ) : null;

  const content = (
    <div className="app-workflow-config-shell app-workflow-config-shell--library">
      {templates.length === 0 ? (
        <div className="app-workflow-config-library-empty app-workflow-empty-quickstart">
          <div className="app-workflow-empty-quickstart__header">
            <div className="app-workflow-empty-quickstart__intro">
              <Typography.Text strong className="app-workflow-empty-quickstart__title">
                暂无工作流 — 从精选模板一键启用，或自由编排专属流程
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                选择模板可一键启用并立即运行，或进入画布自由定制节点流程。
              </Typography.Text>
            </div>
            <Space size={8} wrap>
              <Button
                size="small"
                icon={<UploadOutlined />}
                onClick={() => setImportModalOpen(true)}
              >
                导入 JSON
              </Button>
              <Button
                title="新建工作流"
                type="primary"
                size="small"
                icon={<PlusOutlined />}
                onClick={openNewProtocolEditor}
              >
                新建工作流
              </Button>
            </Space>
          </div>

          <div className="app-workflow-empty-quickstart__filter">
            <Segmented<"全部" | WorkflowPresetTemplate["category"]>
              size="small"
              value={emptyPresetCategory}
              onChange={setEmptyPresetCategory}
              options={["全部", "研发交付", "质量验收", "智能分析", "自动化集成"]}
            />
          </div>

          <div className="app-workflow-empty-quickstart__grid">
            {WORKFLOW_PRESET_TEMPLATES.filter(
              (p) => emptyPresetCategory === "全部" || p.category === emptyPresetCategory,
            ).map((preset) => {
              const isPublishing = publishingPresetId === preset.id;
              const isFeatured = preset.badges.includes("推荐") || preset.badges.includes("快速起步");
              return (
                <div key={preset.id} className="app-workflow-preset-card">
                  <div className="app-workflow-preset-card__head">
                    <Space size={6} wrap>
                      <Typography.Text strong className="app-workflow-preset-card__title">
                        {preset.name}
                      </Typography.Text>
                      <Tag color="blue">{preset.category}</Tag>
                    </Space>
                    {preset.badges.includes("推荐") ? (
                      <Tag color="gold" bordered={false}>
                        推荐
                      </Tag>
                    ) : null}
                  </div>
                  <Typography.Paragraph type="secondary" className="app-workflow-preset-card__desc">
                    {preset.description}
                  </Typography.Paragraph>
                  <div className="app-workflow-preset-card__flow">
                    {preset.nodePreview.map((step, idx) => (
                      <span key={`${preset.id}-${idx}`} className="app-workflow-preset-card__flow-item">
                        <span className="app-workflow-preset-card__flow-pill">{step}</span>
                        {idx < preset.nodePreview.length - 1 ? (
                          <ArrowRightOutlined className="app-workflow-preset-card__flow-arrow" />
                        ) : null}
                      </span>
                    ))}
                  </div>
                  <div className="app-workflow-preset-card__footer">
                    <Space size={6}>
                      <Button
                        size="small"
                        type="text"
                        icon={<EditOutlined />}
                        disabled={Boolean(publishingPresetId)}
                        onClick={() => handleApplyOrCreateFromPreset(preset)}
                      >
                        编排定制
                      </Button>
                      <Button
                        type={isFeatured ? "primary" : "default"}
                        size="small"
                        icon={<ThunderboltOutlined />}
                        loading={isPublishing}
                        disabled={Boolean(publishingPresetId) && !isPublishing}
                        onClick={() => void handleQuickPublishPreset(preset)}
                      >
                        {onRunWorkflowNow ? "一键启用并运行" : "一键启用"}
                      </Button>
                    </Space>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <>
          {libraryToolbar}
          <Table<WorkflowTemplateItem>
            rowKey="id"
            loading={loading}
            dataSource={filteredTemplates}
            pagination={false}
            className="app-workflow-config-library-table"
            locale={{ emptyText: "无匹配工作流" }}
            rowClassName={(row) =>
              canvasEditorOpen && editingTemplateId === row.id ? "app-workflow-config-library-row--active" : ""
            }
            onRow={(row) => ({
              onClick: () => {
                void startEditingTemplate(row);
              },
            })}
            columns={[
              {
                title: "工作流",
                key: "name",
                ellipsis: true,
                render: (_, row) => (
                  <Space size={6} wrap>
                    <Typography.Text strong ellipsis={{ tooltip: row.name }}>
                      {row.name}
                    </Typography.Text>
                    {row.isDefault ? <Tag color="gold">默认</Tag> : null}
                  </Space>
                ),
              },
              ...(projects && projects.length > 0
                ? [
                    {
                      title: "所属工作区",
                      key: "projects",
                      width: 160,
                      render: (_: unknown, row: WorkflowTemplateItem) => {
                        const pids = workflowProjectIds[row.id] ?? [];
                        if (pids.length === 0) {
                          return <Typography.Text type="secondary">全局可用</Typography.Text>;
                        }
                        return (
                          <Space size={4} wrap>
                            {pids.slice(0, 2).map((pid) => (
                              <Tag key={pid}>{projectNameById[pid] ?? pid}</Tag>
                            ))}
                            {pids.length > 2 ? <Tag>+{pids.length - 2}</Tag> : null}
                          </Space>
                        );
                      },
                    },
                  ]
                : []),
              {
                title: "阶段流程",
                key: "stages",
                width: 220,
                render: (_, row) => {
                  const sortedStages = [...row.stages].sort((a, b) => a.stageOrder - b.stageOrder);
                  if (sortedStages.length === 0) {
                    return <Typography.Text type="secondary">0 个阶段</Typography.Text>;
                  }
                  const fullChain = sortedStages.map((s) => s.name).join(" → ");
                  return (
                    <Tooltip title={fullChain}>
                      <div className="app-workflow-stage-preview">
                        {sortedStages.slice(0, 3).map((stage, idx) => (
                          <span key={stage.id} className="app-workflow-stage-preview__item">
                            <span className="app-workflow-stage-preview__pill">{stage.name}</span>
                            {idx < Math.min(sortedStages.length, 3) - 1 ? (
                              <ArrowRightOutlined className="app-workflow-stage-preview__arrow" />
                            ) : null}
                          </span>
                        ))}
                        {sortedStages.length > 3 ? (
                          <Tag bordered={false}>+{sortedStages.length - 3}</Tag>
                        ) : null}
                      </div>
                    </Tooltip>
                  );
                },
              },
              {
                title: "画布状态",
                key: "graphStatus",
                width: 90,
                render: (_, row) =>
                  renderWorkflowGraphStatusTag((graphStatusByWorkflowId[row.id] ?? "none") as GraphStatus),
              },
              {
                title: "触发与运行",
                key: "integrations",
                width: 155,
                render: (_, row) => {
                  const link = workflowLinkSummaries[row.id];
                  const scheduleCount = link?.scheduledTasks.length ?? 0;
                  const runCount = link?.recentTasks.length ?? 0;
                  const runningCount = link?.runningTaskCount ?? 0;
                  const notifyCount = link?.notifyChannels.length ?? 0;
                  if (scheduleCount === 0 && runCount === 0 && notifyCount === 0) {
                    return <Typography.Text type="secondary" style={{ fontSize: 12 }}>未绑定触发</Typography.Text>;
                  }
                  return (
                    <Space size={4} wrap>
                      {scheduleCount > 0 ? <Tag color="blue" style={{ margin: 0 }}>定时 {scheduleCount}</Tag> : null}
                      {notifyCount > 0 ? <Tag color="orange" style={{ margin: 0 }}>推送</Tag> : null}
                      {runningCount > 0 ? (
                        <Tag color="processing" style={{ margin: 0 }}>执行中 {runningCount}</Tag>
                      ) : runCount > 0 ? (
                        <Tag style={{ margin: 0 }}>运行 {runCount}</Tag>
                      ) : null}
                    </Space>
                  );
                },
              },
              {
                title: "操作",
                key: "actions",
                width: 176,
                render: (_, row) => {
                  const isPublished = (graphStatusByWorkflowId[row.id] ?? "").toLowerCase() === "published";
                  const isPublishingRow = publishingRowId === row.id;
                  return (
                    <Space size={4} onClick={(event) => event.stopPropagation()}>
                      {isPublished && onRunWorkflowNow ? (
                        <Tooltip title="立即在仓库中启动该工作流">
                          <Button
                            type="link"
                            size="small"
                            icon={<PlayCircleOutlined />}
                            className="app-workflow-config-library-action"
                            onClick={() => {
                              void openRunNowForRow(row);
                            }}
                          >
                            运行
                          </Button>
                        </Tooltip>
                      ) : (
                        <Tooltip title="校验并一键发布，发布后即可立即运行">
                          <Button
                            type="link"
                            size="small"
                            loading={isPublishingRow}
                            icon={<SendOutlined />}
                            className="app-workflow-config-library-action"
                            onClick={() => {
                              void handleQuickPublishRow(row);
                            }}
                          >
                            发布
                          </Button>
                        </Tooltip>
                      )}
                      <Button
                        type="link"
                        size="small"
                        className="app-workflow-config-library-action"
                        onClick={() => {
                          void startEditingTemplate(row);
                        }}
                      >
                        编辑
                      </Button>
                      <Dropdown
                        trigger={["click"]}
                        placement="bottomRight"
                        menu={{
                          items: [
                            {
                              key: "integration",
                              icon: <ThunderboltOutlined />,
                              label: "触发与集成",
                              onClick: () => {
                                void openIntegrationForRow(row);
                              },
                            },
                            {
                              key: "default",
                              icon: <StarOutlined />,
                              label: row.isDefault ? "取消默认工作流" : "设为默认工作流",
                              onClick: () => {
                                void handleToggleDefaultRow(row);
                              },
                            },
                            {
                              key: "duplicate",
                              icon: <CopyOutlined />,
                              label: "复制工作流",
                              onClick: () => {
                                void handleDuplicateRowTemplate(row);
                              },
                            },
                            {
                              key: "export",
                              icon: <DownloadOutlined />,
                              label: "导出 JSON",
                              onClick: () => {
                                void handleExportRowTemplate(row);
                              },
                            },
                            { type: "divider" },
                            {
                              key: "delete",
                              icon: <DeleteOutlined />,
                              danger: true,
                              label: "删除",
                              onClick: () => {
                                Modal.confirm({
                                  title: "确认删除该工作流？",
                                  content: `删除「${row.name}」后无法恢复。`,
                                  okText: "删除",
                                  cancelText: "取消",
                                  okButtonProps: { danger: true },
                                  onOk: () => handleDeleteTemplate(row.id),
                                });
                              },
                            },
                          ],
                        }}
                      >
                        <Button
                          type="text"
                          size="small"
                          icon={<EllipsisOutlined />}
                          aria-label="更多操作"
                          className="app-workflow-config-library-action"
                        />
                      </Dropdown>
                    </Space>
                  );
                },
              },
            ]}
          />
        </>
      )}

      {/* 主流全屏工作流 Studio 编排器（单层紧凑顶部栏，消除双层标题与背景透出） */}
      <Modal
        title={null}
        closable={false}
        open={canvasEditorOpen}
        onCancel={requestCloseCanvasEditor}
        footer={null}
        width="100vw"
        rootClassName="app-workflow-config-canvas-modal-root"
        destroyOnHidden
        centered={false}
        zIndex={1100}
        getContainer={() => document.body}
        styles={{
          wrapper: {
            width: "100vw",
            maxWidth: "100vw",
            margin: 0,
            top: 0,
            paddingBottom: 0,
          },
          body: {
            flex: 1,
            minHeight: 0,
            padding: 0,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          },
          mask: { width: "100vw", height: "100vh", background: "var(--ant-color-bg-container)" },
        }}
      >
        <main className="app-workflow-config-workspace app-workflow-config-workspace--fullscreen">
          <header className="app-workflow-studio-topbar">
            <div className="app-workflow-studio-topbar__left">
              <Button
                size="small"
                icon={<ArrowLeftOutlined />}
                onClick={requestCloseCanvasEditor}
              >
                返回
              </Button>
              <Input
                ref={(el) => {
                  nameInputRef.current = el;
                }}
                size="small"
                value={workflowName}
                onChange={(e) => {
                  setWorkflowName(e.target.value);
                  setIsDirty(true);
                }}
                placeholder="输入工作流名称…"
                className="app-workflow-studio-topbar__name-input"
              />
              {renderWorkflowGraphStatusTag(currentGraphStatus)}
              {isDirty ? <Tag color="orange">未保存</Tag> : null}
              <Popover
                trigger="click"
                placement="bottomLeft"
                title="工作流设置"
                content={settingsPopoverContent}
              >
                <Button size="small" type="text" icon={<SettingOutlined />}>
                  设置
                </Button>
              </Popover>
            </div>

            <div className="app-workflow-studio-topbar__center">
              <Tooltip title="撤销 (⌘Z)">
                <Button
                  size="small"
                  type="text"
                  icon={<UndoOutlined />}
                  disabled={undoStack.length === 0}
                  onClick={handleUndo}
                  aria-label="撤销"
                />
              </Tooltip>
              <Tooltip title="重做 (⌘⇧Z)">
                <Button
                  size="small"
                  type="text"
                  icon={<RedoOutlined />}
                  disabled={redoStack.length === 0}
                  onClick={handleRedo}
                  aria-label="重做"
                />
              </Tooltip>

              <span className="app-workflow-studio-topbar__divider" />

              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    { key: "LR", label: "水平自动整理（左 → 右）", onClick: () => handleAutoLayout("LR") },
                    { key: "TB", label: "垂直自动整理（上 → 下）", onClick: () => handleAutoLayout("TB") },
                  ],
                }}
              >
                <Button size="small" type="text" icon={<ApartmentOutlined />}>
                  自动整理
                </Button>
              </Dropdown>

              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    {
                      key: "integration",
                      icon: <ThunderboltOutlined />,
                      label: "触发与集成",
                      onClick: () =>
                        setIntegrationTarget({
                          workflowId: editingTemplateId,
                          workflowName: workflowName.trim() || editingTemplate?.name || "未命名工作流",
                          graph: canvasSnapshotToWorkflowGraphImpl(canvasSnapshot, fallbackEmployeeId),
                          fromCanvas: true,
                        }),
                    },
                    {
                      key: "apply-template",
                      icon: <AppstoreAddOutlined />,
                      label: "套用预设模板",
                      onClick: () => setPresetModalMode("apply"),
                    },
                    {
                      key: "export-dsl",
                      icon: <DownloadOutlined />,
                      label: "导出 JSON (DSL)",
                      onClick: handleExportCurrentCanvas,
                    },
                    { type: "divider" },
                    {
                      key: "roles",
                      icon: <TeamOutlined />,
                      label: "角色与执行体",
                      children: [
                        {
                          key: "manage-assistants",
                          icon: <UserOutlined />,
                          label: `助手管理（${assistants.length}）`,
                          onClick: () => handleTriggerExecutorAction("manage-assistants"),
                        },
                        {
                          key: "manage-terminals",
                          icon: <CodeOutlined />,
                          label: `终端管理（${localEmployees.length}）`,
                          onClick: () => handleTriggerExecutorAction("manage-terminals"),
                        },
                        { type: "divider" },
                        {
                          key: "create-agent",
                          icon: <CompassOutlined />,
                          label: "新增智能体",
                          onClick: () => handleTriggerExecutorAction("create-agent"),
                        },
                        {
                          key: "create-assistant",
                          icon: <PlusOutlined />,
                          label: "新增助手",
                          onClick: () => handleTriggerExecutorAction("create-assistant"),
                        },
                        {
                          key: "create-terminal",
                          icon: <PlusOutlined />,
                          label: "新增终端",
                          onClick: () => handleTriggerExecutorAction("create-terminal"),
                        },
                      ],
                    },
                  ],
                }}
              >
                <Button size="small" type="text" icon={<EllipsisOutlined />}>
                  更多
                </Button>
              </Dropdown>
            </div>

            <div className="app-workflow-studio-topbar__right">
              <Popover
                trigger="click"
                placement="bottomRight"
                open={checklistOpen}
                onOpenChange={setChecklistOpen}
                title={
                  <Space size={6}>
                    <span>检查清单</span>
                    {effectiveValidationErrors.length === 0 ? (
                      <Tag color="success">全部通过</Tag>
                    ) : (
                      <Tag color="error">{effectiveValidationErrors.length} 项待修复</Tag>
                    )}
                  </Space>
                }
                content={checklistContent}
              >
                {effectiveValidationErrors.length > 0 ? (
                  <Badge count={effectiveValidationErrors.length} size="small" offset={[-2, 2]}>
                    <Button
                      size="small"
                      danger
                      icon={<ExclamationCircleOutlined />}
                    >
                      待修复
                    </Button>
                  </Badge>
                ) : (
                  <Tooltip title="检查清单：画布结构校验通过">
                    <Button
                      size="small"
                      type="text"
                      icon={<CheckCircleOutlined style={{ color: "#52c41a" }} />}
                      aria-label="检查清单"
                    />
                  </Tooltip>
                )}
              </Popover>

              <Button
                size="small"
                type={dryRunOpen ? "primary" : "default"}
                ghost={dryRunOpen}
                icon={<PlayCircleOutlined />}
                onClick={() => setDryRunOpen((prev) => !prev)}
              >
                {dryRunOpen ? "关闭试运行" : "试运行"}
              </Button>

              {(() => {
                const canDirectRun =
                  Boolean(onRunWorkflowNow) && Boolean(editingTemplate) && currentGraphStatus === "published" && !isDirty;
                return (
                  <Space.Compact size="small">
                    {canDirectRun && editingTemplate ? (
                      <Button
                        size="small"
                        type="primary"
                        icon={<PlayCircleOutlined />}
                        onClick={() =>
                          setRunNowTarget({
                            workflow: editingTemplate,
                            graph: canvasSnapshotToWorkflowGraphImpl(canvasSnapshot, fallbackEmployeeId),
                          })
                        }
                      >
                        立即运行
                      </Button>
                    ) : onRunWorkflowNow ? (
                      <Button
                        size="small"
                        type="primary"
                        icon={<RocketOutlined />}
                        loading={loading}
                        onClick={() => void persistWorkflow("published", { openRunAfterPublish: true })}
                      >
                        发布并运行
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        type="primary"
                        icon={<SendOutlined />}
                        loading={loading}
                        onClick={() => void persistWorkflow("published")}
                      >
                        发布工作流
                      </Button>
                    )}
                    <Dropdown
                      trigger={["click"]}
                      placement="bottomRight"
                      menu={{
                        items: [
                          ...(canDirectRun
                            ? [
                                {
                                  key: "republish",
                                  icon: <SendOutlined />,
                                  label: "重新发布",
                                  onClick: () => void persistWorkflow("published"),
                                },
                              ]
                            : onRunWorkflowNow
                              ? [
                                  {
                                    key: "publish-only",
                                    icon: <SendOutlined />,
                                    label: "仅发布工作流",
                                    onClick: () => void persistWorkflow("published"),
                                  },
                                ]
                              : []),
                          {
                            key: "save-draft",
                            icon: <SaveOutlined />,
                            label: editingTemplate ? "保存草稿 (⌘S)" : "创建草稿 (⌘S)",
                            onClick: () => void persistWorkflow("draft"),
                          },
                        ],
                      }}
                    >
                      <Button
                        size="small"
                        type="primary"
                        icon={<DownOutlined />}
                        loading={loading}
                        aria-label="更多保存与发布选项"
                      />
                    </Dropdown>
                  </Space.Compact>
                );
              })()}
            </div>
          </header>

          <div className="app-workflow-config-canvas-shell app-workflow-config-canvas-shell--studio">
            <WorkflowCanvasEditorImpl
              key={editingTemplateId ?? "new-delegation-workflow"}
              value={canvasSnapshot}
              onChange={commitCanvasChange}
              employees={localEmployees}
              selectableEmployeeIds={selectableEmployeeIds}
              collabAgents={collabAgents}
              assistants={assistants}
              availableSkills={wiseCapabilities.skills}
              availableMcpServers={wiseCapabilities.mcpServers}
              channelStatus={wiseCapabilities.channels}
              repositoryPath={repositoryPath}
              validationErrors={effectiveValidationErrors}
              focusRequest={focusRequest}
              dryRunOpen={dryRunOpen}
              onCloseDryRun={() => setDryRunOpen(false)}
              onOpenTemplateGallery={() => setPresetModalMode("apply")}
              onRequestUndo={handleUndo}
              onRequestRedo={handleRedo}
              onAutoLayout={handleAutoLayout}
              onExecutorQuickAction={handleTriggerExecutorAction}
            />
          </div>
        </main>
      </Modal>

      <WorkflowExecutorQuickModals
        activeAction={executorModalAction}
        employees={localEmployees}
        repositoryPath={repositoryPath}
        onClose={() => {
          setExecutorModalAction(null);
          onExecutorCreatedRef.current = undefined;
        }}
        onEmployeesUpdated={setLocalEmployees}
        onCollabAgentsRefresh={reloadCollabAgents}
        onExecutorCreated={(executorId) => {
          onExecutorCreatedRef.current?.(executorId);
        }}
      />

      <WorkflowTemplateGalleryModal
        open={presetModalMode !== null}
        mode={presetModalMode ?? "create"}
        publishingPresetId={publishingPresetId}
        onCancel={() => setPresetModalMode(null)}
        onSelectPreset={handleApplyOrCreateFromPreset}
        onQuickPublishPreset={handleQuickPublishPreset}
      />

      <WorkflowDslImportModal
        open={importModalOpen}
        onCancel={() => setImportModalOpen(false)}
        onImport={handleImportDsl}
      />

      <WorkflowIntegrationModal
        open={integrationTarget !== null}
        workflowId={integrationTarget?.workflowId ?? null}
        workflowName={integrationTarget?.workflowName ?? ""}
        graph={integrationTarget?.graph ?? null}
        boundScheduledTasks={
          integrationTarget?.workflowId
            ? workflowLinkSummaries[integrationTarget.workflowId]?.scheduledTasks ?? []
            : []
        }
        channelStatus={wiseCapabilities.channels}
        onClose={() => setIntegrationTarget(null)}
        onQuickAddNotifyNode={integrationTarget?.fromCanvas ? handleQuickAddNotifyNodeToCanvas : undefined}
      />

      {onRunWorkflowNow ? (
        <WorkflowRunNowModal
          open={runNowTarget !== null}
          workflow={runNowTarget?.workflow ?? null}
          graph={runNowTarget?.graph ?? null}
          repositories={repositories}
          activeRepositoryId={activeRepositoryId}
          onRun={onRunWorkflowNow}
          onOpenSessionInChat={onOpenSessionInChat}
          onOpenRunsTab={onOpenRunsTab}
          onClose={() => setRunNowTarget(null)}
        />
      ) : null}
    </div>
  );

  if (inline) {
    if (!open) return null;
    return <div className="app-workflow-config-inline-root">{content}</div>;
  }

  return (
    <Modal
      title="工作流"
      open={open}
      onCancel={onClose}
      footer={null}
      width={1080}
      className="app-workflow-config-modal"
      destroyOnHidden
    >
      {content}
    </Modal>
  );
}
