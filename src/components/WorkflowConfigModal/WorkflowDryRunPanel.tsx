import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  FastForwardOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StepForwardOutlined,
} from "@ant-design/icons";
import { Alert, Button, Collapse, Input, Select, Space, Switch, Tag, Typography, message } from "antd";
import { useEffect, useMemo, useState } from "react";
import type { WorkflowGraph, WorkflowVariableDefinition } from "../../types";
import {
  runWorkflowDryRunToCompletion,
  startWorkflowDryRun,
  stepWorkflowDryRun,
  type WorkflowDryRunSession,
} from "../../services/workflowDryRun";
import { normalizeWorkflowVariables } from "../../utils/workflowVariables";
import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";

export interface DryRunHighlightState {
  activeNodeId: string | null;
  visitedNodeIds: string[];
}

interface WorkflowDryRunPanelProps {
  graph: WorkflowGraph;
  snapshot: CanvasSnapshot;
  onClose: () => void;
  onHighlightChange: (highlight: DryRunHighlightState | null) => void;
  onFocusNode?: (nodeId: string) => void;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  start: "开始",
  end: "结束",
  task: "Agent",
  approval: "验收网关",
  human: "人工审批",
  code: "代码执行",
  branch: "条件分支",
  loop: "循环",
  prompt: "提示词",
  knowledge: "知识检索",
  variable: "变量赋值",
  http: "HTTP 请求",
  notify: "通道通知",
};

const QUICK_SIM_OUTPUTS: { label: string; text: string }[] = [
  { label: "正常完成", text: "已完成当前阶段任务，核心改动与验证结果均符合预期。" },
  { label: "通过 (ALL_PASS)", text: "自动化测试与静态检查已全部通过。\nALL_PASS" },
  { label: "高优先级 P0", text: "检测到 P0 级核心路径阻塞问题，建议立即走紧急修复通道。" },
  { label: "存在缺陷", text: "发现 2 处边界条件异常与 1 个失败用例，需打回修复后复测。" },
];

