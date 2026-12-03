import { memo, useMemo } from "react";
import type { ClaudeMessage, ClaudeSession, SessionConversationTaskItem } from "../../types";
import type { DispatchRecordMeta, SessionDispatchLookup } from "../../utils/claudeChatMessageDisplay";
import { MessagePartsDisplay, TurnDurationBadge } from "./MessageParts";
import { Markdown } from "./Markdown";
import { SystemMessageContent } from "./SystemMessageContent";
import {
  hasRenderableChatMessageBody,
  isAssistantDisplayNoiseText,
  isBlankDisplayText,
  parseDispatchRecord,
  systemMessagePlainText,
} from "../../utils/claudeChatMessageDisplay";
import { DispatchRecordMessage } from "./DispatchRecordMessage";
import { UserMessageDisplayBody } from "./UserMessageDisplayBody";
import { ChatMessageRowActions } from "./ChatMessageRowActions";
import { useChatMessageCopyText } from "./useChatMessageCopyText";
import { useShowThinkingMessages } from "../../stores/showThinkingMessagesStore";

interface Props {
  sessionId?: string;
  msg: ClaudeMessage;
  streamingThisBubble: boolean;
  mergedWithPrevious: boolean;
  toolUser: boolean;
  turnTiming?: ClaudeSession["turnTiming"];
  resolveExecutionEnvironmentDispatchTask?: (meta: DispatchRecordMeta) => SessionConversationTaskItem | null;
  onOpenTaskDetail?: (taskId: string) => void;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
  onOpenSessionConversationTaskDetail?: (task: SessionConversationTaskItem) => void;
  sessionsForDispatchLookup?: SessionDispatchLookup;
  onReplayUserMessage?: (prompt: string) => void;
}

function ClaudeSessionMonitorMessageRowInner({
  sessionId,
  msg,
  streamingThisBubble,
  mergedWithPrevious,
  toolUser,
  turnTiming,
  resolveExecutionEnvironmentDispatchTask,
  onOpenTaskDetail,
  onOpenHistorySessionInInspector,
  onOpenSessionConversationTaskDetail,
  sessionsForDispatchLookup,
  onReplayUserMessage,
}: Props) {
  const copyText = useChatMessageCopyText(msg, sessionsForDispatchLookup);
  const showThinking = useShowThinkingMessages();
  const systemPlainText = useMemo(
    () => (msg.role === "system" ? systemMessagePlainText(msg) : ""),
    [msg],
  );
  const dispatchMeta = useMemo(
    () => (systemPlainText ? parseDispatchRecord(systemPlainText) : null),
    [systemPlainText],
  );

  function renderChatBody() {
    if (msg.parts && msg.parts.length > 0) {
      return (
        <MessagePartsDisplay
          parts={msg.parts}
          streaming={streamingThisBubble}
          inlinePendingHint={false}
          showThinking={showThinking}
          streamId={`${sessionId ?? "local"}:${msg.id}`}
          turnTiming={msg.role === "assistant" ? turnTiming : undefined}
        />
      );
    }
    const text = msg.content ?? "";
    if (isBlankDisplayText(text)) return null;
    if (msg.role === "assistant" && isAssistantDisplayNoiseText(text)) return null;
    const body = (
      <div className="app-message-part app-message-part--text">
        <Markdown
          text={text}
          streaming={streamingThisBubble}
          showPendingHint={false}
          streamKey={`${sessionId ?? "local"}:${msg.id}:c`}
        />
      </div>
    );
    if (msg.role === "assistant" && turnTiming) {
      return (
        <>
          {body}
          <TurnDurationBadge timing={turnTiming} variant="inline" />
        </>
      );
    }
    return body;
  }

  function renderNonSystemContent() {
    if (msg.role === "user" && !toolUser) {
      return <UserMessageDisplayBody msg={msg} streaming={streamingThisBubble} />;
    }
    return renderChatBody();
  }

  const visibleBody =
    msg.role === "system"
      ? dispatchMeta
        ? (
            <DispatchRecordMessage
              dispatch={dispatchMeta}
              sessionsForDispatchLookup={sessionsForDispatchLookup}
              resolveExecutionEnvironmentDispatchTask={resolveExecutionEnvironmentDispatchTask}
              onOpenHistorySessionInInspector={onOpenHistorySessionInInspector}
              onOpenTaskDetail={onOpenTaskDetail}
              onOpenSessionConversationTaskDetail={onOpenSessionConversationTaskDetail}
            />
          )
        : systemPlainText
          ? <SystemMessageContent text={systemPlainText} />
          : null
      : renderNonSystemContent();
  if (!visibleBody || !hasRenderableChatMessageBody(msg, showThinking)) {
    return null;
  }

  return (
    <div
      data-message-id={String(msg.id)}
      className={`app-claude-message app-claude-message--${msg.role}${toolUser ? " app-claude-message--tool-user" : ""}${!toolUser && msg.role === "user" && !mergedWithPrevious ? " app-claude-message--user-sticky" : ""}${mergedWithPrevious ? " app-claude-message--merged" : ""}${streamingThisBubble ? " app-claude-message--streaming" : ""}`}
    >
      <div className="app-claude-message-body">
        <ChatMessageRowActions
          sessionId={sessionId}
          msg={msg}
          copyText={copyText}
          toolUser={toolUser}
          sessionsForDispatchLookup={sessionsForDispatchLookup}
          onReplayUserMessage={msg.role === "user" && !toolUser ? onReplayUserMessage : undefined}
          floating
        />
        <div className="app-claude-message-content">{visibleBody}</div>
      </div>
    </div>
  );
}

export const ClaudeSessionMonitorMessageRow = memo(ClaudeSessionMonitorMessageRowInner);
