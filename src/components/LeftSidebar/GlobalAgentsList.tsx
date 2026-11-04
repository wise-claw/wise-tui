import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Button } from "antd";
import { RobotOutlined, SettingOutlined } from "@ant-design/icons";
import { agentStatusLabel, formatCollabError, listCollabAgents, onCollabChanged } from "../../services/collaboration";
import type { CollabAgentSummary } from "../../types/collaboration";
import { openGlobalAgent, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import "../Collaboration/groups/repositoryGroups.css";
const Editor = lazy(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then(m => ({ default: m.CollabAgentEditorDrawer })));

/** Global identities are visible even when this workspace contains no repositories. */
export function useGlobalAgents() {
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try { setAgents((await listCollabAgents()).filter(a => a.scope === "global" && a.status !== "disabled")); setError(null); }
    catch (e) { setError(formatCollabError(e)); }
  }, []);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void reload();
    void onCollabChanged(() => void reload()).then(fn => { if (disposed) fn(); else off = fn; });
    return () => { disposed = true; off?.(); };
  }, [reload]);
  return { agents, error, reload };
}

export function GlobalAgentsList({ agents, error, reload }: ReturnType<typeof useGlobalAgents>) {
  const [editing, setEditing] = useState<string | null>(null);
  const state = useGroupNavigation();
  if (!error && agents.length === 0) return null;
  return <section className="global-agents-list" aria-label="全局智能体">
    {error ? <div role="alert" className="repository-group-error">{error}<Button size="small" onClick={() => void reload()}>重试</Button></div> : <ul className="repository-group-list">{agents.map(a => <li key={a.id} className={`repository-group-member-heading${state.globalAgentId === a.id ? " global-agents-list__item--active" : ""}`}>
      <button type="button" className={`repository-group-row${state.globalAgentId === a.id ? " repository-group-row--active" : ""}`} onClick={() => openGlobalAgent(a.id)}>
        <RobotOutlined /><span className="repository-group-row__name">{a.name}</span><span className="repository-group-row__meta">{agentStatusLabel(a.status).label}</span>
      </button><button type="button" className="repository-group-member-settings" title={`配置 ${a.name}`} aria-label={`配置 ${a.name}`} onClick={() => setEditing(a.id)}><SettingOutlined /></button>
    </li>)}</ul>}
    <Suspense fallback={null}>
      {editing && <Editor open agentId={editing} onClose={() => { setEditing(null); void reload(); }} />}
    </Suspense>
  </section>;
}
