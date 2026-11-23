import { memo, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { App as AntApp, Button, Input, Popover, Space, Tag, Tooltip, Typography } from "antd";
import {
  CheckCircleFilled,
  CloseCircleOutlined,
  CopyOutlined,
  DownOutlined,
  FileTextOutlined,
  RightOutlined,
  SendOutlined,
  StopOutlined,
  SyncOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { BotBackgroundTask } from "../../types/collaboration";
import { formatCollabError } from "../../services/collaboration/errors";
import {
  cancelBotBackgroundTask,
  steerBotBackgroundTask,
} from "../../services/collaboration/botWorkbench";
import { openCollabRequirementDetail } from "../../stores/collabUiStore";
import {
  buildBotDeliverableFollowupPrompt,
  engineDisplayBadge,
  formatBgTaskElapsed,
} from "./botWorkbenchHelpers";
import { BotAvatar } from "./BotAvatar";

export interface BotBackgroundTaskCardProps {
  task: BotBackgroundTask;
  compact?: boolean;
  onChanged?: () => void;
  onInjectFollowup?: (prompt: string) => void;
  onCiteFile?: (filePath: string) => void;
}

export const BotBackgroundTaskCard = memo(function BotBackgroundTaskCard({
  task,
  compact = false,
  onChanged,
  onInjectFollowup,
  onCiteFile,
}: BotBackgroundTaskCardProps) {
  const { message } = AntApp.useApp();
  const [expanded, setExpanded] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [busyAction, setBusyAction] = useState<"cancel" | "steer" | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const engine = engineDisplayBadge(task.engineId);
  const isRunning = task.status === "queued" || task.status === "running";
  const isCompleted = task.status === "completed";
  const isFailed = task.status === "failed";

  useEffect(() => {
    if (!isRunning) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const elapsed = formatBgTaskElapsed(task.createdAt, task.updatedAt, task.status, nowTick);

  const handleCancel = async () => {
    setBusyAction("cancel");
    try {
      await cancelBotBackgroundTask(task.id);
      message.info(`已停止后台任务「${task.title}」`);
      onChanged?.();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteer = async () => {
    if (!steerText.trim()) return;
    setBusyAction("steer");
    try {
      await steerBotBackgroundTask(task.id, steerText.trim());
      message.success(`已向「${task.title}」发送方向调整并重新派发`);
      setSteerText("");
      setSteerOpen(false);
      onChanged?.();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(task.resultMarkdown || task.summary || "");
      message.success("已复制后台任务成果");
    } catch {
      message.error("复制失败");
    }
  };

  const steerPopoverContent = (
    <div className="bot-bg-steer-popover">
      <Typography.Text strong style={{ fontSize: 12 }}>
        自然语言纠偏 / 追加要求
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        不会丢失原任务背景，立即按最新方向重跑后台任务。
      </Typography.Text>
      <Input.TextArea
        rows={3}
        placeholder="例如：重点核对定价表和 FAQ，忽略旧版归档文档…（⌘/Ctrl + Enter 确认）"
        value={steerText}
        onChange={(e) => setSteerText(e.target.value)}
        autoFocus
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            if (steerText.trim() && busyAction !== "steer") {
              void handleSteer();
            }
          }
        }}
      />
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
        <Button size="small" onClick={() => setSteerOpen(false)}>
          取消
        </Button>
        <Button
          size="small"
          type="primary"
          loading={busyAction === "steer"}
          disabled={!steerText.trim()}
          onClick={() => void handleSteer()}
        >
          确认调整
        </Button>
      </div>
    </div>
  );

  // Ekko Studio compact live line for in-flight background tasks inside the conversation stream
  if (isRunning && compact) {
    return (
      <div className="bot-bg-live-line" role="status">
        <span className="bot-bg-live-line__dot" style={{ background: engine.color }} aria-hidden />
        <span className="bot-bg-live-line__text">
          <strong>{engine.label}</strong>
          {task.workerAgentName ? `（${task.workerAgentName}）` : ""}
          {task.status === "queued" ? " 正在排队启动：" : " 仍在后台处理："}
          <span>{task.title}</span>
        </span>
        <span className="bot-bg-live-line__elapsed">{elapsed}</span>
        <Space size={2} className="bot-bg-live-line__actions">
          <Popover
            trigger="click"
            open={steerOpen}
            onOpenChange={setSteerOpen}
            content={steerPopoverContent}
          >
            <Button size="small" type="text" icon={<ThunderboltOutlined />}>
              调整方向
            </Button>
          </Popover>
          <Tooltip title="停止该后台任务">
            <Button
              size="small"
              type="text"
              danger
              loading={busyAction === "cancel"}
              icon={<StopOutlined />}
              onClick={() => void handleCancel()}
            />
          </Tooltip>
        </Space>
      </div>
    );
  }

  return (
    <article
      className={`bot-deliverable-card bot-deliverable-card--${task.status}`}
      aria-label={`后台任务 ${task.title}`}
    >
      <div
        className="bot-deliverable-card__header"
        role="button"
        tabIndex={0}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
      >
        <div className="bot-deliverable-card__avatar">
          <BotAvatar style="pixel" color={engine.color} size={36} />
        </div>

        <div className="bot-deliverable-card__main">
          <div className="bot-deliverable-card__meta">
            <span>
              {isCompleted
                ? `成果已回传 · ${engine.label}`
                : isRunning
                  ? `后台执行中 · ${engine.label}`
                  : isFailed
                    ? `后台执行异常 · ${engine.label}`
                    : `已停止 · ${engine.label}`}
            </span>
            {task.workerAgentName ? (
              <span className="bot-deliverable-card__worker">· {task.workerAgentName}</span>
            ) : null}
            <span className="bot-deliverable-card__elapsed">{elapsed}</span>
          </div>
          <div className="bot-deliverable-card__title">{task.title}</div>
          <div className="bot-deliverable-card__summary">
            {task.summary ||
              (isRunning
                ? "正在后台异步执行，你可以继续交代其他事情，完成后成果会自动回传到这里。"
                : "点击展开查看完整回传内容。")}
          </div>
        </div>

        <div className="bot-deliverable-card__right" onClick={(e) => e.stopPropagation()}>
          {isCompleted ? (
            <span className="bot-deliverable-badge bot-deliverable-badge--done">
              <CheckCircleFilled />
              <span>已完成</span>
            </span>
          ) : isRunning ? (
            <span className="bot-deliverable-badge bot-deliverable-badge--running">
              <SyncOutlined spin />
              <span>{task.status === "queued" ? "排队中" : "运行中"}</span>
            </span>
          ) : isFailed ? (
            <span className="bot-deliverable-badge bot-deliverable-badge--failed">
              <CloseCircleOutlined />
              <span>未完成</span>
            </span>
          ) : (
            <Tag>已取消</Tag>
          )}

          <button
            type="button"
            className="bot-deliverable-card__expand-btn"
            aria-label={expanded ? "收起成果详情" : "展开成果详情"}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <DownOutlined /> : <RightOutlined />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="bot-deliverable-card__body">
          {task.deliverableFiles.length > 0 && (
            <div className="bot-deliverable-card__files">
              {task.deliverableFiles.map((file) => (
                <Tooltip key={file} title={onCiteFile ? "点击引用该文件到输入框" : file}>
                  <Tag
                    icon={<FileTextOutlined />}
                    style={onCiteFile ? { cursor: "pointer" } : undefined}
                    onClick={onCiteFile ? () => onCiteFile(file) : undefined}
                  >
                    {file}
                  </Tag>
                </Tooltip>
              ))}
            </div>
          )}

          <div className="bot-deliverable-card__content">
            {task.resultMarkdown ? (
              <div className="bot-deliverable-markdown">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{task.resultMarkdown}</ReactMarkdown>
              </div>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                任务指令：{task.prompt}
              </Typography.Text>
            )}
          </div>

          <div className="bot-deliverable-card__footer">
            <Space size={6} wrap>
              {isCompleted && onInjectFollowup && (
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<SendOutlined />}
                  onClick={() => onInjectFollowup(buildBotDeliverableFollowupPrompt(task))}
                >
                  带回主对话继续推进
                </Button>
              )}
              {task.resultMarkdown && (
                <Button size="small" icon={<CopyOutlined />} onClick={() => void handleCopy()}>
                  复制成果
                </Button>
              )}
              <Popover
                trigger="click"
                open={steerOpen}
                onOpenChange={setSteerOpen}
                content={steerPopoverContent}
              >
                <Button size="small" icon={<ThunderboltOutlined />}>
                  {isRunning ? "调整方向" : "纠偏重跑"}
                </Button>
              </Popover>
              {isRunning && (
                <Button
                  size="small"
                  danger
                  icon={<StopOutlined />}
                  loading={busyAction === "cancel"}
                  onClick={() => void handleCancel()}
                >
                  停止任务
                </Button>
              )}
              {task.childRequirementId && (
                <Button
                  size="small"
                  type="link"
                  onClick={() => openCollabRequirementDetail(task.childRequirementId!)}
                >
                  查看执行追踪
                </Button>
              )}
            </Space>
          </div>
        </div>
      )}
    </article>
  );
});
