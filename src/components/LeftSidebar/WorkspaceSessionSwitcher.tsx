import { useEffect, useRef, useState } from "react";
import { Dropdown } from "antd";
import type { ClaudeSession } from "../../types";
import { getSessionPreview } from "../ClaudeSessions/claudeChatHelpers";
import { normalizeSessionTimestampMs } from "../ClaudeSessions/sessionGrouping";
import { clearCompletedSessionRecords, getClaudeSessionsSnapshot, useExecutedSessionIds, useClaudeSessionsLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import "./WorkspaceSessionSwitcher.css";
import { ExpandIcon } from "./SidebarIcons";
import { buildWorkspaceSidebarTreeRows, formatWorkspaceSidebarRelativeTime } from "../../utils/repositoryWorkspaceTree";
import { useMinuteTick } from "../../stores/minuteTickStore";
import { sidebarSessionPreferenceKey, useSidebarSessionPreferences } from "../../stores/sidebarSessionPreferencesStore";
import { OPEN_FAILED_SESSION_EVENT } from "../../constants/sessionNavigationEvents";
import { MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX } from "../../constants/mainLayoutWidths";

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

/** Alt+↑/↓ 循环切换本仓库会话，Alt+Shift+↑/↓ 循环切换全部运行中会话。
 *  独立于「会话动态」面板可见性挂载（LeftSidebar 常驻调用），面板隐藏时快捷键仍可用。 */
export function useSessionSwitchShortcuts({ sessions, repositorySessions = sessions, repositoryPath = "", activeSessionId, onSelectSession }: {
  sessions: readonly ClaudeSession[];
  repositorySessions?: readonly ClaudeSession[];
  repositoryPath?: string;
  activeSessionId: string | null;
  onSelectSession?: (id: string) => void;
}) {
  const preferences = useSidebarSessionPreferences();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!onSelectSession) return;
      const shortcut = sessionSwitchShortcut(event);
      if (!shortcut) return;
      // 常驻快捷键不要让整棵侧栏订阅逐 token 更新；真正按下时再取最新状态和排序。
      const live = getClaudeSessionsSnapshot();
      const items = shortcut.group === "running"
        ? (live.length ? live : sessions).filter((item) =>
            !item.isSide && (item.status === "running" || item.status === "connecting"))
        : repositoryShortcutSessions(repositorySessions, repositoryPath, preferences);
      const target = nextRunningSession(items, activeSessionId, shortcut.direction);
      if (!target) return;
      event.preventDefault();
      onSelectSession(target.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sessions, repositorySessions, repositoryPath, preferences, activeSessionId, onSelectSession]);
}

/** 会话动态列表行：运行中/已完成分组共用，面板与标题旁 dropdown 复用同一渲染。 */
function SessionActivityList({ group, items, activeSessionId, onSelectSession }: {
  group: SessionActivityGroup;
  items: readonly ClaudeSession[];
  activeSessionId?: string | null;
  onSelectSession?: (id: string) => void;
}) {
  useMinuteTick();
  const isRunning = group === "running";
  const label = isRunning ? "运行中" : "已完成";
  return <div className="workspace-session-switcher-panel" role="tabpanel" aria-label={`${label}会话`}>
    {items.length === 0 && <div className="workspace-session-activity__empty">暂无会话</div>}
    {items.map(item => {
      const activity = sessionActivityMessage(item);
      return <div className="workspace-session-switcher-item" key={item.id}>
        <button type="button" disabled={!onSelectSession} className="workspace-session-switcher-row" title={activity.text} aria-current={item.id === activeSessionId || item.claudeSessionId === activeSessionId ? "true" : undefined} onClick={() => onSelectSession?.(item.id)}><span className={`workspace-session-switcher-${group}`}>{isRunning ? "●" : "✓"}</span><span className="workspace-session-switcher-row-text"><span>{activity.text}</span><small>{formatWorkspaceSidebarRelativeTime(normalizeSessionTimestampMs(activity.timestamp))}</small></span></button>
        {!isRunning && <button type="button" className="workspace-session-switcher-clear" aria-label={`清空已完成会话 ${activity.text}`} onClick={() => clearCompletedSessionRecords([item.id])}>×</button>}
      </div>;
    })}
  </div>;
}

