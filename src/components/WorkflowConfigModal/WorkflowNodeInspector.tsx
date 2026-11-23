import {
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  ExpandOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { Alert, Button, Divider, Input, InputNumber, Select, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { useMemo } from "react";
import type { EmployeeItem, WorkflowVariableDefinition } from "../../types";
import type { AssistantEntry } from "../../types/assistant";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { McpServer } from "../../services/mcp";
import type { WiseChannelStatusSnapshot, WiseSkillOption } from "../../services/wiseCapabilityGraph";
import { navigateWiseAuthor, navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import type {
  WorkflowHttpHeader,
  WorkflowHttpMethod,
  WorkflowHumanApprovalMode,
  WorkflowNoteColor,
  WorkflowNotifyChannel,
  WorkflowVariableAssignOperation,
  WorkflowVariableAssignment,
} from "../../types/workflowNodes";
import type { WorkflowGraphValidationError } from "../../services/workflowGraphs";
import {
  httpConfigFromNodeData,
  renderHttpExecutionBlock,
  serializeHttpConfigToNodeData,
} from "../../services/workflowHttpRequest";
import { humanConfigFromNodeData } from "../../services/workflowHumanApproval";
import {
  WORKFLOW_NOTIFY_CHANNEL_LABELS,
  notifyConfigFromNodeData,
  renderNotifyPayload,
} from "../../services/workflowChannelNotify";
import {
  normalizeVariableAssignments,
  summarizeVariableAssignments,
} from "../../services/workflowVariableAssign";
import { normalizeEndOutputVariables } from "../../services/workflowEndOutput";
import { normalizeBranchConditions, summarizeBranchCondition } from "../../services/workflowBranchEvaluation";
import {
  normalizeLoopMaxIterations,
  summarizeLoopConfig,
} from "../../services/workflowLoop";
import { promptConfigFromNodeData, serializePromptConfigToNodeData } from "../../services/workflowPromptTemplate";
import { knowledgeConfigFromNodeData, serializeKnowledgeConfigToNodeData } from "../../services/workflowKnowledgeRetrieval";
import { codeConfigFromNodeData, serializeCodeConfigToNodeData, WORKFLOW_CODE_LANGUAGE_OPTIONS } from "../../services/workflowCodeExecution";
import {
  MATERIALS,
  isAgentMaterialKey,
  type CanvasEdgeItem,
  type CanvasNodeItem,
} from "../workflowGraph/workflowX6CanvasShared";
import { getWorkflowValidationSuggestion } from "./workflowValidationCopy";
import {
  WorkflowExecutorSelector,
  type WorkflowExecutorQuickAction,
} from "./WorkflowExecutorSelector";

interface WorkflowNodeInspectorProps {
  selectedNode: CanvasNodeItem | null;
  selectedEdge: CanvasEdgeItem | null;
  allNodes: CanvasNodeItem[];
  allEdges?: CanvasEdgeItem[];
  onSelectNode?: (nodeId: string) => void;
  employees: EmployeeItem[];
  selectableEmployeeIds?: string[];
  collabAgents?: CollabAgentSummary[];
  assistants?: AssistantEntry[];
  availableSkills?: WiseSkillOption[];
  availableMcpServers?: McpServer[];
  channelStatus?: WiseChannelStatusSnapshot | null;
  onExecutorQuickAction?: (action: WorkflowExecutorQuickAction, targetNodeId: string) => void;
  stageTaskBasisSelectOptions: { value: string; label: string }[];
  variableOptions: { value: string; label: string }[];
  nodeErrors: WorkflowGraphValidationError[];
  onPatchNode: (nodeId: string, patch: Partial<CanvasNodeItem>, opts?: { refreshPorts?: boolean }) => void;
  onPatchEdge: (edgeId: string, patch: { label?: string }) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteEdge: (edgeId: string) => void;
  onDuplicateNode: (nodeId: string) => void;
  onAddDownstream: (nodeId: string) => void;
  onOpenAdvancedModal?: (nodeId: string) => void;
  onAiOptimizeStageTask?: (nodeId: string, currentText: string, title: string) => Promise<void>;
  optimizingNodeId?: string | null;
  canOptimize?: boolean;
  onClose: () => void;
}

const HTTP_METHODS: WorkflowHttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const NOTE_COLORS: { value: WorkflowNoteColor; label: string; swatch: string }[] = [
  { value: "yellow", label: "暖黄", swatch: "#FAAD14" },
  { value: "blue", label: "淡蓝", swatch: "#1677FF" },
  { value: "green", label: "草绿", swatch: "#52C41A" },
  { value: "pink", label: "淡粉", swatch: "#EB2F96" },
];
const VAR_TYPE_OPTIONS = [
  { value: "string", label: "文本" },
  { value: "number", label: "数字" },
  { value: "boolean", label: "布尔" },
  { value: "select", label: "下拉选项" },
];
const ASSIGN_OP_OPTIONS: { value: WorkflowVariableAssignOperation; label: string }[] = [
  { value: "set", label: "设为 (=)" },
  { value: "append", label: "追加 (+=)" },
  { value: "clear", label: "清空" },
];

function VariableChipBar({
  variableOptions,
  onInsert,
}: {
  variableOptions: { value: string; label: string }[];
  onInsert: (token: string) => void;
}) {
  const tokens = useMemo(
    () => [
      ...variableOptions.map((item) => ({ token: `{{${item.value}}}`, label: item.label })),
      { token: "{{last_output}}", label: "上阶段输出" },
      { token: "{{task_content}}", label: "任务输入" },
      { token: "{{loop_iteration}}", label: "循环轮次" },
    ],
    [variableOptions],
  );
  return (
    <div className="app-workflow-inspector__var-chips">
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        点击插入变量：
      </Typography.Text>
      <Space size={[4, 4]} wrap>
        {tokens.map((t) => (
          <Button key={t.token} size="small" type="dashed" onClick={() => onInsert(t.token)}>
            {t.label}
          </Button>
        ))}
      </Space>
    </div>
  );
}

export function WorkflowNodeInspector({
  selectedNode,
  selectedEdge,
  allNodes,
  allEdges = [],
  onSelectNode,
  employees,
  selectableEmployeeIds,
  collabAgents,
  assistants,
  availableSkills,
  availableMcpServers,
  channelStatus,
  onExecutorQuickAction,
  stageTaskBasisSelectOptions,
  variableOptions,
  nodeErrors,
  onPatchNode,
  onPatchEdge,
  onDeleteNode,
  onDeleteEdge,
  onDuplicateNode,
  onAddDownstream,
  onOpenAdvancedModal,
  onAiOptimizeStageTask,
  optimizingNodeId,
  canOptimize = false,
  onClose,
}: WorkflowNodeInspectorProps) {
  if (!selectedNode && !selectedEdge) return null;

  if (selectedEdge && !selectedNode) {
    const sourceNode = allNodes.find((n) => n.id === selectedEdge.source);
    const targetNode = allNodes.find((n) => n.id === selectedEdge.target);
    return (
      <aside className="app-workflow-right-panel" aria-label="连线属性面板">
        <div className="app-workflow-right-panel__header">
          <Space size={6}>
            <Tag color="blue">连线</Tag>
            <Typography.Text strong>连线属性</Typography.Text>
          </Space>
          <Space size={2}>
            <Tooltip title="删除连线">
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() => onDeleteEdge(selectedEdge.id)}
              />
            </Tooltip>
            <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} />
          </Space>
        </div>
        <div className="app-workflow-right-panel__body">
          <div className="app-workflow-inspector__field">
            <label className="app-workflow-inspector__label">连接路径</label>
            <div className="app-workflow-inspector__edge-route">
              <Tag>{sourceNode?.title || selectedEdge.source}</Tag>
              <span>→</span>
              <Tag>{targetNode?.title || selectedEdge.target}</Tag>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              端口：{selectedEdge.sourcePort || "默认"} → {selectedEdge.targetPort || "默认"}
            </Typography.Text>
          </div>

          <div className="app-workflow-inspector__field">
            <label className="app-workflow-inspector__label">连线标签</label>
            <Input
              size="small"
              value={selectedEdge.label ?? ""}
              placeholder="例如：通过 / 驳回 / 条件满足"
              onChange={(e) => onPatchEdge(selectedEdge.id, { label: e.target.value })}
            />
          </div>
        </div>
      </aside>
    );
  }

  const node = selectedNode!;
  const materialKey = node.kind === "material" ? node.materialKey || "employee" : node.kind;
  const materialMeta = MATERIALS[materialKey];
  const hasAdvancedModal =
    node.kind === "start" ||
    node.kind === "loop" ||
    (node.kind === "material" &&
      (isAgentMaterialKey(node.materialKey) ||
        node.materialKey === "prompt" ||
        node.materialKey === "knowledge" ||
        node.materialKey === "code" ||
        node.materialKey === "branch"));
  const canDuplicate = node.kind !== "start" && node.kind !== "end";
  const canAddNext = node.kind !== "end" && materialKey !== "note";

  return (
    <aside className="app-workflow-right-panel" aria-label="节点属性配置面板">
      <div className="app-workflow-right-panel__header">
        <Space size={6} style={{ minWidth: 0 }}>
          {materialMeta ? (
            <span className={`app-workflow-x6__material-icon app-workflow-x6__material-icon--${materialMeta.theme}`}>
              {materialMeta.iconText}
            </span>
          ) : null}
          <Typography.Text strong ellipsis style={{ maxWidth: 165 }}>
            {materialMeta?.title ?? "节点属性"}
          </Typography.Text>
        </Space>
        <Space size={2}>
          {canAddNext ? (
            <Tooltip title="添加并连接下游节点">
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={() => onAddDownstream(node.id)}
              />
            </Tooltip>
          ) : null}
          {hasAdvancedModal && onOpenAdvancedModal ? (
            <Tooltip title="打开宽屏高级编辑弹窗（富文本 / Monaco）">
              <Button
                type="text"
                size="small"
                icon={<ExpandOutlined />}
                onClick={() => onOpenAdvancedModal(node.id)}
              />
            </Tooltip>
          ) : null}
          {canDuplicate ? (
            <Tooltip title="复制节点 (⌘D)">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                onClick={() => onDuplicateNode(node.id)}
              />
            </Tooltip>
          ) : null}
          <Tooltip title="删除节点 (Delete)">
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              onClick={() => onDeleteNode(node.id)}
            />
          </Tooltip>
          <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} aria-label="关闭属性面板" />
        </Space>
      </div>

      <div className="app-workflow-right-panel__body">
        {nodeErrors.length > 0 ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            message={`当前节点存在 ${nodeErrors.length} 项校验问题`}
            description={
              <Space orientation="vertical" size={4} style={{ width: "100%" }}>
                {nodeErrors.map((err) => (
                  <div key={`${err.code}-${err.edgeId ?? ""}`} style={{ fontSize: 12 }}>
                    <div>{err.message}</div>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      建议：{getWorkflowValidationSuggestion(err.code)}
                    </Typography.Text>
                  </div>
                ))}
              </Space>
            }
          />
        ) : null}

        {onSelectNode && allEdges.length > 0 ? (() => {
          const upstreamNodes = allEdges
            .filter((e) => e.target === node.id)
            .map((e) => allNodes.find((n) => n.id === e.source))
            .filter((n): n is CanvasNodeItem => Boolean(n));
          const downstreamNodes = allEdges
            .filter((e) => e.source === node.id)
            .map((e) => allNodes.find((n) => n.id === e.target))
            .filter((n): n is CanvasNodeItem => Boolean(n));
          if (upstreamNodes.length === 0 && downstreamNodes.length === 0) return null;
          return (
            <div className="app-workflow-inspector__nav-strip">
              {upstreamNodes.length > 0 ? (
                <div className="app-workflow-inspector__nav-row">
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>上游：</Typography.Text>
                  <Space size={[4, 4]} wrap>
                    {upstreamNodes.map((u) => (
                      <Button key={u.id} size="small" type="dashed" onClick={() => onSelectNode(u.id)}>
                        ← {u.title || u.id}
                      </Button>
                    ))}
                  </Space>
                </div>
              ) : null}
              {downstreamNodes.length > 0 ? (
                <div className="app-workflow-inspector__nav-row">
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>下游：</Typography.Text>
                  <Space size={[4, 4]} wrap>
                    {downstreamNodes.map((d) => (
                      <Button key={d.id} size="small" type="dashed" onClick={() => onSelectNode(d.id)}>
                        {d.title || d.id} →
                      </Button>
                    ))}
                  </Space>
                </div>
              ) : null}
            </div>
          );
        })() : null}

        <div className="app-workflow-inspector__field">
          <label className="app-workflow-inspector__label">节点名称</label>
          <Input
            size="small"
            value={node.title}
            placeholder="输入节点名称"
            onChange={(e) => onPatchNode(node.id, { title: e.target.value })}
          />
        </div>

        {/* START NODE */}
        {node.kind === "start" ? (
          <StartNodeInspectorBody node={node} onPatchNode={onPatchNode} />
        ) : null}

        {/* END NODE */}
        {node.kind === "end" ? (
          <EndNodeInspectorBody node={node} variableOptions={variableOptions} onPatchNode={onPatchNode} />
        ) : null}

        {/* AGENT / GATEWAY NODE */}
        {node.kind === "material" && isAgentMaterialKey(node.materialKey) ? (
          <AgentNodeInspectorBody
            node={node}
            employees={employees}
            selectableEmployeeIds={selectableEmployeeIds}
            collabAgents={collabAgents}
            assistants={assistants}
            availableSkills={availableSkills}
            availableMcpServers={availableMcpServers}
            onExecutorQuickAction={onExecutorQuickAction}
            stageTaskBasisSelectOptions={stageTaskBasisSelectOptions}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
            onAiOptimizeStageTask={onAiOptimizeStageTask}
            optimizing={optimizingNodeId === node.id}
            canOptimize={canOptimize}
          />
        ) : null}

        {/* HUMAN APPROVAL NODE */}
        {node.kind === "material" && node.materialKey === "human" ? (
          <HumanNodeInspectorBody node={node} variableOptions={variableOptions} onPatchNode={onPatchNode} />
        ) : null}

        {/* BRANCH NODE */}
        {node.kind === "material" && node.materialKey === "branch" ? (
          <BranchNodeInspectorBody
            node={node}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
          />
        ) : null}

        {/* LOOP NODE */}
        {node.kind === "loop" ? (
          <LoopNodeInspectorBody
            node={node}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
          />
        ) : null}

        {/* PROMPT NODE */}
        {node.kind === "material" && node.materialKey === "prompt" ? (
          <PromptNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
          />
        ) : null}

        {/* KNOWLEDGE NODE */}
        {node.kind === "material" && node.materialKey === "knowledge" ? (
          <KnowledgeNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
          />
        ) : null}

        {/* CODE NODE */}
        {node.kind === "material" && node.materialKey === "code" ? (
          <CodeNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
            onOpenAdvancedModal={onOpenAdvancedModal}
          />
        ) : null}

        {/* VARIABLE ASSIGN NODE */}
        {node.kind === "material" && node.materialKey === "variable" ? (
          <VariableNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
          />
        ) : null}

        {/* HTTP REQUEST NODE */}
        {node.kind === "material" && node.materialKey === "http" ? (
          <HttpNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            onPatchNode={onPatchNode}
          />
        ) : null}

        {/* CHANNEL NOTIFY NODE */}
        {node.kind === "material" && node.materialKey === "notify" ? (
          <NotifyNodeInspectorBody
            node={node}
            variableOptions={variableOptions}
            channelStatus={channelStatus}
            onPatchNode={onPatchNode}
          />
        ) : null}

        {/* STICKY NOTE NODE */}
        {node.kind === "material" && node.materialKey === "note" ? (
          <NoteNodeInspectorBody node={node} onPatchNode={onPatchNode} />
        ) : null}
      </div>
    </aside>
  );
}

