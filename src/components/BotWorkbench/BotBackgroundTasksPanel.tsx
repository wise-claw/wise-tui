import { memo, useMemo, useState } from "react";
import { Button, Empty, Segmented, Space, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import type { BotBackgroundTask } from "../../types/collaboration";
import { BotBackgroundTaskCard } from "./BotBackgroundTaskCard";

export interface BotBackgroundTasksPanelProps {
  tasks: BotBackgroundTask[];
  activeThreadId: string | null;
  onDispatchNew: () => void;
  onRefresh: () => void;
  onInjectFollowup?: (prompt: string) => void;
}

export const BotBackgroundTasksPanel = memo(function BotBackgroundTasksPanel({
  tasks,
  activeThreadId,
  onDispatchNew,
  onRefresh,
  onInjectFollowup,
}: BotBackgroundTasksPanelProps) {
  const [scope, setScope] = useState<"thread" | "all">("all");

  const filtered = useMemo(() => {
    if (scope === "thread" && activeThreadId) {
      return tasks.filter((t) => t.parentThreadId === activeThreadId);
    }
    return tasks;
  }, [activeThreadId, scope, tasks]);

  const runningCount = filtered.filter((t) => t.status === "queued" || t.status === "running").length;

  return (
    <div className="bot-inspector-section">
      <div className="bot-inspector-toolbar" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <Space size={6}>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={onDispatchNew}>
            派发后台任务
          </Button>
          <Button size="small" icon={<ReloadOutlined />} onClick={onRefresh} />
        </Space>
        {activeThreadId ? (
          <Segmented
            size="small"
            value={scope}
            onChange={(v) => setScope(v as "thread" | "all")}
            options={[
              { value: "all", label: `全部 (${tasks.length})` },
              {
                value: "thread",
                label: `当前线程 (${tasks.filter((t) => t.parentThreadId === activeThreadId).length})`,
              },
            ]}
          />
        ) : null}
      </div>

      <Typography.Text type="secondary" style={{ display: "block", fontSize: 12, marginBottom: 10 }}>
        {runningCount > 0
          ? `当前有 ${runningCount} 项后台任务正在异步推进，完成后成果会自动回传至对话。`
          : "可将多引擎任务（Claude Code / Codex / Gemini / Antigravity）或搭档任务派发到后台异步执行。"}
      </Typography.Text>

      {filtered.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无后台任务记录">
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={onDispatchNew}>
            安排第一项后台任务
          </Button>
        </Empty>
      ) : (
        <div className="bot-bg-panel-list">
          {filtered.map((task) => (
            <BotBackgroundTaskCard
              key={task.id}
              task={task}
              onChanged={onRefresh}
              onInjectFollowup={onInjectFollowup}
            />
          ))}
        </div>
      )}
    </div>
  );
});
