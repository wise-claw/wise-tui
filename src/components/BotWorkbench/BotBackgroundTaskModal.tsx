import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Input, Modal, Select, Space, Tag, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, ThunderboltOutlined } from "@ant-design/icons";
import type { Repository } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import { formatCollabError } from "../../services/collaboration/errors";
import { dispatchBotBackgroundTask } from "../../services/collaboration/botWorkbench";
import { engineDisplayBadge } from "./botWorkbenchHelpers";

interface DraftBgTask {
  key: string;
  title: string;
  prompt: string;
  workerAgentId: string;
  engineId: string;
}

export interface BotBackgroundTaskModalProps {
  open: boolean;
  parentAgentId: string;
  parentAgentName: string;
  parentThreadId: string | null;
  defaultEngineId: string;
  boundRepositoryId: number | null;
  repositories: Repository[];
  availableEngines: string[];
  partnerAgents: CollabAgentSummary[];
  onClose: () => void;
  onDispatched: (count: number) => void;
}

let draftSeq = 0;
function deriveBgTaskTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "后台任务";
  const cleaned = firstLine.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  return cleaned.length > 24 ? `${cleaned.slice(0, 24)}…` : cleaned;
}

function makeDraft(workerAgentId: string, engineId: string, partial?: Partial<DraftBgTask>): DraftBgTask {
  return {
    key: `bg-draft-${++draftSeq}`,
    title: partial?.title ?? "",
    prompt: partial?.prompt ?? "",
    workerAgentId: partial?.workerAgentId ?? workerAgentId,
    engineId: partial?.engineId ?? engineId,
  };
}

