import { useEffect, useRef, useState } from "react";
import type { ClaudeSession } from "../../types";
import { getSessionPreview } from "../ClaudeSessions/claudeChatHelpers";
import { normalizeSessionTimestampMs } from "../ClaudeSessions/sessionGrouping";
import { clearCompletedSessionRecords, useExecutedSessionIds, useClaudeSessionsLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import "./WorkspaceSessionSwitcher.css";
import { ExpandIcon } from "./SidebarIcons";
import { buildWorkspaceSidebarTreeRows, formatWorkspaceSidebarRelativeTime } from "../../utils/repositoryWorkspaceTree";
import { useMinuteTick } from "../../stores/minuteTickStore";
import { sidebarSessionPreferenceKey, useSidebarSessionPreferences } from "../../stores/sidebarSessionPreferencesStore";
import { OPEN_FAILED_SESSION_EVENT } from "../../constants/sessionNavigationEvents";

export function sessionActivityMessage(session: ClaudeSession) {
  const message = [...session.messages].reverse().find(item => item.role === "user" && item.content.trim());
  const content = message?.content ?? "";
  const globalTask = content.startsWith("# 全局智能体任务：");
  const globalBody = globalTask ? content.match(/(?:^|\n)## 需求：[^\n]*\n\n([\s\S]*?)(?:\n\n## 任务规格\n|$)/)?.[1]?.trim() : undefined;
  const text = (globalBody || (globalTask ? content.split("\n", 1)[0].replace(/^# 全局智能体任务：/, "") : content) || getSessionPreview(session)).replace(/\s+/g, " ").trim();
  return { text: text || "新会话", timestamp: message?.timestamp || session.createdAt };
}

export function groupOpenedSessions(sessions: readonly ClaudeSession[], executedIds: ReadonlySet<string>) {
  const running: ClaudeSession[] = [];
  const completed: ClaudeSession[] = [];
  const failed: ClaudeSession[] = [];
  for (const session of sessions) {
    if (session.status === "error") { failed.push(session); continue; }
    if (session.isSide) continue;
    if (session.status === "running" || session.status === "connecting") running.push(session);
    else if (executedIds.has(session.id) && (session.status === "completed" || session.status === "idle")) completed.push(session);
  }
  return { running, completed, failed };
}

export function nextRunningSession(sessions: readonly ClaudeSession[], activeId: string | null, direction: number) {
  if (!sessions.length) return undefined;
  const index = sessions.findIndex((session) => session.id === activeId || session.claudeSessionId === activeId);
  return sessions[index < 0 ? (direction > 0 ? 0 : sessions.length - 1) : (index + direction + sessions.length) % sessions.length];
}

export function sessionSwitchShortcut(event: Pick<KeyboardEvent, "key" | "altKey" | "shiftKey" | "ctrlKey" | "metaKey" | "defaultPrevented" | "isComposing">) {
  if (event.defaultPrevented || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return null;
  return { group: event.shiftKey ? "running" as const : "repository" as const, direction: event.key === "ArrowDown" ? 1 : -1 };
}

export function repositoryShortcutSessions(sessions: readonly ClaudeSession[], repositoryPath: string, preferences: Record<string, { pinned?: boolean }> = {}) {
  if (!repositoryPath.trim()) return [];
  return buildWorkspaceSidebarTreeRows({ sessions, repositoryPath, showRunItems: false })
    .flatMap((row) => row.kind === "session" ? [row.item] : [])
    .sort((a, b) => Number(Boolean(preferences[sidebarSessionPreferenceKey(repositoryPath, b)]?.pinned)) - Number(Boolean(preferences[sidebarSessionPreferenceKey(repositoryPath, a)]?.pinned)));
}

export type SessionActivityGroup = "running" | "completed";

/** 会话动态隐藏时，工作区标题旁的紧凑入口；点击直接恢复对应分组。 */
export function WorkspaceSessionSummary({ sessions, onOpenGroup }: {
  sessions: readonly ClaudeSession[];
  onOpenGroup?: (group: SessionActivityGroup) => void;
}) {
  const live = useClaudeSessionsLiveSnapshot();
  const allSessions = live.length ? live : sessions;
  const { running, completed } = groupOpenedSessions(allSessions, useExecutedSessionIds());
  return (
    <span className="workspace-session-summary" onClick={event => event.stopPropagation()}>
      {(["running", "completed"] as const).map(group => {
        const count = group === "running" ? running.length : completed.length;
        const label = group === "running" ? "运行中" : "已完成";
        return <button key={group} type="button" className={`workspace-session-summary__btn workspace-session-summary__btn--${group}`} title={`${label} ${count} · 打开会话动态`} aria-label={`${label} ${count}，打开会话动态`} onClick={() => onOpenGroup?.(group)}>
          {label} {count}
        </button>;
      })}
    </span>
  );
}

export function WorkspaceSessionSwitcher({ sessions, activeSessionId, onSelectSession, repositorySessions = sessions, repositoryPath = "", selectedGroup: selectedGroupProp, onSelectedGroupChange }: {
  sessions: readonly ClaudeSession[];
  repositorySessions?: readonly ClaudeSession[];
  repositoryPath?: string;
  activeSessionId: string | null;
  onSelectSession?: (id: string) => void;
  selectedGroup?: SessionActivityGroup;
  onSelectedGroupChange?: (group: SessionActivityGroup) => void;
}) {
  useMinuteTick();
  const preferences = useSidebarSessionPreferences();
  const currentRepositorySessions = repositoryShortcutSessions(repositorySessions, repositoryPath, preferences);
  const live = useClaudeSessionsLiveSnapshot();
  const allSessions = live.length ? live : sessions;
  const { running, completed } = groupOpenedSessions(allSessions, useExecutedSessionIds());
  const [collapsed, setCollapsed] = useState(false);
  const [internalGroup, setInternalGroup] = useState<SessionActivityGroup>("running");
  const selectedGroup = selectedGroupProp ?? internalGroup;
  const setSelectedGroup = (group: SessionActivityGroup) => { setInternalGroup(group); onSelectedGroupChange?.(group); };
  const [height, setHeight] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("wise.leftPanel.sessionActivity.height"));
      return Number.isFinite(saved) && saved >= 52 ? saved : 160;
    } catch { return 160; }
  });
  const resizeRef = useRef<{ y: number; height: number; original: number } | null>(null);
  const select = (id: string) => { onSelectSession?.(id); };
  useEffect(() => {
    const open = (event: Event) => { const id = (event as CustomEvent<string>).detail; if (typeof id === "string") onSelectSession?.(id); };
    window.addEventListener(OPEN_FAILED_SESSION_EVENT, open);
    return () => window.removeEventListener(OPEN_FAILED_SESSION_EVENT, open);
  }, [onSelectSession]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!onSelectSession) return;
      const shortcut = sessionSwitchShortcut(event);
      if (!shortcut) return;
      const items = shortcut.group === "running" ? running : currentRepositorySessions;
      const target = nextRunningSession(items, activeSessionId, shortcut.direction);
      if (!target) return;
      event.preventDefault();
      if (target) onSelectSession(target.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [running, currentRepositorySessions, activeSessionId, onSelectSession]);
  return (
    <section className={`workspace-session-activity${collapsed ? " workspace-session-activity--collapsed" : ""}`} style={collapsed ? undefined : { height }} aria-label="会话动态">
      {!collapsed && <div className="workspace-session-activity__resize" role="separator" aria-orientation="horizontal" aria-label="调整会话动态高度" aria-valuenow={height} tabIndex={0} title="上下拖动调整高度"
        onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.stopPropagation(); resizeRef.current = { y: event.clientY, height, original: height }; event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={event => { const drag = resizeRef.current; if (drag) setHeight(Math.max(52, Math.min(window.innerHeight - 100, drag.height + drag.y - event.clientY))); }}
        onPointerUp={event => { if (!resizeRef.current) return; const value = Math.max(52, Math.min(window.innerHeight - 100, resizeRef.current.height + resizeRef.current.y - event.clientY)); setHeight(value); try { localStorage.setItem("wise.leftPanel.sessionActivity.height", String(value)); } catch {} resizeRef.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
        onPointerCancel={() => { if (resizeRef.current) setHeight(resizeRef.current.original); resizeRef.current = null; }}
        onKeyDown={event => { if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return; event.preventDefault(); const value = Math.max(52, Math.min(window.innerHeight - 100, height + (event.key === "ArrowUp" ? 16 : -16))); setHeight(value); try { localStorage.setItem("wise.leftPanel.sessionActivity.height", String(value)); } catch {} }} />}
      <div className="app-repository-header workspace-session-activity__header" onClick={() => setCollapsed(!collapsed)}>
        <div className="workspace-session-activity__leading">
          <span className="app-repository-header-title">会话动态</span>
          <div className="workspace-session-activity__tabs" role="tablist" aria-label="会话状态" onClick={event => event.stopPropagation()}>
            {(["running", "completed"] as const).map(group => <button key={group} type="button" role="tab" aria-selected={selectedGroup === group} className={`workspace-session-activity__tab workspace-session-switcher-${group}`} onClick={() => { setSelectedGroup(group); setCollapsed(false); }}>
              {group === "running" ? "运行中" : "已完成"} {group === "running" ? running.length : completed.length}
            </button>)}
          </div>
          {selectedGroup === "completed" && <button type="button" className="workspace-session-activity__clear" disabled={completed.length === 0} onClick={event => { event.stopPropagation(); clearCompletedSessionRecords(completed.map(item => item.id)); }}>清空</button>}
        </div>
        <div className="app-repository-header-actions" onClick={event => event.stopPropagation()}>
          <button type="button" className="app-repository-header-btn" title={collapsed ? "展开会话动态" : "收起会话动态"} aria-label={collapsed ? "展开会话动态" : "收起会话动态"} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><ExpandIcon expanded={!collapsed} /></button>
        </div>
      </div>
      {!collapsed && <div className="workspace-session-activity__body">
        {(() => {
          const isRunning = selectedGroup === "running";
          const isFailed = false;
          const label = isRunning ? "运行中" : isFailed ? "失败" : "已完成";
          const items = isRunning ? running : completed;
          return <div className="workspace-session-switcher-panel" role="tabpanel" aria-label={`${label}会话`}>
            {items.length === 0 && <div className="workspace-session-activity__empty">暂无会话</div>}
            {items.map(item => {
              const activity = sessionActivityMessage(item);
              return <div className="workspace-session-switcher-item" key={item.id}>
                <button type="button" disabled={!onSelectSession} className="workspace-session-switcher-row" title={activity.text} aria-current={item.id === activeSessionId || item.claudeSessionId === activeSessionId ? "true" : undefined} onClick={() => select(item.id)}><span className={`workspace-session-switcher-${selectedGroup}`}>{isRunning ? "●" : isFailed ? "!" : "✓"}</span><span className="workspace-session-switcher-row-text"><span>{activity.text}</span><small>{formatWorkspaceSidebarRelativeTime(normalizeSessionTimestampMs(activity.timestamp))}</small></span></button>
                {isFailed && <div className="workspace-session-switcher-error">{[...item.messages].reverse().find(message => message.role === "system" && message.content.trim())?.content || "执行失败，点击上方会话查看详情"}</div>}
                {!isRunning && !isFailed && <button type="button" className="workspace-session-switcher-clear" aria-label={`清空已完成会话 ${activity.text}`} onClick={() => clearCompletedSessionRecords([item.id])}>×</button>}
              </div>;
            })}
          </div>;
        })()}
      </div>}
    </section>
  );
}
