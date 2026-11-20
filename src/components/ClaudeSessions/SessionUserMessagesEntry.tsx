import { EditOutlined, MessageOutlined, PlayCircleOutlined } from "@ant-design/icons";
import { Button, Empty, Popover } from "antd";
import { memo, useMemo, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClaudeSessionLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import type { ClaudeMessage, ClaudeSession } from "../../types";
import {
  isDisplayNoiseUserMessageText,
  isToolOnlyUserMessage,
  userMessagePlainTextForDisplay,
} from "../../utils/claudeChatMessageDisplay";
import { insertSessionUserQuestionIntoComposer } from "../../utils/sessionUserQuestionComposer";
import { CopyFeedbackIcon } from "../shared/CopyFeedbackIcon";
import { formatShortQuestionTime } from "./claudeChatHelpers";
import type { SessionUserQuestionRow } from "./ClaudeChatSessionFeatureShared";
import "./SessionFooterEntries.css";

function collectUserMessageRows(messages: readonly ClaudeMessage[]): SessionUserQuestionRow[] {
  const rows: SessionUserQuestionRow[] = [];
  for (const message of messages) {
    if (message.role !== "user" || isToolOnlyUserMessage(message)) continue;
    const text = userMessagePlainTextForDisplay(message).trim();
    if (!text || isDisplayNoiseUserMessageText(text)) continue;
    rows.push({ id: message.id, text, timestamp: message.timestamp });
  }
  rows.sort((a, b) => b.timestamp - a.timestamp);
  return rows;
}

function MessageCopyButton({ text }: { text: string }) {
  const { copied, copy } = useCopyToClipboard();
  return (
    <Button
      type="text"
      size="small"
      className="app-session-footer-entry__row-action"
      icon={<CopyFeedbackIcon copied={copied} />}
      title={copied ? "已复制" : "复制"}
      aria-label={copied ? "已复制" : "复制消息"}
      onClick={(event) => {
        event.stopPropagation();
        void copy(text);
      }}
    />
  );
}

export interface SessionUserMessagesEntryProps {
  session: ClaudeSession;
  onScrollToMessage: (messageId: number) => void;
  onReplayMessage?: (prompt: string) => void;
}

/** 底栏入口：本会话「我发送的消息」紧凑列表 + 单条通用操作。 */
export const SessionUserMessagesEntry = memo(function SessionUserMessagesEntry({
  session,
  onScrollToMessage,
  onReplayMessage,
}: SessionUserMessagesEntryProps) {
  const [open, setOpen] = useState(false);
  // 壳层传入的是 structural session，running 期消息条数冻结；仅在弹窗打开时订阅 live 快照以展示最新已发消息。
  const liveSession = useClaudeSessionLiveSnapshot(session.id, open);
  const effectiveSession = liveSession ?? session;
  const rows = useMemo(
    () => (open ? collectUserMessageRows(effectiveSession.messages) : []),
    [open, effectiveSession.messages],
  );

  const locate = (messageId: number) => {
    onScrollToMessage(messageId);
    setOpen(false);
  };

  return (
    <Popover
      trigger="click"
      placement="topLeft"
      open={open}
      onOpenChange={setOpen}
      title={open ? `我发送的消息 · ${rows.length}` : undefined}
      classNames={{ root: "app-session-footer-user-messages-popover" }}
      content={
        <div className="app-session-footer-user-messages__content">
          {rows.length === 0 ? (
            <div className="app-session-footer-user-messages__empty">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本会话暂无已发送消息" />
            </div>
          ) : (
            rows.map((row) => (
              <div key={row.id} className="app-session-footer-user-messages__row">
                <button
                  type="button"
                  className="app-session-footer-user-messages__item"
                  title={row.text}
                  onClick={() => locate(row.id)}
                >
                  <span className="app-session-footer-user-messages__item-text">{row.text}</span>
                  <span className="app-session-footer-user-messages__item-time">
                    {formatShortQuestionTime(row.timestamp)}
                  </span>
                </button>
                <span className="app-session-footer-user-messages__item-actions">
                  <Button
                    type="text"
                    size="small"
                    className="app-session-footer-entry__row-action"
                    icon={<EditOutlined />}
                    title="填入输入框"
                    aria-label="填入会话输入框"
                    onClick={(event) => {
                      event.stopPropagation();
                      insertSessionUserQuestionIntoComposer(session.id, row.text);
                      setOpen(false);
                    }}
                  />
                  {onReplayMessage ? (
                    <Button
                      type="text"
                      size="small"
                      className="app-session-footer-entry__row-action"
                      icon={<PlayCircleOutlined />}
                      title="再次执行"
                      aria-label="再次执行该消息"
                      onClick={(event) => {
                        event.stopPropagation();
                        onReplayMessage(row.text);
                        setOpen(false);
                      }}
                    />
                  ) : null}
                  <MessageCopyButton text={row.text} />
                </span>
              </div>
            ))
          )}
        </div>
      }
    >
      <button
        type="button"
        className="app-engine-status__entry"
        title="查看本会话我发送的消息"
        aria-label="查看本会话我发送的消息"
      >
        <MessageOutlined />
      </button>
    </Popover>
  );
});