function StartNodeInspectorBody({
  node,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const vars = node.workflowVariables ?? [];
  function updateVars(next: WorkflowVariableDefinition[]) {
    onPatchNode(node.id, { workflowVariables: next });
  }
  return (
    <div className="app-workflow-inspector__section">
      <div className="app-workflow-inspector__section-head">
        <Typography.Text strong>输入变量 ({vars.length})</Typography.Text>
        <Button
          size="small"
          type="dashed"
          icon={<PlusOutlined />}
          onClick={() =>
            updateVars([
              ...vars,
              { name: `var_${vars.length + 1}`, label: `变量 ${vars.length + 1}`, type: "string", defaultValue: "" },
            ])
          }
        >
          新增变量
        </Button>
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 8 }}>
        在下游节点通过 <code>{"{{变量名}}"}</code> 引用，并在试运行时自动生成表单。
      </Typography.Text>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        {vars.map((v, idx) => (
          <div key={`${v.name}-${idx}`} className="app-workflow-inspector__card">
            <div className="app-workflow-inspector__card-head">
              <Input
                size="small"
                value={v.name}
                placeholder="英文变量名"
                style={{ width: 120 }}
                onChange={(e) => {
                  const next = [...vars];
                  next[idx] = { ...v, name: e.target.value };
                  updateVars(next);
                }}
              />
              <Select
                size="small"
                value={v.type ?? "string"}
                options={VAR_TYPE_OPTIONS}
                style={{ width: 92 }}
                onChange={(val) => {
                  const next = [...vars];
                  next[idx] = { ...v, type: val };
                  updateVars(next);
                }}
              />
              <Switch
                size="small"
                checked={Boolean(v.required)}
                checkedChildren="必填"
                unCheckedChildren="选填"
                onChange={(checked) => {
                  const next = [...vars];
                  next[idx] = { ...v, required: checked };
                  updateVars(next);
                }}
              />
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() => updateVars(vars.filter((_, i) => i !== idx))}
              />
            </div>
            <Space size={6} style={{ width: "100%", marginTop: 6 }}>
              <Input
                size="small"
                value={v.label}
                placeholder="显示名"
                onChange={(e) => {
                  const next = [...vars];
                  next[idx] = { ...v, label: e.target.value };
                  updateVars(next);
                }}
              />
              <Input
                size="small"
                value={v.defaultValue ?? ""}
                placeholder="默认值"
                onChange={(e) => {
                  const next = [...vars];
                  next[idx] = { ...v, defaultValue: e.target.value };
                  updateVars(next);
                }}
              />
            </Space>
            {v.type === "select" ? (
              <Input
                size="small"
                style={{ marginTop: 6 }}
                value={(v.options ?? []).join(",")}
                placeholder="下拉选项，逗号分隔，如 P0,P1,P2"
                onChange={(e) => {
                  const next = [...vars];
                  next[idx] = {
                    ...v,
                    options: e.target.value
                      .split(/[,，]/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  };
                  updateVars(next);
                }}
              />
            ) : null}
          </div>
        ))}
      </Space>
    </div>
  );
}

function EndNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const outputVars = normalizeEndOutputVariables(node.endOutputVariables);
  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">最终输出模板（支持 Markdown 与变量）</label>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) =>
            onPatchNode(node.id, { endOutputTemplate: `${node.endOutputTemplate ?? ""}${token}` })
          }
        />
        <Input.TextArea
          rows={5}
          size="small"
          value={node.endOutputTemplate ?? ""}
          placeholder="例如：交付完成：\n\n{{last_output}}"
          onChange={(e) => onPatchNode(node.id, { endOutputTemplate: e.target.value })}
        />
      </div>

      <Divider style={{ margin: "10px 0" }} />

      <div className="app-workflow-inspector__section">
        <div className="app-workflow-inspector__section-head">
          <Typography.Text strong>结构化输出字段 ({outputVars.length})</Typography.Text>
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() =>
              onPatchNode(node.id, {
                endOutputVariables: [
                  ...outputVars,
                  { id: `eov-${Date.now()}`, name: `result_${outputVars.length + 1}`, value: "{{last_output}}" },
                ],
              })
            }
          >
            添加字段
          </Button>
        </div>
        <Space orientation="vertical" size={6} style={{ width: "100%" }}>
          {outputVars.map((item, idx) => (
            <Space key={item.id} style={{ width: "100%" }} size={6}>
              <Input
                size="small"
                value={item.name}
                placeholder="输出键名"
                style={{ width: 110 }}
                onChange={(e) => {
                  const next = [...outputVars];
                  next[idx] = { ...item, name: e.target.value };
                  onPatchNode(node.id, { endOutputVariables: next });
                }}
              />
              <Input
                size="small"
                value={item.value}
                placeholder="如 {{last_output}}"
                style={{ flex: 1 }}
                onChange={(e) => {
                  const next = [...outputVars];
                  next[idx] = { ...item, value: e.target.value };
                  onPatchNode(node.id, { endOutputVariables: next });
                }}
              />
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() =>
                  onPatchNode(node.id, {
                    endOutputVariables: outputVars.filter((_, i) => i !== idx),
                  })
                }
              />
            </Space>
          ))}
        </Space>
      </div>
    </>
  );
}

