import { memo, useMemo, useState } from "react";
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  MessageOutlined,
  PlayCircleOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import { Button, Card, Empty, Segmented, Space, Tag, Timeline, Typography } from "antd";
import type {
  EmployeeItem,
  WorkflowGraph,
  WorkflowRuntimeStepSnapshot,
  WorkflowTaskItem,
  WorkflowTemplateItem,
} from "../../types";
import { WorkflowProgressGraphCanvas } from "../WorkflowProgressGraphCanvas";

export interface WorkflowRunsPanelProps {
  workflowTasks: WorkflowTaskItem[];
  workflowTemplates: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId: Record<string, WorkflowGraph>;
  workflowRuntimeSnapshotsByTaskId: Record<string, WorkflowRuntimeStepSnapshot[]>;
  employees: EmployeeItem[];
  onOpenSessionInChat?: (sessionId: string) => void;
  onOpenWorkflowEditor?: (workflowId: string) => void;
}

type RunFilter = "all" | "active" | "completed" | "rejected";

function renderTaskStatusTag(status: WorkflowTaskItem["status"]) {
  if (status === "in_progress") {
    return (
      <Tag color="processing" icon={<SyncOutlined spin />}>
        执行中
      </Tag>
    );
  }
  if (status === "rejected") {
    return (
      <Tag color="error" icon={<CloseCircleOutlined />}>
        已驳回
      </Tag>
    );
  }
  if (status === "completed") {
    return (
      <Tag color="success" icon={<CheckCircleOutlined />}>
        已完成
      </Tag>
    );
  }
  return (
    <Tag color="default" icon={<ClockCircleOutlined />}>
      已归档
    </Tag>
  );
}

function formatRunTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

