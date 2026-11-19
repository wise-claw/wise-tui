import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense, useCallback, useEffect, useState } from "react";
import { App as AntApp, Button } from "antd";
import { CopyOutlined, PauseCircleOutlined, RobotOutlined, SettingOutlined } from "@ant-design/icons";
import { agentStatusLabel, duplicateCollabAgent, formatCollabError, getCollabAgent, listCollabAgents, listCollabRequirements, onCollabChanged, setCollabAgentStatus } from "../../services/collaboration";
import type { CollabAgentSummary } from "../../types/collaboration";
import { openGlobalAgent, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import { MoreIcon } from "./SidebarIcons";
import "../Collaboration/groups/repositoryGroups.css";
const Editor = lazyWithRetry(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then(m => ({ default: m.CollabAgentEditorDrawer })));

/** Global identities are visible even when this workspace contains no repositories. */
export function useGlobalAgents() {
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [runningAgentIds, setRunningAgentIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [allAgents, activeReqs] = await Promise.all([
        listCollabAgents(),
        listCollabRequirements(null, false).catch(() => []),
      ]);
      const globalList = allAgents.filter(a => a.scope === "global" && a.status !== "disabled");
      const activeIds = new Set<string>();
      for (const req of activeReqs) {
        if (!req.ownerAgentId || req.controlStatus !== "active") continue;
        if (
          req.counts.activeAttempts > 0 ||
          (req.counts.byState.running ?? 0) > 0 ||
          (req.counts.byState.ready ?? 0) > 0
        ) {
          activeIds.add(req.ownerAgentId);
        }
      }
      setAgents(globalList);
      setRunningAgentIds(activeIds);
      setError(null);
    } catch (e) {
      setError(formatCollabError(e));
    }
  }, []);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    let timer: number | undefined;
    const scheduleReload = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed) void reload();
      }, 150);
    };
    void reload();
    void onCollabChanged(() => scheduleReload()).then(fn => { if (disposed) fn(); else off = fn; });
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      off?.();
    };
  }, [reload]);
  return { agents, runningAgentIds, error, reload };
}

export function GlobalAgentsList({ agents, runningAgentIds, error, reload }: ReturnType<typeof useGlobalAgents>) {
  const [editing, setEditing] = useState<string | null>(null);
  const state = useGroupNavigation();
  const { message, modal } = AntApp.useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const mutate = async (id: string, action: () => Promise<void>, success: string) => {
    setBusy(id);
    try { await action(); message.success(success); await reload(); }
    catch (error) { message.error(formatCollabError(error)); throw error; }
    finally { setBusy(null); }
  };
  if (!error && agents.length === 0) return null;
  return <section className="global-agents-list" aria-label="全局智能体">
    {error ? <div role="alert" className="repository-group-error">{error}<Button size="small" onClick={() => void reload()}>重试</Button></div> : <ul className="repository-group-list">{agents.map(a => {
      const running = runningAgentIds?.has(a.id);
      return <li key={a.id} className={`repository-group-member-heading${state.globalAgentId === a.id ? " global-agents-list__item--active" : ""}`}>
        <button type="button" className={`repository-group-row${state.globalAgentId === a.id ? " repository-group-row--active" : ""}`} onClick={() => openGlobalAgent(a.id)}>
          <RobotOutlined />
          <span className="repository-group-row__name">{a.name}</span>
          {running ? (
            <span className="repository-group-row__meta global-agents-list__running-meta">
              <span className="global-agents-list__running-dot" aria-hidden />
              运行中
            </span>
          ) : (
            <span className="repository-group-row__meta">{agentStatusLabel(a.status).label}</span>
          )}
        </button><SidebarMoreMenuDropdown trigger={["click"]} placement="bottomRight" disabled={busy != null}
        items={[
          { key: "settings", label: "配置智能体", icon: <SettingOutlined /> },
          { key: "duplicate", label: "复制智能体", icon: <CopyOutlined /> },
          ...(a.status === "enabled" ? [{ type: "divider" as const }, { key: "disable", label: "停用智能体", icon: <PauseCircleOutlined />, danger: true }] : []),
        ]}
        onMenuClick={({ key, domEvent }) => {
          domEvent.stopPropagation();
          if (key === "settings") setEditing(a.id);
          else if (key === "duplicate") void mutate(a.id, async () => { const copy = await duplicateCollabAgent(a.id, `${a.name} 副本`); setEditing(copy.id); }, "已复制智能体").catch(() => {});
          else if (key === "disable") modal.confirm({ title: `停用「${a.name}」？`, content: "停用后拒绝新派发，执行中的任务在检查点停止。", okText: "停用", cancelText: "取消", okButtonProps: { danger: true }, onOk: () => mutate(a.id, async () => { const current = await getCollabAgent(a.id); await setCollabAgentStatus(a.id, "disable", current.profile.rowVersion); }, "已停用智能体") });
        }}>
        <button type="button" className="repository-group-more" disabled={busy != null} title="智能体更多操作" aria-label={`${a.name}的更多操作`} onClick={event => event.stopPropagation()}><MoreIcon /></button>
      </SidebarMoreMenuDropdown>
    </li>; })}</ul>}
    <Suspense fallback={null}>
      {editing && <Editor open agentId={editing} onClose={() => { setEditing(null); void reload(); }} />}
    </Suspense>
  </section>;
}