function AgentNodeInspectorBody({
  node,
  employees,
  selectableEmployeeIds,
  collabAgents,
  assistants,
  availableSkills = [],
  availableMcpServers = [],
  onExecutorQuickAction,
  stageTaskBasisSelectOptions,
  variableOptions,
  onPatchNode,
  onOpenAdvancedModal,
  onAiOptimizeStageTask,
  optimizing,
  canOptimize,
}: {
  node: CanvasNodeItem;
  employees: EmployeeItem[];
  selectableEmployeeIds?: string[];
  collabAgents?: CollabAgentSummary[];
  assistants?: AssistantEntry[];
  availableSkills?: WiseSkillOption[];
  availableMcpServers?: McpServer[];
  onExecutorQuickAction?: (action: WorkflowExecutorQuickAction, targetNodeId: string) => void;
  stageTaskBasisSelectOptions: { value: string; label: string }[];
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
  onAiOptimizeStageTask?: (nodeId: string, currentText: string, title: string) => Promise<void>;
  optimizing: boolean;
  canOptimize: boolean;
}) {
  const isGateway = node.materialKey === "gateway";
  const acceptanceEnabled = Boolean(node.acceptanceEnabled || isGateway);
  return (
    <>
      <div className="app-workflow-inspector__field">
        <WorkflowExecutorSelector
          value={node.employeeId}
          onChange={(val) => onPatchNode(node.id, { employeeId: val })}
          employees={employees}
          selectableEmployeeIds={selectableEmployeeIds}
          collabAgents={collabAgents}
          assistants={assistants}
          onQuickAction={
            onExecutorQuickAction
              ? (action) => onExecutorQuickAction(action, node.id)
              : undefined
          }
        />
      </div>

      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            阶段任务指令
          </label>
          {onAiOptimizeStageTask ? (
            <Button
              size="small"
              type="link"
              icon={<ThunderboltOutlined />}
              loading={optimizing}
              disabled={!canOptimize || !(node.stageTask ?? "").trim()}
              onClick={() => void onAiOptimizeStageTask(node.id, node.stageTask ?? "", node.title)}
            >
              AI 润色
            </Button>
          ) : null}
        </div>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) => onPatchNode(node.id, { stageTask: `${node.stageTask ?? ""}${token}` })}
        />
        <div className="app-workflow-inspector__var-chips">
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            快捷指令模板：
          </Typography.Text>
          <Space size={[4, 4]} wrap>
            {[
              { label: "需求实现", text: "基于任务输入 {{task_content}} 完成方案设计与代码实现，并补充关键路径的单元测试。" },
              { label: "代码审查", text: "审查上阶段产出 {{last_output}} 的代码质量、边界条件、类型安全与回归风险，列出具体问题与修改建议。" },
              { label: "测试验证", text: "针对本次改动执行自动化测试与静态检查，汇总通过情况并指出失败用例的根因。" },
              { label: "问题排查", text: "定位 {{task_content}} 描述的故障根因，给出最小安全修复方案与验证步骤。" },
            ].map((tpl) => (
              <Button
                key={tpl.label}
                size="small"
                type="text"
                style={{ fontSize: 11, height: 22, paddingInline: 6 }}
                onClick={() => onPatchNode(node.id, { stageTask: tpl.text })}
              >
                + {tpl.label}
              </Button>
            ))}
          </Space>
        </div>
        <Input.TextArea
          rows={5}
          size="small"
          value={node.stageTask ?? ""}
          placeholder="描述该智能体需要完成的具体任务、上下文约束与交付物…"
          onChange={(e) => onPatchNode(node.id, { stageTask: e.target.value })}
        />
      </div>

      {stageTaskBasisSelectOptions.length > 0 ? (
        <div className="app-workflow-inspector__field">
          <label className="app-workflow-inspector__label">阶段任务依据（引用上游成果）</label>
          <Select
            mode="multiple"
            size="small"
            allowClear
            style={{ width: "100%" }}
            value={node.stageTaskBasisRefs ?? []}
            options={stageTaskBasisSelectOptions}
            placeholder="选择参考的上游阶段成果…"
            onChange={(refs) => onPatchNode(node.id, { stageTaskBasisRefs: refs })}
          />
        </div>
      ) : null}

      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            启用上阶段成果验收（开启通过/驳回双出口）
          </label>
          <Switch
            size="small"
            checked={acceptanceEnabled}
            disabled={isGateway}
            onChange={(checked) =>
              onPatchNode(node.id, { acceptanceEnabled: checked }, { refreshPorts: true })
            }
          />
        </div>
        {acceptanceEnabled ? (
          <Input.TextArea
            rows={4}
            size="small"
            style={{ marginTop: 6 }}
            value={node.acceptanceCriteria ?? ""}
            placeholder="输入验收评判标准（将作为强约束注入并要求输出结构化 approve/reject 结论）…"
            onChange={(e) => onPatchNode(node.id, { acceptanceCriteria: e.target.value })}
          />
        ) : null}
      </div>

      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            挂载技能（Wise Skills）
          </label>
          <Button
            type="link"
            size="small"
            style={{ padding: 0, height: "auto", fontSize: 11 }}
            onClick={() => navigateWiseAuthor("skills")}
          >
            管理技能
          </Button>
        </div>
        <Select<string[]>
          mode="tags"
          size="small"
          allowClear
          style={{ width: "100%", marginTop: 4 }}
          value={node.skillIds ?? []}
          placeholder={
            availableSkills.length > 0
              ? `选择要挂载的技能（共 ${availableSkills.length} 个已发现）`
              : "输入或选择技能名称（如 code-review）"
          }
          options={availableSkills.map((skill) => ({
            value: skill.name,
            label: `${skill.name} (${skill.source})`,
          }))}
          onChange={(vals) => onPatchNode(node.id, { skillIds: vals })}
        />
      </div>

      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            挂载 MCP 工具服务
          </label>
          <Button
            type="link"
            size="small"
            style={{ padding: 0, height: "auto", fontSize: 11 }}
            onClick={() => navigateWiseAuthor("mcp")}
          >
            管理 MCP
          </Button>
        </div>
        <Select<string[]>
          mode="tags"
          size="small"
          allowClear
          style={{ width: "100%", marginTop: 4 }}
          value={node.mcpServerIds ?? []}
          placeholder={
            availableMcpServers.length > 0
              ? `选择本阶段使用的 MCP（共 ${availableMcpServers.length} 个）`
              : "输入或选择 MCP 服务器名称"
          }
          options={availableMcpServers.map((server) => ({
            value: server.name,
            label: `${server.name}${server.enabled ? "" : "（未启用）"}`,
          }))}
          onChange={(vals) => onPatchNode(node.id, { mcpServerIds: vals })}
        />
      </div>

      {onOpenAdvancedModal ? (
        <Button size="small" block icon={<ExpandOutlined />} onClick={() => onOpenAdvancedModal(node.id)}>
          配置阶段成果标准 / 富文本编辑器
        </Button>
      ) : null}
    </>
  );
}

function HumanNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const config = humanConfigFromNodeData({
    label: node.title,
    humanPrompt: node.humanPrompt,
    humanApprovalMode: node.humanApprovalMode,
    humanAssigneeHint: node.humanAssigneeHint,
    humanTimeoutMinutes: node.humanTimeoutMinutes,
  });

  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">审批模式</label>
        <Select<WorkflowHumanApprovalMode>
          size="small"
          style={{ width: "100%" }}
          value={config.approvalMode}
          options={[
            { value: "approve_reject", label: "通过 / 驳回双分支" },
            { value: "confirm_only", label: "单步人工确认继续" },
          ]}
          onChange={(val) => onPatchNode(node.id, { humanApprovalMode: val }, { refreshPorts: true })}
        />
      </div>

      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">展示给审批人的提示内容</label>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) => onPatchNode(node.id, { humanPrompt: `${config.prompt}${token}` })}
        />
        <Input.TextArea
          rows={4}
          size="small"
          value={config.prompt}
          onChange={(e) => onPatchNode(node.id, { humanPrompt: e.target.value })}
        />
      </div>

      <Space size={8} style={{ width: "100%" }}>
        <div className="app-workflow-inspector__field" style={{ flex: 1 }}>
          <label className="app-workflow-inspector__label">建议审批人（可选）</label>
          <Input
            size="small"
            value={config.assigneeHint ?? ""}
            placeholder="例如：技术负责人"
            onChange={(e) => onPatchNode(node.id, { humanAssigneeHint: e.target.value })}
          />
        </div>
        <div className="app-workflow-inspector__field" style={{ width: 110 }}>
          <label className="app-workflow-inspector__label">超时（分钟）</label>
          <InputNumber
            size="small"
            min={1}
            max={10080}
            style={{ width: "100%" }}
            value={config.timeoutMinutes}
            onChange={(val) => onPatchNode(node.id, { humanTimeoutMinutes: typeof val === "number" ? val : 60 })}
          />
        </div>
      </Space>
    </>
  );
}

function BranchNodeInspectorBody({
  node,
  onPatchNode,
  onOpenAdvancedModal,
}: {
  node: CanvasNodeItem;
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
}) {
  const conditions = normalizeBranchConditions(node.branchConditions);

  function updateConditions(next: typeof conditions) {
    onPatchNode(node.id, { branchConditions: next }, { refreshPorts: true });
  }

  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">分支说明（可选）</label>
        <Input.TextArea
          rows={2}
          size="small"
          value={node.branchCriteria ?? ""}
          placeholder="描述分支路由的业务含义…"
          onChange={(e) => onPatchNode(node.id, { branchCriteria: e.target.value })}
        />
      </div>

      <div className="app-workflow-inspector__section">
        <div className="app-workflow-inspector__section-head">
          <Typography.Text strong>路由分支 ({conditions.length})</Typography.Text>
          <Space size={4}>
            <Button
              size="small"
              type="dashed"
              icon={<PlusOutlined />}
              onClick={() => {
                const defaultIdx = conditions.findIndex((c) => c.kind === "default");
                const newCond = {
                  id: `bc-${Date.now()}`,
                  label: `分支 ${conditions.length}`,
                  portId: `branch-${conditions.length}`,
                  kind: "rules" as const,
                  logic: "and" as const,
                  rules: [],
                };
                if (defaultIdx >= 0) {
                  const next = [...conditions];
                  next.splice(defaultIdx, 0, newCond);
                  updateConditions(next);
                } else {
                  updateConditions([...conditions, newCond]);
                }
              }}
            >
              加分支
            </Button>
            {onOpenAdvancedModal ? (
              <Button size="small" type="primary" ghost onClick={() => onOpenAdvancedModal(node.id)}>
                详细规则
              </Button>
            ) : null}
          </Space>
        </div>
        <Space orientation="vertical" size={6} style={{ width: "100%" }}>
          {conditions.map((cond, idx) => (
            <div key={cond.id} className="app-workflow-inspector__card">
              <div className="app-workflow-inspector__card-head">
                <Input
                  size="small"
                  value={cond.label}
                  style={{ flex: 1 }}
                  onChange={(e) => {
                    const next = [...conditions];
                    next[idx] = { ...cond, label: e.target.value };
                    updateConditions(next);
                  }}
                />
                <Tag color={cond.kind === "default" ? "default" : cond.portId === "else" ? "red" : "purple"}>
                  {cond.portId}
                </Tag>
                {conditions.length > 1 && cond.kind !== "default" ? (
                  <Button
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => updateConditions(conditions.filter((_, i) => i !== idx))}
                  />
                ) : null}
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 4 }}>
                {summarizeBranchCondition(cond)}
              </Typography.Text>
            </div>
          ))}
        </Space>
      </div>
    </>
  );
}