export const WorkflowRunsPanel = memo(function WorkflowRunsPanel({
  workflowTasks,
  workflowTemplates,
  workflowGraphsByWorkflowId,
  workflowRuntimeSnapshotsByTaskId,
  employees,
  onOpenSessionInChat,
  onOpenWorkflowEditor,
}: WorkflowRunsPanelProps) {
  const [filter, setFilter] = useState<RunFilter>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const templateNameById = useMemo(
    () => new Map(workflowTemplates.map((t) => [t.id, t.name])),
    [workflowTemplates],
  );

  const filteredTasks = useMemo(() => {
    const sorted = [...workflowTasks].sort((a, b) => b.updatedAt - a.updatedAt);
    if (filter === "active") {
      return sorted.filter((t) => t.status === "in_progress");
    }
    if (filter === "completed") {
      return sorted.filter((t) => t.status === "completed");
    }
    if (filter === "rejected") {
      return sorted.filter((t) => t.status === "rejected" || t.status === "archived");
    }
    return sorted;
  }, [workflowTasks, filter]);

  const activeTask = useMemo(() => {
    if (selectedTaskId) {
      const found = filteredTasks.find((t) => t.id === selectedTaskId);
      if (found) return found;
    }
    return filteredTasks[0] ?? null;
  }, [filteredTasks, selectedTaskId]);

  const activeSnapshots = activeTask ? workflowRuntimeSnapshotsByTaskId[activeTask.id] ?? [] : [];
  const latestSnapshot = activeSnapshots[activeSnapshots.length - 1] ?? null;
  const activeGraph = activeTask ? workflowGraphsByWorkflowId[activeTask.workflowId] ?? null : null;

  if (workflowTasks.length === 0) {
    return (
      <div className="workflows-workbench__panel-card" style={{ padding: 36 }}>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="暂无工作流运行记录。可在「工作流编排」中点击「运行」，或在对话中通过 @工作流名称 派发任务。"
        />
      </div>
    );
  }

  return (
    <div className="workflow-runs-panel">
      <div className="workflow-runs-panel__sidebar">
        <div className="workflow-runs-panel__filter">
          <Segmented<RunFilter>
            size="small"
            block
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: `全部 (${workflowTasks.length})` },
              {
                value: "active",
                label: `进行中 (${workflowTasks.filter((t) => t.status === "in_progress").length})`,
              },
              { value: "completed", label: "已完成" },
            ]}
          />
        </div>

        <div className="workflow-runs-panel__list">
          {filteredTasks.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选下无运行记录" />
          ) : (
            filteredTasks.map((task) => {
              const selected = activeTask?.id === task.id;
              const wfName = templateNameById.get(task.workflowId) ?? task.workflowId;
              return (
                <button
                  key={task.id}
                  type="button"
                  className={`workflow-runs-panel__item${selected ? " workflow-runs-panel__item--active" : ""}`}
                  onClick={() => setSelectedTaskId(task.id)}
                >
                  <div className="workflow-runs-panel__item-head">
                    <Typography.Text strong ellipsis style={{ fontSize: 13 }}>
                      {task.title || "未命名运行"}
                    </Typography.Text>
                    {renderTaskStatusTag(task.status)}
                  </div>
                  <div className="workflow-runs-panel__item-meta">
                    <Tag bordered={false} style={{ margin: 0, fontSize: 11 }}>
                      {wfName}
                    </Tag>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      {formatRunTime(task.updatedAt)}
                    </Typography.Text>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      <div className="workflow-runs-panel__detail">
        {activeTask ? (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Card
              size="small"
              title={
                <Space size={8} wrap>
                  <PlayCircleOutlined />
                  <span>{activeTask.title || "工作流运行详情"}</span>
                  {renderTaskStatusTag(activeTask.status)}
                </Space>
              }
              extra={
                <Space size={6}>
                  {onOpenWorkflowEditor ? (
                    <Button
                      size="small"
                      onClick={() => onOpenWorkflowEditor(activeTask.workflowId)}
                    >
                      编辑工作流
                    </Button>
                  ) : null}
                  {onOpenSessionInChat && activeTask.creator ? (
                    <Button
                      size="small"
                      type="primary"
                      icon={<MessageOutlined />}
                      onClick={() => onOpenSessionInChat(activeTask.creator)}
                    >
                      在对话中打开
                    </Button>
                  ) : null}
                </Space>
              }
            >
              <Space direction="vertical" size={6} style={{ width: "100%" }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  工作流：{templateNameById.get(activeTask.workflowId) ?? activeTask.workflowId} · 任务 ID：{activeTask.id} · 更新时间：{formatRunTime(activeTask.updatedAt)}
                </Typography.Text>
                <Typography.Paragraph
                  ellipsis={{ rows: 3, expandable: true, symbol: "展开" }}
                  style={{ marginBottom: 0, fontSize: 12.5 }}
                >
                  {activeTask.content}
                </Typography.Paragraph>
              </Space>
            </Card>

            {activeGraph ? (
              <Card size="small" title="执行路径可视化">
                <WorkflowProgressGraphCanvas
                  workflowGraph={activeGraph}
                  employees={employees}
                  activeNodeId={latestSnapshot?.toNodeId ?? null}
                  flowSourceId={latestSnapshot?.fromNodeId ?? null}
                  flowTargetId={latestSnapshot?.toNodeId ?? null}
                  height={280}
                />
              </Card>
            ) : null}

            <Card size="small" title={`阶段执行轨迹 (${activeSnapshots.length})`}>
              {activeSnapshots.length === 0 ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  暂无运行时节点快照，可点击「在对话中打开」查看完整会话流。
                </Typography.Text>
              ) : (
                <Timeline
                  items={activeSnapshots.map((snap) => ({
                    color: snap.phase === "dispatch" ? "blue" : "green",
                    children: (
                      <div>
                        <Space size={6} wrap>
                          <Typography.Text strong style={{ fontSize: 12.5 }}>
                            {snap.toNodeName || snap.toNodeId || "阶段"}
                          </Typography.Text>
                          <Tag style={{ margin: 0, fontSize: 11 }}>
                            {snap.phase === "dispatch" ? "派发执行" : "阶段决策"}
                          </Tag>
                          {snap.decision ? (
                            <Tag color={snap.decision === "pass" ? "success" : "error"} style={{ margin: 0, fontSize: 11 }}>
                              {snap.decision === "pass" ? "通过" : "驳回"}
                            </Tag>
                          ) : null}
                          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                            {formatRunTime(snap.createdAt)}
                          </Typography.Text>
                        </Space>
                        {snap.outputPreview ? (
                          <Typography.Paragraph
                            type="secondary"
                            ellipsis={{ rows: 2, expandable: true, symbol: "展开" }}
                            style={{ margin: "4px 0 0", fontSize: 12 }}
                          >
                            {snap.outputPreview}
                          </Typography.Paragraph>
                        ) : null}
                      </div>
                    ),
                  }))}
                />
              )}
            </Card>
          </Space>
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择左侧运行记录查看执行轨迹" />
        )}
      </div>
    </div>
  );
});
