import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { App, Alert, Button, Empty, Input, List, Space, Tag, Typography } from "antd";
import { CloseOutlined, SettingOutlined } from "@ant-design/icons";
import { agentStatusLabel, dispatchCollabIntent, formatCollabError, getCollabAgent, listCollabRequirements, newCollabRequestId, onCollabChanged, requirementStatusLabel } from "../../../services/collaboration";
import type { CollabAgentProfile, CollabRequirementSummary } from "../../../types/collaboration";
import { closeRepositoryGroup, useGroupNavigation } from "../../../stores/collabGroupNavigationStore";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import "./GlobalAgentWorkspace.css";
const Editor = lazy(() => import("./CollabAgentEditorDrawer").then(m => ({ default: m.CollabAgentEditorDrawer })));

function AgentWorkspace({ agentId }: { agentId: string }) {
  const { message } = App.useApp();
  const [agent, setAgent] = useState<CollabAgentProfile | null>(null);
  const [runs, setRuns] = useState<CollabRequirementSummary[]>([]);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [data, requirements] = await Promise.all([getCollabAgent(agentId), listCollabRequirements(null, true)]);
      setAgent(data.profile); setRuns(requirements.filter(r => r.ownerAgentId === agentId).sort((a,b) => b.createdAt - a.createdAt)); setError(null);
    } catch (e) { setError(formatCollabError(e)); }
  }, [agentId]);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void reload();
    void onCollabChanged(() => void reload()).then(fn => { if (disposed) fn(); else off = fn; });
    return () => { disposed = true; off?.(); };
  }, [reload]);
  const execute = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    try {
      const result = await dispatchCollabIntent({ requestId: newCollabRequestId("global"), agentId, mode: "execute", body: body.trim() });
      setBody(""); await reload();
      if (result.requirementId) openCollabRequirementDetail(result.requirementId);
    } catch (e) { message.error(formatCollabError(e)); }
    finally { setBusy(false); }
  };
  return <div className="global-agent-workspace__content">
    <div className="global-agent-workspace__heading"><Space wrap><Typography.Title level={4} style={{ margin: 0 }}>{agent?.name ?? "全局智能体"}</Typography.Title><Tag>全局</Tag>{agent && <Tag>{agentStatusLabel(agent.status).label}</Tag>}</Space><Space><Button icon={<SettingOutlined />} onClick={() => setEditing(true)}>配置</Button><Button type="text" aria-label="关闭全局智能体" icon={<CloseOutlined />} onClick={closeRepositoryGroup} /></Space></div>
    <p>{agent?.description || "在独立工作目录中持续处理任务，支持事件与定时自动执行。"}</p>
    {error && <Alert type="error" message={error} action={<Button onClick={() => void reload()}>重试</Button>} />}
    {agent && agent.status !== "enabled" && <Alert type="info" showIcon message="启用智能体后，即可直接交给它执行任务。" />}
    <div className="global-agent-workspace__composer"><Input.TextArea aria-label="全局智能体执行内容" placeholder="交给它一个任务，例如：整理今天的资料并生成报告…" rows={4} value={body} onChange={e => setBody(e.target.value)} /><Button type="primary" loading={busy} disabled={agent?.status !== "enabled" || !body.trim()} onClick={() => void execute()}>执行任务</Button></div>
    <Typography.Title level={5}>执行记录</Typography.Title>
    <List dataSource={runs} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="手动、事件和定时触发的执行都会展示在这里" /> }} renderItem={r => <List.Item actions={[<Button type="link" onClick={() => openCollabRequirementDetail(r.id)}>查看过程与结果</Button>]}><List.Item.Meta title={<Space><span>{r.title}</span><Tag color={requirementStatusLabel(r).tone}>{requirementStatusLabel(r).label}</Tag></Space>} description={new Date(r.createdAt).toLocaleString("zh-CN")} /></List.Item>} />
    {editing && <Suspense fallback={null}><Editor open agentId={agentId} onClose={() => { setEditing(false); void reload(); }} /></Suspense>}
  </div>;
}
export function GlobalAgentWorkspace() {
  const state = useGroupNavigation();
  if (!state.globalAgentId) return null;
  return <div className="global-agent-workspace-layer"><AgentWorkspace key={state.globalAgentId} agentId={state.globalAgentId} /></div>;
}
