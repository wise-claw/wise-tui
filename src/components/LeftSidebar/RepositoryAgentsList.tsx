import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { openGlobalAgent, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import { RobotOutlined, SettingOutlined } from "@ant-design/icons";
import { agentStatusLabel, formatCollabError, listCollabAgents, onCollabChanged } from "../../services/collaboration";
import type { CollabAgentSummary } from "../../types/collaboration";
import "../Collaboration/groups/repositoryGroups.css";

const AgentEditor = lazy(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then(module => ({ default: module.CollabAgentEditorDrawer })));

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
  const [editing, setEditing] = useState<string | null>(null);
  const rows = agentsForRepository(agents, repositoryId);
  if (!rows.length && !editing) return null;
  return <>
    <ul className="repository-group-list" aria-label="仓库智能体">{rows.map(agent => <li key={agent.id} className="repository-group-member-heading">
      <button type="button" className={`repository-group-row${navigation.globalAgentId === agent.id ? " repository-group-row--active" : ""}`} title={`打开 ${agent.name}`} onClick={() => { onActivate(); openGlobalAgent(agent.id, agent.bindings.find(binding => binding.repositoryId === repositoryId && binding.status === "active")?.projectId); }}>
        <RobotOutlined /><span className="repository-group-row__name">{agent.name}</span><span className="repository-group-row__meta">{agentStatusLabel(agent.status).label}</span>
      </button><button type="button" className="repository-group-member-settings" aria-label={`配置 ${agent.name}`} onClick={() => setEditing(agent.id)}><SettingOutlined /></button>
    </li>)}</ul>
    {editing && <Suspense fallback={null}><AgentEditor open agentId={editing} onClose={() => setEditing(null)} onDuplicated={setEditing} /></Suspense>}
  </>;
}
