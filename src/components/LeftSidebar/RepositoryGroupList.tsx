import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { registerGroupExecutionSessions } from "../../stores/groupExecutionSessionsStore";
import { getClaudeSessionsSnapshot, publishClaudeSessions } from "../../stores/claudeSessionsLiveStore";
import { App as AntApp } from "antd";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import { MoreIcon } from "./SidebarIcons";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { DownOutlined, RightOutlined, TeamOutlined, UserOutlined, SettingOutlined, PauseCircleOutlined, PlayCircleOutlined, InboxOutlined } from "@ant-design/icons";
import { archiveCollabGroup, controlCollabGroup, listCollabGroups, onCollabChanged, formatCollabError, groupMemberState, GROUP_RUN_LABELS } from "../../services/collaboration";
import { closeRepositoryGroupIfSelected, openRepositoryGroupAction, openRepositoryGroupMember, openRepositoryGroup, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import type { CollabAgentGroup } from "../../types/collaboration";
import { startAdaptiveInterval } from "../../utils/adaptivePoll";
import "../Collaboration/groups/repositoryGroups.css";

const AgentEditor = lazyWithRetry(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then((module) => ({ default: module.CollabAgentEditorDrawer })));

/** One subscription for the whole repository tree, including collapsed repositories. */
export function useRepositoryGroups() {
  const [groups, setGroups] = useState<CollabAgentGroup[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let unlisten: (() => void) | undefined;
    const refresh = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try { const rows = await listCollabGroups(true);
        if (!disposed && registerGroupExecutionSessions(rows)) publishClaudeSessions(getClaudeSessionsSnapshot()); if (!disposed) { setGroups(rows); setError(null); } }
      catch (e) { if (!disposed) setError(formatCollabError(e)); }
      finally { inFlight = false; }
    };
    void refresh();
    void onCollabChanged(() => void refresh()).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    const stopPolling = startAdaptiveInterval(() => void refresh(), 5000, 30000);
    return () => { disposed = true; unlisten?.(); stopPolling(); };
  }, [revision]);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  return { groups, error, retry };
}

export function RepositoryGroupList({ groups, repositoryId, onActivate, activeSessionId, onChanged }: {
  groups: CollabAgentGroup[];
  repositoryId: number;
  onActivate: () => void;
  activeSessionId?: string | null;
  onChanged?: () => void;
}) {
  const { message, modal } = AntApp.useApp();
  const operation = useRef(false);
  const [busyGroup, setBusyGroup] = useState<string | null>(null);
  const mutate = async (group: CollabAgentGroup, action: () => Promise<unknown>, success: string) => {
    if (operation.current) return;
    operation.current = true; setBusyGroup(group.id);
    try { await action(); onChanged?.(); message.success(success); }
    catch (error) { message.error(formatCollabError(error)); throw error; }
    finally { operation.current = false; setBusyGroup(null); }
  };
  const { groupId, memberAgentId } = useGroupNavigation();
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const rows = groups.filter((group) => group.repositoryId === repositoryId && !group.archivedAt);
  if (!rows.length) return null;
  return <><ul className="repository-group-list" aria-label="仓库群组">{rows.map((group) => {
    const expanded = !collapsed.has(group.id);
    return <li key={group.id}>
      <div className="repository-group-heading">
        <button type="button" className="repository-group-toggle" aria-label={`${expanded ? "收起" : "展开"}${group.name}的成员`} aria-expanded={expanded}
          onClick={() => setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(group.id)) next.delete(group.id); else next.add(group.id);
            return next;
          })}>{expanded ? <DownOutlined /> : <RightOutlined />}</button>
        <button type="button" data-group-id={group.id} className={`repository-group-row${group.id === groupId && !memberAgentId ? " repository-group-row--active" : ""}`}
          aria-current={group.id === groupId && !memberAgentId ? "page" : undefined} onClick={() => { onActivate(); openRepositoryGroup(group.id); }}>
          <TeamOutlined /><span className="repository-group-row__name">{group.name}</span>
          <span className="repository-group-row__meta">{group.status === "paused" ? "已暂停" : `${group.members.length} 人`}</span>
        </button>
        <SidebarMoreMenuDropdown trigger={["click"]} placement="bottomRight" disabled={busyGroup != null}
          items={[
            { key: "open", label: "打开群聊", icon: <TeamOutlined /> },
            { key: "members", label: "成员管理", icon: <UserOutlined /> },
            { key: "settings", label: "群组设置", icon: <SettingOutlined /> },
            { type: "divider" },
            { key: "control", label: group.status === "paused" ? "恢复群组" : "暂停群组", icon: group.status === "paused" ? <PlayCircleOutlined /> : <PauseCircleOutlined /> },
            { key: "archive", label: "归档群组", icon: <InboxOutlined />, danger: true },
          ]}
          onMenuClick={({ key, domEvent }) => {
            domEvent.stopPropagation();
            if (busyGroup) return;
            if (key === "open") { onActivate(); openRepositoryGroup(group.id); }
            else if (key === "members" || key === "settings") { onActivate(); openRepositoryGroupAction(group.id, key); }
            else if (key === "control") void mutate(group, () => controlCollabGroup(group.id, group.status !== "paused"), group.status === "paused" ? "群组已恢复" : "群组已暂停").catch(() => {});
            else if (key === "archive") modal.confirm({
              title: `归档「${group.name}」？`, content: "停止待办并保留全部消息和执行历史。", okText: "归档", cancelText: "取消", okButtonProps: { danger: true },
              onOk: () => mutate(group, async () => { await archiveCollabGroup(group.id); closeRepositoryGroupIfSelected(group.id); }, "群组已归档"),
            });
          }}>
          <button type="button" className="repository-group-more" disabled={busyGroup != null} title="群组更多操作" aria-label={`${group.name}的更多操作`} onClick={(event) => event.stopPropagation()}><MoreIcon /></button>
        </SidebarMoreMenuDropdown>
      </div>
      {expanded && <ul className="repository-group-members" aria-label={`${group.name}的成员会话`}>{group.members.map((member) => {
        const active = groupId === group.id && memberAgentId === member.agentId || !groupId && !!member.sessionId && activeSessionId === member.sessionId;
        const memberStatus = groupMemberState(group, member);
        const status = memberStatus === "保活待命" && member.taskState
          ? GROUP_RUN_LABELS[member.taskState] ?? memberStatus : memberStatus;
        return <li key={member.instanceId} className="repository-group-member-heading"><button type="button" data-group-member-id={member.instanceId}
          className={`repository-group-row repository-group-member-row${active ? " repository-group-row--active" : ""}`}
          aria-current={active ? "page" : undefined}
          aria-label={`${member.name} · ${status}，查看回复会话`}
          title={`查看 ${member.name} 的回复会话`}
          onClick={() => {
            onActivate();
            openRepositoryGroupMember(group.id, member.agentId);
          }}>
          <UserOutlined /><span className="repository-group-row__name">{member.name}</span>
          <span className="repository-group-row__meta">{status}</span>
        </button><button type="button" className="repository-group-member-settings" title={`配置 ${member.name}`} aria-label={`配置 ${member.name}`} onClick={() => { onActivate(); setEditingAgent(member.agentId); }}><SettingOutlined /></button></li>;
      })}</ul>}
    </li>;
  })}</ul>
    {editingAgent && <Suspense fallback={null}><AgentEditor open agentId={editingAgent} onClose={() => setEditingAgent(null)} onDuplicated={setEditingAgent} /></Suspense>}
  </>;
}