/** 会话动态隐藏时，工作区标题旁的紧凑入口；点击展开与左栏同宽的详情 dropdown。 */
export function WorkspaceSessionSummary({ sessions, activeSessionId, onSelectSession, onOpenGroup }: {
  sessions: readonly ClaudeSession[];
  activeSessionId?: string | null;
  onSelectSession?: (id: string) => void;
  onOpenGroup?: (group: SessionActivityGroup) => void;
}) {
  const live = useClaudeSessionsLiveSnapshot();
  const allSessions = live.length ? live : sessions;
  const { running, completed } = groupOpenedSessions(allSessions, useExecutedSessionIds());
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<SessionActivityGroup>("running");
  const [popupLayout, setPopupLayout] = useState({ width: MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX, offsetX: 0 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const items = group === "running" ? running : completed;
  const handleOpenChange = (next: boolean) => {
    if (next) {
      const sidebarRect = document.querySelector(".app-left-sidebar")?.getBoundingClientRect();
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      setPopupLayout({
        width: sidebarRect?.width || MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX,
        offsetX: sidebarRect && triggerRect ? Math.round(sidebarRect.left - triggerRect.left) : 0,
      });
      setGroup(running.length > 0 ? "running" : "completed");
    }
    setOpen(next);
  };
  const selectSession = (id: string) => {
    onSelectSession?.(id);
    setOpen(false);
  };
  return (
    <span className="workspace-session-summary" onClick={event => event.stopPropagation()}>
      <Dropdown
        trigger={["click"]}
        placement="bottomLeft"
        open={open}
        onOpenChange={handleOpenChange}
        getPopupContainer={() => document.body}
        align={{ points: ["tl", "bl"], offset: [popupLayout.offsetX, 6] }}
        rootClassName="workspace-session-summary-dropdown"
        popupRender={() => (
          <div
            className="workspace-session-summary-panel"
            style={{ width: popupLayout.width }}
            role="dialog"
            aria-label="会话动态"
            onClick={event => event.stopPropagation()}
            onWheel={event => event.stopPropagation()}
          >
            <div className="workspace-session-summary-panel__head">
              <div className="workspace-session-activity__tabs" role="tablist" aria-label="会话状态">
                {(["running", "completed"] as const).map(tab => <button key={tab} type="button" role="tab" aria-selected={group === tab} className={`workspace-session-activity__tab workspace-session-switcher-${tab}`} onClick={() => setGroup(tab)}>
                  {tab === "running" ? "运行中" : "已完成"} {tab === "running" ? running.length : completed.length}
                </button>)}
              </div>
              {group === "completed" && <button type="button" className="workspace-session-activity__clear" disabled={completed.length === 0} onClick={() => clearCompletedSessionRecords(completed.map(item => item.id))}>清空</button>}
            </div>
            <div className="workspace-session-summary-panel__body">
              <SessionActivityList group={group} items={items} activeSessionId={activeSessionId} onSelectSession={selectSession} />
            </div>
            {onOpenGroup && <button type="button" className="workspace-session-summary-panel__open" onClick={() => { onOpenGroup(group); setOpen(false); }}>在侧栏展开会话动态</button>}
          </div>
        )}
      >
        <button
          ref={triggerRef}
          type="button"
          className="workspace-session-summary__trigger"
          title={`会话动态 · 运行中 ${running.length} · 已完成 ${completed.length}`}
          aria-label={`会话动态：运行中 ${running.length}，已完成 ${completed.length}`}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className={`workspace-session-summary__metric workspace-session-summary__metric--running${running.length === 0 ? " workspace-session-summary__metric--zero" : ""}`}>
            <span className={`workspace-session-summary__dot${running.length > 0 ? " workspace-session-summary__dot--active" : ""}`} aria-hidden="true" />
            {running.length}
          </span>
          <span className={`workspace-session-summary__metric workspace-session-summary__metric--completed${completed.length === 0 ? " workspace-session-summary__metric--zero" : ""}`}>
            <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><path d="M2.2 6.4 4.7 8.9 9.8 3.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            {completed.length}
          </span>
        </button>
      </Dropdown>
    </span>
  );
}

export function WorkspaceSessionSwitcher({ sessions, activeSessionId, onSelectSession, selectedGroup: selectedGroupProp, onSelectedGroupChange }: {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
  onSelectSession?: (id: string) => void;
  selectedGroup?: SessionActivityGroup;
  onSelectedGroupChange?: (group: SessionActivityGroup) => void;
}) {
  useMinuteTick();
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
        <SessionActivityList group={selectedGroup} items={selectedGroup === "running" ? running : completed} activeSessionId={activeSessionId} onSelectSession={onSelectSession ? select : undefined} />
      </div>}
    </section>
  );
}