export function BotBackgroundTaskModal({
  open,
  parentAgentId,
  parentAgentName,
  parentThreadId,
  defaultEngineId,
  boundRepositoryId,
  repositories,
  availableEngines,
  partnerAgents,
  onClose,
  onDispatched,
}: BotBackgroundTaskModalProps) {
  const { message } = AntApp.useApp();
  const [tasks, setTasks] = useState<DraftBgTask[]>([]);
  const [repositoryId, setRepositoryId] = useState<number | null>(boundRepositoryId);
  const [submitting, setSubmitting] = useState(false);

  const engineOptions = (availableEngines.length > 0 ? availableEngines : ["claude"]).map((id) => ({
    value: id,
    label: engineDisplayBadge(id).label,
  }));

  const workerOptions = [
    { value: parentAgentId, label: `${parentAgentName}（当前 Bot）` },
    ...partnerAgents
      .filter((a) => a.id !== parentAgentId && a.status === "enabled" && a.scope === "global")
      .map((a) => ({
        value: a.id,
        label: `${a.name}（搭档 Bot）`,
      })),
  ];

  useEffect(() => {
    if (!open) return;
    setRepositoryId(boundRepositoryId);
    setTasks([makeDraft(parentAgentId, defaultEngineId || "claude")]);
  }, [open, parentAgentId, defaultEngineId, boundRepositoryId]);

  const updateRow = (key: string, patch: Partial<DraftBgTask>) => {
    setTasks((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const applyDualEnginePreset = () => {
    const firstEngine = availableEngines.includes("codex-rpc") ? "codex-rpc" : availableEngines[0] ?? "claude";
    const secondEngine = availableEngines.includes("claude") ? "claude" : availableEngines[1] ?? firstEngine;
    setTasks([
      makeDraft(parentAgentId, firstEngine, {
        title: "整理发布清单与变更项",
        prompt: "梳理当前工作区或关联项目的变更内容、版本号与关键事项，输出清晰的中文发布检查清单。",
      }),
      makeDraft(parentAgentId, secondEngine, {
        title: "评审发布文档与一致性",
        prompt: "逐项检查 README、CHANGELOG 及说明文档，标注不一致或遗漏风险，给出逐条修订建议。",
      }),
    ]);
  };

  const applyResearchPreset = () => {
    const firstEngine = availableEngines[0] ?? "claude";
    const secondEngine = availableEngines[1] ?? firstEngine;
    setTasks([
      makeDraft(parentAgentId, firstEngine, {
        title: "搜集核心事实与竞品对比",
        prompt: "围绕当前主题整理核心事实、关键能力对比矩阵与证据来源，保存到工作区。",
      }),
      makeDraft(parentAgentId, secondEngine, {
        title: "识别盲区与风险核查",
        prompt: "从反方和边界条件视角审视当前方案，列出潜在风险、待求证项与缓解建议。",
      }),
    ]);
  };

  const validTasks = tasks.filter((t) => t.prompt.trim());

  const handleSubmit = async () => {
    if (validTasks.length === 0) {
      message.warning("请至少填写一项后台任务指令");
      return;
    }
    setSubmitting(true);
    try {
      await Promise.all(
        validTasks.map((t) =>
          dispatchBotBackgroundTask({
            parentAgentId,
            parentThreadId,
            title: t.title.trim() || deriveBgTaskTitle(t.prompt),
            prompt: t.prompt.trim(),
            workerAgentId: t.workerAgentId,
            engineId: t.engineId,
            repositoryId,
          }),
        ),
      );
      message.success(`已在后台并行安排 ${validTasks.length} 项任务，完成后成果将自动回传到对话`);
      onDispatched(validTasks.length);
      onClose();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      width={760}
      open={open}
      onCancel={onClose}
      title="派发后台并行任务"
      okText={`立即后台派发（${validTasks.length} 项）`}
      cancelText="取消"
      confirmLoading={submitting}
      okButtonProps={{ disabled: validTasks.length === 0 }}
      onOk={() => void handleSubmit()}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="可同时将多项子任务交给不同引擎或搭档 Bot 并行执行；期间主对话可继续交谈，成果完成后自动回传。按 ⌘/Ctrl + Enter 可直接派发。"
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 12,
        }}
      >
        <Space size={6} wrap>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            快捷并行模板：
          </Typography.Text>
          <Tag
            color="blue"
            icon={<ThunderboltOutlined />}
            style={{ cursor: "pointer" }}
            onClick={applyDualEnginePreset}
          >
            发布清单 + 文档评审（双并行）
          </Tag>
          <Tag
            color="purple"
            icon={<ThunderboltOutlined />}
            style={{ cursor: "pointer" }}
            onClick={applyResearchPreset}
          >
            调研矩阵 + 风险核查（双并行）
          </Tag>
        </Space>

        <Select
          size="small"
          allowClear
          style={{ minWidth: 200 }}
          placeholder="可选：附加本地项目上下文"
          value={repositoryId ?? undefined}
          onChange={(val) => setRepositoryId(val ?? null)}
          options={repositories.map((repo) => ({
            value: repo.id,
            label: `项目 · ${repo.name}`,
          }))}
        />
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: "52vh", overflowY: "auto" }}>
        {tasks.map((row, idx) => (
          <div
            key={row.key}
            style={{
              border: "1px solid var(--ant-color-border-secondary)",
              borderRadius: 10,
              padding: 10,
              background: "var(--wise-surface-recessed, rgba(0,0,0,0.015))",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Space size={6} wrap style={{ flex: 1 }}>
                <Tag color="default">后台任务 #{idx + 1}</Tag>
                <Select
                  size="small"
                  style={{ width: 136 }}
                  value={row.engineId}
                  onChange={(v) => updateRow(row.key, { engineId: v })}
                  options={engineOptions}
                />
                <Select
                  size="small"
                  style={{ minWidth: 168 }}
                  value={row.workerAgentId}
                  onChange={(v) => updateRow(row.key, { workerAgentId: v })}
                  options={workerOptions}
                />
              </Space>
              {tasks.length > 1 && (
                <Button
                  size="small"
                  type="text"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => setTasks((prev) => prev.filter((item) => item.key !== row.key))}
                />
              )}
            </div>

            <Input
              size="small"
              maxLength={100}
              placeholder="任务标题（可选，留空将自动从指令首行提取）"
              value={row.title}
              onChange={(e) => updateRow(row.key, { title: e.target.value })}
            />
            <Input.TextArea
              rows={2}
              autoFocus={idx === 0}
              placeholder="具体执行要求与期望交付格式…（⌘/Ctrl + Enter 快速派发）"
              value={row.prompt}
              onChange={(e) => updateRow(row.key, { prompt: e.target.value })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (validTasks.length > 0 && !submitting) {
                    void handleSubmit();
                  }
                }
              }}
            />
          </div>
        ))}
      </div>

      <div style={{ marginTop: 10 }}>
        <Button
          size="small"
          type="dashed"
          block
          icon={<PlusOutlined />}
          disabled={tasks.length >= 6}
          onClick={() =>
            setTasks((prev) => [...prev, makeDraft(parentAgentId, defaultEngineId || "claude")])
          }
        >
          再添加一项并行后台任务
        </Button>
      </div>
    </Modal>
  );
}
