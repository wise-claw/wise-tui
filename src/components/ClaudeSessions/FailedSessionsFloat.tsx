import { useState } from "react";
import { Popover } from "antd";
import { ExclamationCircleOutlined } from "@ant-design/icons";
import { useClaudeSessionsLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import { sessionActivityMessage } from "../LeftSidebar/WorkspaceSessionSwitcher";
import "./FailedSessionsFloat.css";
export const OPEN_FAILED_SESSION = "wise:open-failed-session";
export function FailedSessionsFloat() {
  const sessions = useClaudeSessionsLiveSnapshot().filter(session => session.status === "error");
  const [open, setOpen] = useState(false);
  if (!sessions.length) return null;
  return <div className="failed-sessions-float"><Popover trigger="click" placement="topLeft" open={open} onOpenChange={setOpen} title={`执行失败 · ${sessions.length}`} content={<div className="failed-sessions-float__list">{sessions.map(session => <button key={session.id} onClick={() => { window.dispatchEvent(new CustomEvent(OPEN_FAILED_SESSION, { detail: session.id })); setOpen(false); }}><strong>{sessionActivityMessage(session).text}</strong><span>{[...session.messages].reverse().find(message => message.role === "system" && message.content.trim())?.content || "执行失败，点击进入会话查看详情"}</span></button>)}</div>}><button className="failed-sessions-float__ball" aria-label={`执行失败 ${sessions.length}，查看详情`}><ExclamationCircleOutlined /><span>{sessions.length}</span></button></Popover></div>;
}
