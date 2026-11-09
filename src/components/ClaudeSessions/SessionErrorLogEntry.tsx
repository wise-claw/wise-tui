import { AimOutlined, DeleteOutlined, ExclamationCircleOutlined } from "@ant-design/icons";
import { App, Button, Checkbox, Modal } from "antd";
import { memo, useMemo, useState } from "react";
import { requestOpenFailedSession } from "../../constants/sessionNavigationEvents";
import { SESSION_EXECUTION_ENGINE_LABELS } from "../../constants/sessionExecutionEngine";
import {
  clearSessionExecutionErrorRecords,
  removeSessionExecutionErrorRecords,
  useSessionExecutionErrorRecords,
} from "../../stores/sessionExecutionErrorLogStore";
import "./SessionFooterEntries.css";

function formatRecordTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export interface SessionErrorLogEntryProps {
  onOpenSession?: (sessionId: string) => void;
}

/** 底栏入口：所有会话的执行报错记录；支持定位、单条与批量删除（无确认弹窗）。 */
export const SessionErrorLogEntry = memo(function SessionErrorLogEntry({
  onOpenSession,
}: SessionErrorLogEntryProps) {
  const records = useSessionExecutionErrorRecords();
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const selectedCount = useMemo(
    () => records.reduce((count, record) => count + (selectedIds.has(record.id) ? 1 : 0), 0),
    [records, selectedIds],
  );

  const openSession = (sessionId: string) => {
    setOpen(false);
    if (onOpenSession) {
      onOpenSession(sessionId);
      return;
    }
    requestOpenFailedSession(sessionId);
  };

  const removeRecords = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    removeSessionExecutionErrorRecords(ids);
    setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
    message.success(`已删除 ${ids.length} 条报错记录`);
  };

  const toggleSelected = (id: string, checked: boolean) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  // 没有带消息的报错记录时，底部入口整体隐藏。
  if (records.length === 0) return null;

  return (
    <>
      <button
        type="button"
        className="app-engine-status__entry app-engine-status__entry--danger"
        title={`会话执行报错（${records.length}）`}
        aria-label={`会话执行报错 ${records.length} 条`}
        onClick={() => {
          setSelectedIds(new Set());
          setOpen(true);
        }}
      >
        <ExclamationCircleOutlined />
        <span className="app-engine-status__entry-count">
          {records.length > 99 ? "99+" : records.length}
        </span>
      </button>
      <Modal
        open={open}
        title={`会话执行报错记录 · ${records.length}`}
        width={760}
        footer={null}
        destroyOnHidden
        onCancel={() => setOpen(false)}
      >
        <div className="app-session-error-log__toolbar">
          <Checkbox
            checked={selectedCount === records.length}
            indeterminate={selectedCount > 0 && selectedCount < records.length}
            onChange={(event) =>
              setSelectedIds(event.target.checked ? new Set(records.map((record) => record.id)) : new Set())
            }
          >
            全选
          </Checkbox>
          <span className="app-session-error-log__count">{records.length} 条记录</span>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={selectedCount === 0}
            onClick={() =>
              removeRecords(records.filter((record) => selectedIds.has(record.id)).map((record) => record.id))
            }
          >
            删除选中（{selectedCount}）
          </Button>
          <Button
            size="small"
            onClick={() => {
              clearSessionExecutionErrorRecords();
              setSelectedIds(new Set());
              message.success("已清空报错记录");
            }}
          >
            全部删除
          </Button>
        </div>
        <div className="app-session-error-log__list">
          {records.map((record) => (
            <div
              key={record.id}
              className={`app-session-error-log__row${
                selectedIds.has(record.id) ? " app-session-error-log__row--selected" : ""
              }`}
            >
              <Checkbox
                className="app-session-error-log__checkbox"
                checked={selectedIds.has(record.id)}
                onChange={(event) => toggleSelected(record.id, event.target.checked)}
              />
              <button
                type="button"
                className="app-session-error-log__main"
                title="定位到对应会话"
                onClick={() => openSession(record.sessionId)}
              >
                <span className="app-session-error-log__title">{record.sessionTitle}</span>
                <span className="app-session-error-log__meta">
                  <span>{record.repositoryName || record.repositoryPath || "未绑定仓库"}</span>
                  <span>{SESSION_EXECUTION_ENGINE_LABELS[record.engine]?.title ?? record.engine}</span>
                  <span>{formatRecordTime(record.occurredAt)}</span>
                  <span>{record.messageCount} 条消息</span>
                </span>
                <span className="app-session-error-log__error">{record.errorText}</span>
              </button>
              <span className="app-session-error-log__actions">
                <Button
                  type="text"
                  size="small"
                  icon={<AimOutlined />}
                  title="定位到会话"
                  aria-label="定位到会话"
                  onClick={() => openSession(record.sessionId)}
                />
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  title="删除该记录（不会删除会话）"
                  aria-label="删除该报错记录"
                  onClick={() => removeRecords([record.id])}
                />
              </span>
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
});
