import { PlayCircleOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Modal, Select, Space, Typography, message } from "antd";
import { useEffect, useMemo, useState } from "react";
import type { Repository, WorkflowGraph, WorkflowTemplateItem, WorkflowVariableDefinition } from "../../types";
import { normalizeWorkflowVariables } from "../../utils/workflowVariables";

export interface RunWorkflowNowInput {
  workflowId: string;
  workflowName: string;
  repositoryPath: string;
  repositoryName: string;
  prompt: string;
  variables?: Record<string, string>;
}

export interface RunWorkflowNowResult {
  ok: boolean;
  sessionId?: string;
  error?: string;
}

export interface WorkflowRunNowModalProps {
  open: boolean;
  workflow: WorkflowTemplateItem | null;
  graph: WorkflowGraph | null;
  repositories: Repository[];
  activeRepositoryId?: number | null;
  onRun: (input: RunWorkflowNowInput) => Promise<RunWorkflowNowResult>;
  onOpenSessionInChat?: (sessionId: string) => void;
  onOpenRunsTab?: () => void;
  onClose: () => void;
}

export function WorkflowRunNowModal({
  open,
  workflow,
  graph,
  repositories,
  activeRepositoryId,
  onRun,
  onOpenSessionInChat,
  onOpenRunsTab,
  onClose,
}: WorkflowRunNowModalProps) {
  const startVariables = useMemo<WorkflowVariableDefinition[]>(() => {
    const start = graph?.nodes.find((n) => n.type === "start");
    return normalizeWorkflowVariables(start?.data.workflowVariables);
  }, [graph]);

  const defaultRepoPath = useMemo(() => {
    const active = repositories.find((r) => r.id === activeRepositoryId && r.path.trim());
    if (active) return active.path.trim();
    return repositories.find((r) => r.path.trim())?.path.trim() ?? "";
  }, [activeRepositoryId, repositories]);

  const [selectedRepoPath, setSelectedRepoPath] = useState(defaultRepoPath);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelectedRepoPath(defaultRepoPath);
    setTaskPrompt("");
    const init: Record<string, string> = {};
    for (const v of startVariables) {
      init[v.name] = v.defaultValue ?? "";
    }
    setVarValues(init);
  }, [open, defaultRepoPath, startVariables]);

  const handleSubmit = async () => {
    if (!workflow) return;
    const repo = repositories.find((r) => r.path.trim() === selectedRepoPath.trim());
    if (!repo) {
      message.warning("请先选择执行该工作流的目标仓库");
      return;
    }
    const trimmedPrompt = taskPrompt.trim();
    if (!trimmedPrompt) {
      message.warning("请输入本次工作流的任务说明");
      return;
    }
    const missingReq = startVariables.find((v) => v.required && !(varValues[v.name] ?? "").trim());
    if (missingReq) {
      message.warning(`请填写必填变量「${missingReq.label || missingReq.name}」`);
      return;
    }

    const varLines = startVariables
      .filter((v) => (varValues[v.name] ?? "").trim().length > 0)
      .map((v) => `- ${v.label || v.name} (${v.name}): ${(varValues[v.name] ?? "").trim()}`);
    const composedPrompt =
      varLines.length > 0
        ? `${trimmedPrompt}\n\n【工作流输入变量】\n${varLines.join("\n")}`
        : trimmedPrompt;

    setRunning(true);
    try {
      const result = await onRun({
        workflowId: workflow.id,
        workflowName: workflow.name,
        repositoryPath: repo.path.trim(),
        repositoryName: repo.name || repo.path.trim(),
        prompt: composedPrompt,
        variables: varValues,
      });
      if (!result.ok) {
        message.error(result.error || "工作流启动失败");
        return;
      }
      message.success(`已启动工作流「${workflow.name}」`);
      onClose();
      if (result.sessionId && onOpenSessionInChat) {
        onOpenSessionInChat(result.sessionId);
      } else {
        onOpenRunsTab?.();
      }
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      open={open}
      title={
        <Space size={8}>
          <PlayCircleOutlined />
          <span>立即运行工作流{workflow ? ` · ${workflow.name}` : ""}</span>
        </Space>
      }
      width={580}
      zIndex={1250}
      onCancel={onClose}
      footer={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            loading={running}
            disabled={!workflow || repositories.length === 0}
            onClick={() => void handleSubmit()}
          >
            启动执行
          </Button>
        </Space>
      }
      destroyOnHidden
    >
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        {repositories.length === 0 ? (
          <Alert
            type="warning"
            showIcon
            message="尚未关联任何仓库，请先在工作台添加至少一个仓库后再运行工作流。"
          />
        ) : null}

        <div>
          <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
            执行目标仓库
          </Typography.Text>
          <Select
            style={{ width: "100%" }}
            value={selectedRepoPath || undefined}
            placeholder="选择执行工作流的仓库"
            options={repositories
              .filter((r) => r.path.trim())
              .map((r) => ({
                value: r.path.trim(),
                label: `${r.name || r.path} (${r.path})`,
              }))}
            onChange={(val) => setSelectedRepoPath(val)}
          />
        </div>

        {startVariables.length > 0 ? (
          <div>
            <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
              工作流起始变量
            </Typography.Text>
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
              {startVariables.map((v) => (
                <div key={v.name}>
                  <Typography.Text style={{ fontSize: 12 }}>
                    {v.label || v.name}
                    {v.required ? <span style={{ color: "#ff4d4f" }}> *</span> : null}
                  </Typography.Text>
                  {v.type === "select" && Array.isArray(v.options) && v.options.length > 0 ? (
                    <Select
                      size="small"
                      style={{ width: "100%", marginTop: 2 }}
                      value={varValues[v.name] || undefined}
                      options={v.options.map((opt) => ({ value: opt, label: opt }))}
                      onChange={(val) => setVarValues((prev) => ({ ...prev, [v.name]: val }))}
                    />
                  ) : (
                    <Input
                      size="small"
                      style={{ marginTop: 2 }}
                      value={varValues[v.name] ?? ""}
                      placeholder={v.description || `输入 ${v.name}`}
                      onChange={(e) => setVarValues((prev) => ({ ...prev, [v.name]: e.target.value }))}
                    />
                  )}
                </div>
              ))}
            </Space>
          </div>
        ) : null}

        <div>
          <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
            任务说明（将作为工作流起始输入）
          </Typography.Text>
          <Input.TextArea
            rows={4}
            value={taskPrompt}
            placeholder="描述本次要交给工作流完成的具体任务与交付目标…"
            onChange={(e) => setTaskPrompt(e.target.value)}
          />
        </div>
      </Space>
    </Modal>
  );
}
