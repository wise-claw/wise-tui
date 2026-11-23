import { memo } from "react";
import { UserOutlined } from "@ant-design/icons";
import { IconAgent } from "../../icons/IconAgent";
import type { CollabGroupMessage as GroupMessage } from "../../../types/collaboration";
import { Markdown } from "../../ClaudeSessions/Markdown";
import { UserMessageDisplayBody } from "../../ClaudeSessions/UserMessageDisplayBody";
import { ChatMessageCopyButton } from "../../ClaudeSessions/ChatMessageCopyButton";
import "../../ClaudeSessions/index.css";

/** Group identity surrounds the same text, attachments and copy controls as a regular conversation. */
export const CollabGroupMessage = memo(function CollabGroupMessage({ message, senderName }: {
  message: GroupMessage;
  senderName: string;
}) {
  const self = !message.senderAgentId;
  const date = new Date(message.createdAt);
  return <article data-message-id={message.id} className={`collab-group-message app-claude-message app-claude-message--${self ? "user" : "assistant"}${self ? " collab-group-message--self" : ""}`}>
    <div className="collab-group-message__meta">
      <span className="collab-group-message__avatar" aria-hidden="true">{self ? <UserOutlined /> : <IconAgent />}</span>
      <span className="collab-group-message__sender">{senderName}</span>
      <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      <span className="collab-group-message__actions"><ChatMessageCopyButton text={message.content} /></span>
    </div>
    <div className="collab-group-message__body app-claude-message-body">
      <div className="app-claude-message-content">{self
        ? <UserMessageDisplayBody msg={{ id: message.sequence, role: "user", content: message.content, parts: [], timestamp: message.createdAt }} streaming={false} />
        : <Markdown text={message.content} className="app-markdown--chat-prose" />}</div>
    </div>
  </article>;
});