export function WorkflowDryRunPanel({
  graph,
  snapshot,
  onClose,
  onHighlightChange,
  onFocusNode,
}: WorkflowDryRunPanelProps) {
  const startVariables = useMemo<WorkflowVariableDefinition[]>(() => {
    const start = snapshot.nodes.find((n) => n.kind === "start");
    return normalizeWorkflowVariables(start?.workflowVariables);
  }, [snapshot.nodes]);

  const [startContent, setStartContent] = useState("请按工作流要求分析并完成本次任务。");
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [session, setSession] = useState<WorkflowDryRunSession | null>(null);
  const [simOutput, setSimOutput] = useState("");

  useEffect(() => {
    setVarValues((prev) => {
      const next: Record<string, string> = {};
      for (const v of startVariables) {
        next[v.name] = Object.prototype.hasOwnProperty.call(prev, v.name) ? prev[v.name] : (v.defaultValue ?? "");
      }
      return next;
    });
  }, [startVariables]);

  useEffect(() => {
    if (!session) {
      onHighlightChange(null);
      return;
    }
    onHighlightChange({
      activeNodeId: session.activeNodeId,
      visitedNodeIds: session.visitedNodeIds,
    });
  }, [session, onHighlightChange]);

  useEffect(() => {
    return () => {
      onHighlightChange(null);
    };
  }, [onHighlightChange]);

  function handleStartStepRun() {
    const next = startWorkflowDryRun({
      graph,
      startContent: startContent.trim() || "示例任务输入",
      initialVariables: varValues,
    });
    setSession(next);
    setSimOutput("");
    if (next.activeNodeId) {
      onFocusNode?.(next.activeNodeId);
    }
  }

  function handleAutoRun() {
    const next = runWorkflowDryRunToCompletion({
      graph,
      startContent: startContent.trim() || "示例任务输入",
      initialVariables: varValues,
      defaultDecision: "pass",
    });
    setSession(next);
    setSimOutput("");
    if (next.activeNodeId) {
      onFocusNode?.(next.activeNodeId);
    }
  }

  function handleStepSubmit(decision?: "pass" | "reject") {
    if (!session || session.status !== "waiting_input") return;
    const outputText =
      simOutput.trim() ||
      `[模拟输出] ${session.pendingDispatch?.employeeName || session.pendingDispatch?.nodeId || "节点"} 执行完成`;
    const next = stepWorkflowDryRun({
      graph,
      session,
      simulatedOutput: outputText,
      acceptanceDecision: decision,
    });
    setSession(next);
    setSimOutput("");
    if (next.activeNodeId) {
      onFocusNode?.(next.activeNodeId);
    }
  }

  function handleReset() {
    setSession(null);
    setSimOutput("");
    onHighlightChange(null);
  }

  function handleCopyEndOutput(text: string) {
    void navigator.clipboard
      .writeText(text)
      .then(() => message.success("已复制试运行输出结果"))
      .catch(() => message.error("复制失败"));
  }

  return (
    <aside className="app-workflow-right-panel" aria-label="工作流试运行面板">
      <div className="app-workflow-right-panel__header">
        <Space size={6}>
          <PlayCircleOutlined style={{ color: "#1677ff" }} />
          <Typography.Text strong>工作流试运行</Typography.Text>
          {session?.status === "waiting_input" ? <Tag color="processing">等待模拟输出</Tag> : null}
          {session?.status === "completed" ? <Tag color="success">已完成</Tag> : null}
          {session?.status === "error" ? <Tag color="error">异常中断</Tag> : null}
        </Space>
        <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} aria-label="关闭试运行面板" />
      </div>

      <div className="app-workflow-right-panel__body">
        <div className="app-workflow-dryrun__section">
          <Typography.Text strong className="app-workflow-dryrun__section-title">
            初始任务输入
          </Typography.Text>
          <Input.TextArea
            rows={3}
            size="small"
            value={startContent}
            onChange={(e) => setStartContent(e.target.value)}
            placeholder="输入要派发给工作流的初始任务内容…"
          />
        </div>

        {startVariables.length > 0 ? (
          <div className="app-workflow-dryrun__section">
            <Typography.Text strong className="app-workflow-dryrun__section-title">
              工作流变量
            </Typography.Text>
            <Space orientation="vertical" size={8} style={{ width: "100%" }}>
              {startVariables.map((v) => (
                <div key={v.name} className="app-workflow-dryrun__var-row">
                  <div className="app-workflow-dryrun__var-label">
                    <span>
                      {v.label} <code>{`{{${v.name}}}`}</code>
                    </span>
                    {v.required ? <Tag color="red">必填</Tag> : null}
                  </div>
                  {v.type === "select" && v.options && v.options.length > 0 ? (
                    <Select
                      size="small"
                      style={{ width: "100%" }}
                      value={varValues[v.name] ?? ""}
                      onChange={(val) => setVarValues((prev) => ({ ...prev, [v.name]: val }))}
                      options={v.options.map((opt) => ({ value: opt, label: opt }))}
                    />
                  ) : v.type === "boolean" ? (
                    <Switch
                      size="small"
                      checked={varValues[v.name] === "true"}
                      checkedChildren="true"
                      unCheckedChildren="false"
                      onChange={(checked) =>
                        setVarValues((prev) => ({ ...prev, [v.name]: checked ? "true" : "false" }))
                      }
                    />
                  ) : (
                    <Input
                      size="small"
                      type={v.type === "number" ? "number" : "text"}
                      value={varValues[v.name] ?? ""}
                      onChange={(e) => setVarValues((prev) => ({ ...prev, [v.name]: e.target.value }))}
                      placeholder={v.description || `输入 ${v.label}`}
                    />
                  )}
                </div>
              ))}
            </Space>
          </div>
        ) : null}

        <div className="app-workflow-dryrun__controls">
          <Button type="primary" size="small" icon={<StepForwardOutlined />} onClick={handleStartStepRun}>
            单步试运行
          </Button>
          <Button size="small" icon={<FastForwardOutlined />} onClick={handleAutoRun}>
            一键模拟到底
          </Button>
          {session ? (
            <Button size="small" icon={<ReloadOutlined />} onClick={handleReset}>
              重置
            </Button>
          ) : null}
        </div>

        {session?.status === "error" && session.error ? (
          <Alert
            type="error"
            showIcon
            message="试运行中断"
            description={session.error}
            style={{ marginBottom: 12 }}
          />
        ) : null}

        {session?.status === "waiting_input" && session.pendingDispatch ? (
          <div className="app-workflow-dryrun__active-card">
            <div className="app-workflow-dryrun__active-head">
              <Space size={6} wrap>
                <Tag color="blue">{NODE_TYPE_LABELS[session.pendingDispatch.nodeType] ?? session.pendingDispatch.nodeType}</Tag>
                <Typography.Text strong>{session.pendingDispatch.employeeName || session.pendingDispatch.nodeId}</Typography.Text>
              </Space>
              <Button
                type="link"
                size="small"
                onClick={() => onFocusNode?.(session.pendingDispatch!.nodeId)}
              >
                定位节点
              </Button>
            </div>

            <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 4 }}>
              实际组装的派发内容（已合并上游提示词/知识检索/变量替换）：
            </Typography.Text>
            <pre className="app-workflow-dryrun__prompt-preview">{session.pendingDispatch.input}</pre>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", margin: "8px 0 4px" }}>
              <Typography.Text strong style={{ fontSize: 12 }}>
                输入该节点的模拟输出
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                ⌘↵ 快速推进
              </Typography.Text>
            </div>
            <Space size={[4, 4]} wrap style={{ marginBottom: 6 }}>
              {QUICK_SIM_OUTPUTS.map((preset) => (
                <Button
                  key={preset.label}
                  size="small"
                  type="dashed"
                  onClick={() => setSimOutput(preset.text)}
                >
                  {preset.label}
                </Button>
              ))}
            </Space>
            <Input.TextArea
              rows={3}
              size="small"
              value={simOutput}
              onChange={(e) => setSimOutput(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleStepSubmit(session.pendingRequiresDecision ? "pass" : undefined);
                }
              }}
              placeholder="输入模拟输出文本（留空则自动填充默认模拟结果），用于触发下游分支条件或变量替换…"
            />

            <div className="app-workflow-dryrun__step-actions">
              {session.pendingRequiresDecision ? (
                <>
                  <Button
                    type="primary"
                    size="small"
                    icon={<CheckCircleOutlined />}
                    onClick={() => handleStepSubmit("pass")}
                  >
                    通过并继续
                  </Button>
                  <Button
                    danger
                    size="small"
                    icon={<CloseCircleOutlined />}
                    onClick={() => handleStepSubmit("reject")}
                  >
                    驳回并继续
                  </Button>
                </>
              ) : (
                <Button
                  type="primary"
                  size="small"
                  icon={<StepForwardOutlined />}
                  onClick={() => handleStepSubmit()}
                >
                  提交输出并下一步
                </Button>
              )}
            </div>
          </div>
        ) : null}

        {session?.status === "completed" ? (
          <div className="app-workflow-dryrun__result-card">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <Space size={6}>
                <CheckCircleOutlined style={{ color: "#52c41a" }} />
                <Typography.Text strong>工作流执行完成</Typography.Text>
              </Space>
              {session.endOutput?.trim() ? (
                <Button
                  size="small"
                  type="text"
                  icon={<CopyOutlined />}
                  onClick={() => handleCopyEndOutput(session.endOutput!)}
                >
                  复制输出
                </Button>
              ) : null}
            </div>
            <pre className="app-workflow-dryrun__prompt-preview">
              {session.endOutput?.trim() || "（结束节点未配置自定义输出模板，流程正常结束）"}
            </pre>
          </div>
        ) : null}

        {session && session.steps.length > 0 ? (
          <div className="app-workflow-dryrun__section">
            <Typography.Text strong className="app-workflow-dryrun__section-title">
              执行轨迹（{session.steps.length} 步）
            </Typography.Text>
            <Collapse
              size="small"
              items={session.steps.map((step) => ({
                key: String(step.stepIndex),
                label: (
                  <Space size={6} wrap>
                    <Tag color={step.status === "error" ? "error" : step.status === "waiting" ? "processing" : "success"}>
                      #{step.stepIndex}
                    </Tag>
                    <span>{step.nodeTitle}</span>
                    {step.loopIteration ? <Tag color="purple">第 {step.loopIteration} 轮</Tag> : null}
                    {step.decision ? (
                      <Tag color={step.decision === "pass" ? "green" : "red"}>
                        {step.decision === "pass" ? "通过" : "驳回"}
                      </Tag>
                    ) : null}
                  </Space>
                ),
                children: (
                  <Space orientation="vertical" size={6} style={{ width: "100%" }}>
                    <Button type="link" size="small" style={{ padding: 0 }} onClick={() => onFocusNode?.(step.nodeId)}>
                      在画布中定位该节点
                    </Button>
                    <div>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        输入预览：
                      </Typography.Text>
                      <pre className="app-workflow-dryrun__mini-pre">{step.renderedInput}</pre>
                    </div>
                    {step.simulatedOutput !== undefined ? (
                      <div>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          模拟输出：
                        </Typography.Text>
                        <pre className="app-workflow-dryrun__mini-pre">{step.simulatedOutput}</pre>
                      </div>
                    ) : null}
                    {Object.keys(step.variablesSnapshot).length > 0 ? (
                      <div>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          当前变量上下文：
                        </Typography.Text>
                        <pre className="app-workflow-dryrun__mini-pre">
                          {JSON.stringify(step.variablesSnapshot, null, 2)}
                        </pre>
                      </div>
                    ) : null}
                  </Space>
                ),
              }))}
            />
          </div>
        ) : null}
      </div>
    </aside>
  );
}
