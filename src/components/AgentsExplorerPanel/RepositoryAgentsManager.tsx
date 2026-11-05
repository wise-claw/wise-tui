import { useCallback, useEffect, useState } from "react";
import { App, Button, Empty, List, Popconfirm, Space, Tag, Typography } from "antd";
import { agentStatusLabel, formatCollabError, getCollabAgent, listCollabAgents, onCollabChanged, setCollabAgentStatus } from "../../services/collaboration";
import { loadRepositories } from "../../services/repository";
import type { Repository } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import { CollabAgentCreateModal } from "../Collaboration/agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../Collaboration/agents/CollabAgentEditorDrawer";
import "./RepositoryAgentsManager.css";

/** 管理全局与仓库范围身份；归档保留任务、版本及绑定历史。 */
export function RepositoryAgentsManager() {
  const { message } = App.useApp();
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [items, repos] = await Promise.all([listCollabAgents(), loadRepositories()]);
      setAgents(items);
      setRepositories(repos);
      setError(null);
    } catch (e) { setError(formatCollabError(e)); }
  }, []);
  useEffect(() => {
    void load();
    let disposed = false;
    let off: (() => void) | undefined;
    void onCollabChanged(id => { if (id == null) void load(); }).then(fn => { if (disposed) fn(); else off = fn; }).catch(() => {});
    return () => { disposed = true; off?.(); };
  }, [load]);
  const remove = async (id: string) => {
    setRemoving(id);
    try {
      let { profile } = await getCollabAgent(id);
      if (profile.status === "enabled") profile = await setCollabAgentStatus(id, "disable", profile.rowVersion);
      await setCollabAgentStatus(id, "archive", profile.rowVersion);
      message.success("已删除，历史记录仍可查看");
      await load();
    } catch (e) { message.error(formatCollabError(e)); await load(); }
    finally { setRemoving(null); }
  };
  return <section aria-label="智能体管理" style={{ marginBottom: 24 }}>
    <Space style={{ width: "100%", justifyContent: "space-between", marginBottom: 12 }}>
      <Typography.Title level={4} style={{ margin: 0 }}>所有智能体</Typography.Title>
      <Button type="primary" onClick={() => setCreating(true)}>新建智能体</Button>
    </Space>
    {error ? <Space><Typography.Text type="danger">加载失败：{error}</Typography.Text><Button onClick={() => void load()}>重试</Button></Space> :
      <List bordered size="small" className="agent-management-list" dataSource={agents} locale={{ emptyText: <Empty description="暂无智能体" /> }} renderItem={agent => {
        const status = agentStatusLabel(agent.status);
        const names = agent.bindings.filter(b => b.status === "active").map(b => repositories.find(r => r.id === b.repositoryId)?.name || `仓库 ${b.repositoryId}`);
        return <List.Item actions={[
          <Button key="edit" type="link" onClick={() => setEditing(agent.id)}>编辑</Button>,
          <Popconfirm key="delete" title="删除该智能体？" description="将停用并归档该智能体，保留历史记录；运行中的任务会收到停止请求。" onConfirm={() => void remove(agent.id)}><Button type="link" danger loading={removing === agent.id}>删除</Button></Popconfirm>,
        ]}><List.Item.Meta title={<Space size={6} wrap>{agent.name}<Tag>{agent.scope === "global" ? "全局" : "仓库"}</Tag><Tag color={status.tone}>{status.label}</Tag></Space>} description={<span className="agent-management-list__details">{agent.description && <span>{agent.description}</span>}<span>{agent.scope === "global" ? "独立工作目录" : names.length ? `绑定仓库：${[...new Set(names)].join("、")}` : "尚未绑定仓库"}</span></span>} /></List.Item>;
      }} />}
    <CollabAgentCreateModal open={creating} onClose={() => setCreating(false)} onCreated={id => { setCreating(false); setEditing(id); void load(); }} />
    <CollabAgentEditorDrawer open={editing != null} agentId={editing} onClose={() => { setEditing(null); void load(); }} onDuplicated={id => { setEditing(id); void load(); }} />
  </section>;
}
