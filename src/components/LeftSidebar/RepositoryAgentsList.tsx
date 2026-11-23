import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { openRepositoryAgent, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import { App as AntApp } from "antd";
import { CopyOutlined, PauseCircleOutlined, SettingOutlined } from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import { agentStatusLabel, duplicateCollabAgent, formatCollabError, getCollabAgent, listCollabAgents, onCollabChanged, setCollabAgentStatus } from "../../services/collaboration";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import { MoreIcon } from "./SidebarIcons";
import type { CollabAgentSummary } from "../../types/collaboration";
import "../Collaboration/groups/repositoryGroups.css";

const AgentEditor = lazyWithRetry(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then(module => ({ default: module.CollabAgentEditorDrawer })));

export function agentsForRepository(agents: readonly CollabAgentSummary[], repositoryId: number) {
  return agents.filter(agent => agent.scope !== "global" && agent.status !== "disabled" && agent.status !== "archived" && agent.bindings.some(binding => binding.repositoryId === repositoryId && binding.status === "active"));
}

/** 一个订阅覆盖所有仓库；绑定、解绑和状态变更后刷新。 */
export function useRepositoryAgents() {
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const sequence = ++request.current;
    try {
      const rows = await listCollabAgents();
      if (sequence === request.current) { setAgents(rows); setError(null); }
    } catch (e) { if (sequence === request.current) setError(formatCollabError(e)); }
  }, []);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void reload();
    void onCollabChanged(id => { if (id == null) void reload(); }).then(fn => { if (disposed) fn(); else off = fn; }).catch(() => {});
    return () => { disposed = true; ++request.current; off?.(); };
  }, [reload]);
  return { agents, error, reload };
}

export function RepositoryAgentsList({ agents, repositoryId, onActivate }: { agents: readonly CollabAgentSummary[]; repositoryId: number; onActivate: () => void }) {
  const navigation = useGroupNavigation();
  const { message, modal } = AntApp.useApp();
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const mutate = async (agent: CollabAgentSummary, action: () => Promise<void>, success: string) => {
    setBusy(agent.id);
    try { await action(); message.success(success); }
    catch (error) { message.error(formatCollabError(error)); throw error; }
    finally { setBusy(null); }
  };
  const rows = agentsForRepository(agents, repositoryId);
  if (!rows.length && !editing) return null;
  return <>
    <ul className="repository-group-list repository-agents-list" aria-label="仓库智能体">{rows.map(agent => <li key={agent.id} className="repository-group-member-heading">
      <button type="button" className={`repository-group-row${navigation.globalAgentId === agent.id && navigation.agentRepositoryId === repositoryId ? " repository-group-row--active" : ""}`} title={`打开 ${agent.name}`} onClick={() => { onActivate(); openRepositoryAgent(agent.id, repositoryId, agent.bindings.find(binding => binding.repositoryId === repositoryId && binding.status === "active")?.projectId); }}>
        <IconAgent /><span className="repository-group-row__name">{agent.name}</span><span className="repository-group-row__meta">{agentStatusLabel(agent.status).label}</span>
      </button><SidebarMoreMenuDropdown trigger={["click"]} placement="bottomRight" disabled={busy != null}
        items={[
          { key: "settings", label: "配置智能体", icon: <SettingOutlined /> },
          { key: "duplicate", label: "复制智能体", icon: <CopyOutlined /> },
          ...(agent.status === "enabled" ? [{ type: "divider" as const }, { key: "disable", label: "停用智能体", icon: <PauseCircleOutlined />, danger: true }] : []),
        ]}
        onMenuClick={({ key, domEvent }) => {
          domEvent.stopPropagation();
          if (key === "settings") setEditing(agent.id);
          else if (key === "duplicate") void mutate(agent, async () => { const copy = await duplicateCollabAgent(agent.id, `${agent.name} 副本`); setEditing(copy.id); }, "已复制智能体").catch(() => {});
          else if (key === "disable") modal.confirm({
            title: `停用「${agent.name}」？`, content: "停用后拒绝新派发，执行中的任务在检查点停止。", okText: "停用", cancelText: "取消", okButtonProps: { danger: true },
            onOk: () => mutate(agent, async () => { const current = await getCollabAgent(agent.id); await setCollabAgentStatus(agent.id, "disable", current.profile.rowVersion); }, "已停用智能体"),
          });
        }}>
        <button type="button" className="repository-group-more" disabled={busy != null} title="智能体更多操作" aria-label={`${agent.name}的更多操作`} onClick={event => event.stopPropagation()}><MoreIcon /></button>
      </SidebarMoreMenuDropdown>
    </li>)}</ul>
    {editing && <Suspense fallback={null}><AgentEditor open agentId={editing} onClose={() => setEditing(null)} onDuplicated={setEditing} /></Suspense>}
  </>;
}