function LoopNodeInspectorBody({
  node,
  onPatchNode,
  onOpenAdvancedModal,
}: {
  node: CanvasNodeItem;
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
}) {
  const maxIterations = normalizeLoopMaxIterations(node.loopMaxIterations);
  const summary = summarizeLoopConfig({
    label: node.title,
    loopMaxIterations: maxIterations,
    loopVariables: node.loopVariables,
    loopExitConditions: node.loopExitConditions,
  });
  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">最大循环次数 (1–100)</label>
        <InputNumber
          size="small"
          min={1}
          max={100}
          style={{ width: "100%" }}
          value={maxIterations}
          onChange={(val) =>
            onPatchNode(node.id, { loopMaxIterations: normalizeLoopMaxIterations(val) })
          }
        />
      </div>
      <Alert type="info" showIcon message={summary} style={{ marginBottom: 10 }} />
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        从底部紫色端口 <strong>循环体</strong> 连向循环内首个节点，末节点连回顶部橙色端口 <strong>返回循环</strong>，从右侧绿色端口 <strong>下一步</strong> 连向循环结束后的节点。
      </Typography.Paragraph>
      {onOpenAdvancedModal ? (
        <Button size="small" block type="primary" ghost onClick={() => onOpenAdvancedModal(node.id)}>
          配置循环变量与终止条件
        </Button>
      ) : null}
    </>
  );
}

function PromptNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
  onOpenAdvancedModal,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
}) {
  const config = promptConfigFromNodeData({
    label: node.title,
    promptTemplate: node.promptTemplate,
    promptMessages: node.promptMessages,
    promptInjectionMode: node.promptInjectionMode,
    promptRequireAcknowledgement: node.promptRequireAcknowledgement,
  });

  function updateMessages(nextMessages: typeof config.messages) {
    onPatchNode(node.id, {
      ...serializePromptConfigToNodeData({
        ...config,
        messages: nextMessages,
      }),
    });
  }

  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">注入方式</label>
        <Select
          size="small"
          style={{ width: "100%" }}
          value={config.injectionMode}
          options={[
            { value: "structured_block", label: "结构化块（System/User 分段）" },
            { value: "user_prefix", label: "用户前缀（仅 User 段）" },
          ]}
          onChange={(val) =>
            onPatchNode(node.id, serializePromptConfigToNodeData({ ...config, injectionMode: val }))
          }
        />
      </div>

      <VariableChipBar
        variableOptions={variableOptions}
        onInsert={(token) => {
          const targetIdx = Math.max(0, config.messages.length - 1);
          const next = config.messages.map((m, i) => (i === targetIdx ? { ...m, content: `${m.content}${token}` } : m));
          updateMessages(next);
        }}
      />

      <Space orientation="vertical" size={8} style={{ width: "100%", marginBottom: 10 }}>
        {config.messages.map((msg, idx) => (
          <div key={msg.id} className="app-workflow-inspector__card">
            <div className="app-workflow-inspector__card-head">
              <Select
                size="small"
                value={msg.role}
                style={{ width: 120 }}
                options={[
                  { value: "system", label: "System" },
                  { value: "user", label: "User" },
                  { value: "assistant", label: "Assistant" },
                ]}
                onChange={(role) => {
                  const next = [...config.messages];
                  next[idx] = { ...msg, role };
                  updateMessages(next);
                }}
              />
              {config.messages.length > 1 ? (
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => updateMessages(config.messages.filter((_, i) => i !== idx))}
                />
              ) : null}
            </div>
            <Input.TextArea
              rows={3}
              size="small"
              style={{ marginTop: 6 }}
              value={msg.content}
              placeholder="输入提示词正文…"
              onChange={(e) => {
                const next = [...config.messages];
                next[idx] = { ...msg, content: e.target.value };
                updateMessages(next);
              }}
            />
          </div>
        ))}
        <Button
          size="small"
          type="dashed"
          block
          icon={<PlusOutlined />}
          onClick={() =>
            updateMessages([...config.messages, { id: `pm-${Date.now()}`, role: "user", content: "" }])
          }
        >
          添加消息段
        </Button>
      </Space>

      {onOpenAdvancedModal ? (
        <Button size="small" block icon={<ExpandOutlined />} onClick={() => onOpenAdvancedModal(node.id)}>
          打开富文本与派发预览弹窗
        </Button>
      ) : null}
    </>
  );
}

function KnowledgeNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
  onOpenAdvancedModal,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
}) {
  const config = knowledgeConfigFromNodeData({
    label: node.title,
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

  function patchConfig(partial: Partial<typeof config>) {
    onPatchNode(node.id, serializeKnowledgeConfigToNodeData({ ...config, ...partial }));
  }

  return (
    <>
      <Space size={8} style={{ width: "100%", marginBottom: 8 }}>
        <div className="app-workflow-inspector__field" style={{ flex: 1, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">检索模式</label>
          <Select
            size="small"
            style={{ width: "100%" }}
            value={config.searchMode}
            options={[
              { value: "hybrid", label: "混合检索" },
              { value: "semantic", label: "语义检索" },
              { value: "symbol_exact", label: "符号精确" },
              { value: "path_focus", label: "路径聚焦" },
            ]}
            onChange={(val) => patchConfig({ searchMode: val })}
          />
        </div>
        <div className="app-workflow-inspector__field" style={{ width: 90, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">Top K</label>
          <InputNumber
            size="small"
            min={1}
            max={200}
            style={{ width: "100%" }}
            value={config.topK}
            onChange={(val) => patchConfig({ topK: typeof val === "number" ? val : 20 })}
          />
        </div>
      </Space>

      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">主检索语句</label>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) => patchConfig({ query: `${config.query}${token}` })}
        />
        <Input.TextArea
          rows={3}
          size="small"
          value={config.query}
          placeholder="例如：与 {{topic}} 相关的核心模块与接口"
          onChange={(e) => patchConfig({ query: e.target.value })}
        />
      </div>

      {onOpenAdvancedModal ? (
        <Button size="small" block icon={<ExpandOutlined />} onClick={() => onOpenAdvancedModal(node.id)}>
          配置图谱过滤、补充查询与预览
        </Button>
      ) : null}
    </>
  );
}

function CodeNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
  onOpenAdvancedModal,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
  onOpenAdvancedModal?: (nodeId: string) => void;
}) {
  const config = codeConfigFromNodeData({
    label: node.title,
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

  function patchConfig(partial: Partial<typeof config>) {
    onPatchNode(node.id, serializeCodeConfigToNodeData({ ...config, ...partial }));
  }

  return (
    <>
      <Space size={8} style={{ width: "100%", marginBottom: 8 }}>
        <div className="app-workflow-inspector__field" style={{ flex: 1, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">执行模式</label>
          <Select
            size="small"
            style={{ width: "100%" }}
            value={config.mode}
            options={[
              { value: "command", label: "Shell 命令" },
              { value: "script", label: "脚本片段" },
            ]}
            onChange={(val) => patchConfig({ mode: val })}
          />
        </div>
        <div className="app-workflow-inspector__field" style={{ flex: 1, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">语言</label>
          <Select
            size="small"
            style={{ width: "100%" }}
            value={config.language}
            disabled={config.mode === "command"}
            options={WORKFLOW_CODE_LANGUAGE_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
            onChange={(val) => patchConfig({ language: val })}
          />
        </div>
      </Space>

      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">命令 / 脚本内容</label>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) => patchConfig({ source: `${config.source}${token}` })}
        />
        <Input.TextArea
          rows={5}
          size="small"
          style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
          value={config.source}
          placeholder="例如：bun test"
          onChange={(e) => patchConfig({ source: e.target.value })}
        />
      </div>

      {onOpenAdvancedModal ? (
        <Button size="small" block icon={<ExpandOutlined />} onClick={() => onOpenAdvancedModal(node.id)}>
          打开 Monaco 编辑器与输入/输出绑定
        </Button>
      ) : null}
    </>
  );
}

function VariableNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const assignments = normalizeVariableAssignments(node.variableAssignments);

  function updateAssignments(next: WorkflowVariableAssignment[]) {
    onPatchNode(node.id, { variableAssignments: next });
  }

  return (
    <div className="app-workflow-inspector__section">
      <div className="app-workflow-inspector__section-head">
        <Typography.Text strong>变量赋值规则 ({assignments.length})</Typography.Text>
        <Button
          size="small"
          type="dashed"
          icon={<PlusOutlined />}
          onClick={() =>
            updateAssignments([
              ...assignments,
              { id: `va-${Date.now()}`, variable: `var_${assignments.length + 1}`, operation: "set", value: "{{last_output}}" },
            ])
          }
        >
          新增赋值
        </Button>
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 8 }}>
        运行时自动更新工作流变量上下文，并立即生效于后续分支、循环与提示词节点。
      </Typography.Text>
      <VariableChipBar
        variableOptions={variableOptions}
        onInsert={(token) => {
          if (assignments.length === 0) return;
          const lastIdx = assignments.length - 1;
          const next = [...assignments];
          next[lastIdx] = { ...next[lastIdx], value: `${next[lastIdx].value}${token}` };
          updateAssignments(next);
        }}
      />
      <Space orientation="vertical" size={8} style={{ width: "100%", marginTop: 8 }}>
        {assignments.map((item, idx) => (
          <div key={item.id} className="app-workflow-inspector__card">
            <div className="app-workflow-inspector__card-head">
              <Input
                size="small"
                value={item.variable}
                placeholder="目标变量名"
                style={{ flex: 1 }}
                onChange={(e) => {
                  const next = [...assignments];
                  next[idx] = { ...item, variable: e.target.value };
                  updateAssignments(next);
                }}
              />
              <Select
                size="small"
                value={item.operation}
                options={ASSIGN_OP_OPTIONS}
                style={{ width: 96 }}
                onChange={(op) => {
                  const next = [...assignments];
                  next[idx] = { ...item, operation: op };
                  updateAssignments(next);
                }}
              />
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() => updateAssignments(assignments.filter((_, i) => i !== idx))}
              />
            </div>
            {item.operation !== "clear" ? (
              <Input.TextArea
                rows={2}
                size="small"
                style={{ marginTop: 6 }}
                value={item.value}
                placeholder="值模板，支持 {{last_output}} / {{变量名}}"
                onChange={(e) => {
                  const next = [...assignments];
                  next[idx] = { ...item, value: e.target.value };
                  updateAssignments(next);
                }}
              />
            ) : null}
          </div>
        ))}
      </Space>
      <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 8 }}>
        摘要：{summarizeVariableAssignments(assignments)}
      </Typography.Text>
    </div>
  );
}

function HttpNodeInspectorBody({
  node,
  variableOptions,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const config = httpConfigFromNodeData({
    label: node.title,
    httpMethod: node.httpMethod,
    httpUrl: node.httpUrl,
    httpHeaders: node.httpHeaders,
    httpBody: node.httpBody,
    httpTimeoutSeconds: node.httpTimeoutSeconds,
    httpResponseVariable: node.httpResponseVariable,
    httpContinueOnError: node.httpContinueOnError,
  });

  function patchConfig(partial: Partial<typeof config>) {
    onPatchNode(node.id, serializeHttpConfigToNodeData({ ...config, ...partial }));
  }

  const preview = useMemo(
    () =>
      renderHttpExecutionBlock(config, {
        variables: Object.fromEntries(variableOptions.map((v) => [v.value, `<${v.value}>`])),
        lastOutput: "<上阶段输出>",
      }),
    [config, variableOptions],
  );

  return (
    <>
      <Space size={6} style={{ width: "100%", marginBottom: 8 }}>
        <Select<WorkflowHttpMethod>
          size="small"
          style={{ width: 92 }}
          value={config.method}
          options={HTTP_METHODS.map((m) => ({ value: m, label: m }))}
          onChange={(method) => patchConfig({ method })}
        />
        <Input
          size="small"
          style={{ flex: 1 }}
          value={config.url}
          placeholder="https://api.example.com/webhook"
          onChange={(e) => patchConfig({ url: e.target.value })}
        />
      </Space>

      <div className="app-workflow-inspector__section">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            请求头 Headers ({config.headers.length})
          </label>
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() =>
              patchConfig({
                headers: [...config.headers, { id: `hdr-${Date.now()}`, key: "", value: "" }],
              })
            }
          >
            添加
          </Button>
        </div>
        <Space orientation="vertical" size={6} style={{ width: "100%", marginBottom: 8 }}>
          {config.headers.map((h: WorkflowHttpHeader, idx: number) => (
            <Space key={h.id} size={4} style={{ width: "100%" }}>
              <Input
                size="small"
                value={h.key}
                placeholder="Header 名"
                style={{ width: 120 }}
                onChange={(e) => {
                  const next = [...config.headers];
                  next[idx] = { ...h, key: e.target.value };
                  patchConfig({ headers: next });
                }}
              />
              <Input
                size="small"
                value={h.value}
                placeholder="值，支持 {{var}}"
                style={{ flex: 1 }}
                onChange={(e) => {
                  const next = [...config.headers];
                  next[idx] = { ...h, value: e.target.value };
                  patchConfig({ headers: next });
                }}
              />
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() => patchConfig({ headers: config.headers.filter((_, i) => i !== idx) })}
              />
            </Space>
          ))}
        </Space>
      </div>

      {config.method !== "GET" ? (
        <div className="app-workflow-inspector__field">
          <label className="app-workflow-inspector__label">请求体 Body (JSON / 文本)</label>
          <VariableChipBar
            variableOptions={variableOptions}
            onInsert={(token) => patchConfig({ body: `${config.body}${token}` })}
          />
          <Input.TextArea
            rows={4}
            size="small"
            style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
            value={config.body}
            placeholder='{"summary": "{{last_output}}"}'
            onChange={(e) => patchConfig({ body: e.target.value })}
          />
        </div>
      ) : null}

      <Space size={8} style={{ width: "100%", marginBottom: 8 }}>
        <div className="app-workflow-inspector__field" style={{ flex: 1, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">响应绑定变量</label>
          <Input
            size="small"
            value={config.responseVariable ?? ""}
            placeholder="http_response"
            onChange={(e) => patchConfig({ responseVariable: e.target.value })}
          />
        </div>
        <div className="app-workflow-inspector__field" style={{ width: 96, marginBottom: 0 }}>
          <label className="app-workflow-inspector__label">超时 (秒)</label>
          <InputNumber
            size="small"
            min={1}
            max={3600}
            style={{ width: "100%" }}
            value={config.timeoutSeconds}
            onChange={(val) => patchConfig({ timeoutSeconds: typeof val === "number" ? val : 30 })}
          />
        </div>
      </Space>

      <div className="app-workflow-inspector__section-head" style={{ marginBottom: 8 }}>
        <Typography.Text style={{ fontSize: 12 }}>请求失败时继续执行下游</Typography.Text>
        <Switch
          size="small"
          checked={config.continueOnError}
          onChange={(checked) => patchConfig({ continueOnError: checked })}
        />
      </div>

      <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 4 }}>
        调用说明预览：
      </Typography.Text>
      <pre className="app-workflow-dryrun__mini-pre">{preview}</pre>
    </>
  );
}

function NotifyNodeInspectorBody({
  node,
  variableOptions,
  channelStatus,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  variableOptions: { value: string; label: string }[];
  channelStatus?: WiseChannelStatusSnapshot | null;
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const config = notifyConfigFromNodeData({
    label: node.title,
    notifyChannel: node.notifyChannel,
    notifyTitle: node.notifyTitle,
    notifyMessage: node.notifyMessage,
    notifyContinueOnError: node.notifyContinueOnError,
  });

  const preview = useMemo(
    () =>
      renderNotifyPayload(config, {
        last_output: "（上阶段执行结果示例）",
        task_content: "（本次工作流任务输入）",
      }),
    [config],
  );

  return (
    <>
      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            推送通道（复用 Wise 远程入口）
          </label>
          <Button
            type="link"
            size="small"
            style={{ padding: 0, height: "auto", fontSize: 11 }}
            onClick={() => navigateWiseWorkbench("channels")}
          >
            配置远程入口
          </Button>
        </div>
        <Select<WorkflowNotifyChannel>
          size="small"
          style={{ width: "100%", marginTop: 4 }}
          value={config.channel}
          options={(Object.keys(WORKFLOW_NOTIFY_CHANNEL_LABELS) as WorkflowNotifyChannel[]).map((ch) => ({
            value: ch,
            label: WORKFLOW_NOTIFY_CHANNEL_LABELS[ch],
          }))}
          onChange={(val) => onPatchNode(node.id, { notifyChannel: val })}
        />
        {channelStatus ? (
          <Space size={4} wrap style={{ marginTop: 6 }}>
            <Tag color={channelStatus.dingtalkConfigured ? "success" : "default"} style={{ margin: 0, fontSize: 11 }}>
              钉钉：{channelStatus.dingtalkConfigured ? "已配置" : "未配置"}
            </Tag>
            <Tag color={channelStatus.feishuConfigured ? "success" : "default"} style={{ margin: 0, fontSize: 11 }}>
              飞书：{channelStatus.feishuConfigured ? "已配置" : "未配置"}
            </Tag>
            <Tag color={channelStatus.wecomConfigured ? "success" : "default"} style={{ margin: 0, fontSize: 11 }}>
              企微：{channelStatus.wecomConfigured ? "已配置" : "未配置"}
            </Tag>
            <Tag color={channelStatus.telegramConfigured ? "success" : "default"} style={{ margin: 0, fontSize: 11 }}>
              Telegram：{channelStatus.telegramConfigured ? "已配置" : "未配置"}
            </Tag>
          </Space>
        ) : null}
      </div>

      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">通知标题</label>
        <Input
          size="small"
          value={config.title}
          placeholder="例如：Wise 工作流阶段完成"
          onChange={(e) => onPatchNode(node.id, { notifyTitle: e.target.value })}
        />
      </div>

      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">通知正文模板</label>
        <VariableChipBar
          variableOptions={variableOptions}
          onInsert={(token) => onPatchNode(node.id, { notifyMessage: `${config.message}${token}` })}
        />
        <Input.TextArea
          rows={4}
          size="small"
          value={config.message}
          placeholder="支持 {{last_output}}、{{task_content}} 及自定义工作流变量…"
          onChange={(e) => onPatchNode(node.id, { notifyMessage: e.target.value })}
        />
      </div>

      <div className="app-workflow-inspector__field">
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            推送失败时继续后续流程
          </label>
          <Switch
            size="small"
            checked={config.continueOnError}
            onChange={(checked) => onPatchNode(node.id, { notifyContinueOnError: checked })}
          />
        </div>
      </div>

      <Divider style={{ margin: "8px 0" }} />
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">推送预览</label>
        <pre className="app-workflow-inspector__preview">
          {`[${WORKFLOW_NOTIFY_CHANNEL_LABELS[preview.channel]}] ${preview.title}\n\n${preview.message || "(空)"}`}
        </pre>
      </div>
    </>
  );
}

function NoteNodeInspectorBody({
  node,
  onPatchNode,
}: {
  node: CanvasNodeItem;
  onPatchNode: WorkflowNodeInspectorProps["onPatchNode"];
}) {
  const color: WorkflowNoteColor = node.noteColor ?? "yellow";
  return (
    <>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">便签配色</label>
        <Space size={6}>
          {NOTE_COLORS.map((item) => (
            <Button
              key={item.value}
              size="small"
              type={color === item.value ? "primary" : "default"}
              onClick={() => onPatchNode(node.id, { noteColor: item.value })}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: item.swatch,
                  marginRight: 4,
                }}
              />
              {item.label}
            </Button>
          ))}
        </Space>
      </div>
      <div className="app-workflow-inspector__field">
        <label className="app-workflow-inspector__label">便签内容</label>
        <Input.TextArea
          rows={6}
          size="small"
          value={node.noteText ?? ""}
          placeholder="记录该阶段的设计意图、约束或协作者备忘…"
          onChange={(e) => onPatchNode(node.id, { noteText: e.target.value })}
        />
      </div>
    </>
  );
}
