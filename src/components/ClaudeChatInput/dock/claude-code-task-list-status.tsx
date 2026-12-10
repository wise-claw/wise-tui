import { memo, useEffect, useMemo, useState } from "react";
import { Button } from "antd";
import { CloseOutlined } from "@ant-design/icons";
import type { TodoItem } from "../../../types";
import {
  buildTaskListDisplayModel,
  formatTaskListOverflowLabel,
  type TaskListTreeRow,
} from "../../../utils/claudeCodeTaskListDisplay";
import { isMainThreadCongested } from "../../../stores/mainThreadCongestionStore";

export interface ClaudeCodeTaskListStatusProps {
  items: TodoItem[];
  sessionStartedAt?: number;
  estimatedTokens?: number | null;
  variant?: "composer" | "messages";
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onToggleItem?: (id: string) => void;
  onClose?: () => void;
}

function TaskTreeStatusIcon({ status }: { status: TaskListTreeRow["status"] }) {
  if (status === "completed") {
    return (
      <span className="app-cc-task-list__icon app-cc-task-list__icon--done" aria-hidden>
        ✓
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span className="app-cc-task-list__icon app-cc-task-list__icon--active" aria-hidden>
        ■
      </span>
    );
  }
  return <span className="app-cc-task-list__icon app-cc-task-list__icon--pending" aria-hidden />;
}

export const ClaudeCodeTaskListStatus = memo(function ClaudeCodeTaskListStatus({
  items,
  sessionStartedAt,
  estimatedTokens,
  variant = "composer",
  collapsed: collapsedProp,
  onCollapsedChange,
  onToggleItem,
  onClose,
}: ClaudeCodeTaskListStatusProps) {
  const [collapsedInternal, setCollapsedInternal] = useState(false);
  const collapsed = collapsedProp ?? collapsedInternal;
  const setCollapsed = onCollapsedChange ?? setCollapsedInternal;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const needsLiveDurationTick = Boolean(
    sessionStartedAt && items.length > 0 && items.some((item) => item.status !== "completed"),
  );

  useEffect(() => {
    if (!needsLiveDurationTick) return;
    // 仅在存在进行中/待办任务且需要展示耗时时刷新，并在后台标签页暂停 interval。
    let timer: number | undefined;
    const tick = () => {
      if (isMainThreadCongested()) return;
      setNowMs(Date.now());
    };
    const start = () => {
      if (timer !== undefined) return;
      tick();
      timer = window.setInterval(tick, 2000);
    };
    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") start();
      else stop();
    };
    if (document.visibilityState !== "visible") {
      stop();
    } else {
      start();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [needsLiveDurationTick]);

  const model = useMemo(
    () =>
      buildTaskListDisplayModel(items, {
        sessionStartedAt,
        estimatedTokens,
        maxVisibleRows: 5,
        compact: collapsed,
        nowMs,
      }),
    [collapsed, estimatedTokens, items, nowMs, sessionStartedAt],
  );

  const completedCount = useMemo(
    () => items.filter((item) => item.status === "completed").length,
    [items],
  );
  const progressPercent = items.length > 0 ? Math.round((completedCount / items.length) * 100) : 0;

  if (!model) return null;

  const metaParts = [
    model.progressLabel,
    model.metaDuration,
    model.metaTokens ? `↑ ${model.metaTokens}` : null,
  ].filter(Boolean);
  const overflowLabel = formatTaskListOverflowLabel(model.hiddenCompletedCount);

  return (
    <div
      className={[
        "app-cc-task-list",
        variant === "messages" ? "app-cc-task-list--messages" : "app-cc-task-list--composer",
        collapsed ? "app-cc-task-list--collapsed" : "app-cc-task-list--expanded",
      ]
        .filter(Boolean)
        .join(" ")}
      role="status"
      aria-live="polite"
      aria-label="Claude Code 任务列表"
    >
      <div className="app-cc-task-list__head">
        <button
          type="button"
          className="app-cc-task-list__head-main"
          onClick={() => setCollapsed(!collapsed)}
          aria-expanded={!collapsed}
        >
          <span className="app-cc-task-list__head-prefix" aria-hidden>
            *
          </span>
          <span className="app-cc-task-list__head-title" title={model.headerTitle}>
            {model.headerTitle}
          </span>
          {metaParts.length > 0 ? (
            <span className="app-cc-task-list__head-meta">({metaParts.join(" · ")})</span>
          ) : null}
          <span className="app-cc-task-list__head-chevron" aria-hidden>
            {collapsed ? "▼" : "▲"}
          </span>
        </button>
        {onClose ? (
          <Button
            type="text"
            size="small"
            title="关闭任务列表"
            aria-label="关闭任务列表"
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
            className="app-cc-task-list__close"
            icon={<CloseOutlined />}
          />
        ) : null}
      </div>
      {items.length > 0 ? (
        <div
          className="app-cc-task-list__progress-track"
          role="progressbar"
          aria-label="步骤完成进度"
          aria-valuenow={progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`app-cc-task-list__progress-fill${
              progressPercent >= 100 ? " app-cc-task-list__progress-fill--done" : ""
            }`}
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      ) : null}

      {model.rows.length > 0 || overflowLabel ? (
        <div className="app-cc-task-list__tree">
          {model.rows.map((row) => (
            <div key={row.id} className={`app-cc-task-list__row app-cc-task-list__row--${row.status}`}>
              <span className="app-cc-task-list__branch" aria-hidden>
                |_
              </span>
              {onToggleItem ? (
                <button title={`切换任务完成状态：${row.content}`} type="button" className="app-cc-task-list__row-btn" onClick={() => onToggleItem(row.id)}>
                  <TaskTreeStatusIcon status={row.status} />
                  <span className="app-cc-task-list__row-text" title={row.content}>
                    {row.content}
                  </span>
                </button>
              ) : (
                <div className="app-cc-task-list__row-body">
                  <TaskTreeStatusIcon status={row.status} />
                  <span className="app-cc-task-list__row-text" title={row.content}>
                    {row.content}
                  </span>
                </div>
              )}
            </div>
          ))}
          {overflowLabel ? <div className="app-cc-task-list__overflow">{overflowLabel}</div> : null}
        </div>
      ) : null}
    </div>
  );
});
