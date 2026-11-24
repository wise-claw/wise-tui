import { SendOutlined } from "@ant-design/icons";
import { Button, Tag } from "antd";
import type { ClaudeSession } from "../../types";
import type { WorkspaceRequirementItem } from "../../types/workspaceRequirements";
import { SESSION_EXECUTION_ENGINE_LABELS } from "../../constants/sessionExecutionEngine";
import { openWorkspaceRequirementExecutionSession } from "../../stores/workspaceMemoPanelStore";
import {
  isRequirementExecutionActive,
  REQUIREMENT_EXECUTION_LABELS,
  requirementExecutionSessions,
  requirementExecutionState,
  type RequirementExecutionState,
} from "../../utils/workspaceRequirementExecution";
import { RequirementExecutionTimeline } from "./RequirementExecutionTimeline";

export function RequirementExecutionBadge({ state }: { state: RequirementExecutionState }) {
  const color = isRequirementExecutionActive(state)
    ? "processing"
    : state === "error"
      ? "error"
      : state === "cancelled"
        ? "warning"
        : "default";
  return (
    <Tag color={color} className="app-requirement-execution-badge">
      {REQUIREMENT_EXECUTION_LABELS[state]}
    </Tag>
  );
}

export function RequirementExecutionHistory({
  item,
  sessions,
  busy,
  onDispatch,
  onAccept,
  onReject,
}: {
  item: WorkspaceRequirementItem;
  sessions: readonly ClaudeSession[];
  busy: boolean;
  onDispatch: () => void;
  onAccept: () => void;
  onReject: () => void;
}) {
  const history = requirementExecutionSessions(item, sessions);
  const state = requirementExecutionState(item, sessions);
  const active = isRequirementExecutionActive(state);
  const isUntouched = history.length === 0 && item.status !== "verifying";

  if (isUntouched) {
    return (
      <section
        className="app-requirement-execution-history app-requirement-execution-history--compact"
        aria-label="执行与验收"
      >
        <div className="app-requirement-execution-history__compact-info">
          <div className="app-requirement-execution-history__header">
            <strong>执行与验收</strong>
            <RequirementExecutionBadge state={state} />
          </div>
          <span className="app-requirement-execution-history__hint">
            {item.status === "done"
              ? "需求已完成，无关联执行会话"
              : item.lastDispatchedAt == null
                ? "派发后在独立会话中执行，不占用当前主对话"
                : "已派发，等待关联执行会话"}
          </span>
        </div>
        <div className="app-requirement-execution-history__actions">
          {item.status !== "done" ? (
            <Button
              type="primary"
              icon={<SendOutlined />}
              disabled={active || busy}
              loading={busy}
              onClick={onDispatch}
            >
              派发执行
            </Button>
          ) : (
            <Tag color="success">需求已验收完成</Tag>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="app-requirement-execution-history" aria-label="执行与验收">
      <div className="app-requirement-execution-history__top">
        <div className="app-requirement-execution-history__header">
          <strong>执行与验收</strong>
          <RequirementExecutionBadge state={state} />
          <span className="app-requirement-execution-history__meta">{history.length} 个会话</span>
        </div>
        <div className="app-requirement-execution-history__actions">
          {item.status !== "done" && (
            <Button
              type={item.status === "verifying" ? "default" : "primary"}
              size="small"
              icon={history.length ? undefined : <SendOutlined />}
              disabled={active || busy}
              loading={busy}
              onClick={onDispatch}
            >
              {history.length ? "重新执行" : "派发执行"}
            </Button>
          )}
          {item.status === "verifying" && (
            <>
              <Button size="small" disabled={active || busy || history.length === 0} onClick={onReject}>
                验收失败，继续修改
              </Button>
              <Button type="primary" size="small" disabled={active || busy} onClick={onAccept}>
                确认验收完成
              </Button>
            </>
          )}
          {item.status === "done" && <Tag color="success">需求已验收完成</Tag>}
        </div>
      </div>

      {history.length > 0 ? (
        <ol className="app-requirement-execution-history__list">
          {[...history].reverse().map((row) => (
            <li key={row.sessionId}>
              <span className="app-requirement-execution-history__session-label">
                会话 {row.ordinal}
                {row.ordinal === history.length ? "（最近）" : ""}
              </span>
              <RequirementExecutionBadge state={row.state} />
              <span className="app-requirement-execution-history__hint">
                {row.session?.executionEngine
                  ? SESSION_EXECUTION_ENGINE_LABELS[row.session.executionEngine].short
                  : ""}
                {!row.session ? "会话未加载或已移除，打开会话尝试恢复" : ""}
              </span>
              <Button size="small" onClick={() => openWorkspaceRequirementExecutionSession(row.sessionId)}>
                {isRequirementExecutionActive(row.state) ? "查看运行" : "查看会话"}
              </Button>
            </li>
          ))}
        </ol>
      ) : null}

      <RequirementExecutionTimeline key={item.id} requirementId={item.id} />
    </section>
  );
}
