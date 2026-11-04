import { AgentAutomationEditor } from "./AgentAutomationEditor";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useState } from "react";
import { App, Alert, Button, Form, Input, Modal, Space, Switch, Table, Tag, Typography } from "antd";
import { PlusOutlined } from "@ant-design/icons";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { formatCollabError, listCollabAgents, newCollabRequestId, onCollabChanged } from "../../../services/collaboration";
import { deleteAgentAutomation, emitAgentEvent, listAgentAutomations, runAgentAutomation, saveAgentAutomation, type AgentAutomation } from "../../../services/collaboration/agentAutomations";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";

const emptyRule = (): AgentAutomation => ({ id: "", name: "", agentId: "", prompt: "", triggerKind: "interval", intervalMinutes: 60, eventName: "", enabled: true, nextRunAt: 0, revision: 0, lastRun: null });
export function GlobalAgentAutomations({ agentId, actionsTargetId }: { agentId?: string; actionsTargetId?: string } = {}) {
  const { message, modal } = App.useApp();
  const [rules, setRules] = useState<AgentAutomation[]>([]);
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [editor, setEditor] = useState<AgentAutomation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [event, setEvent] = useState<{ name: string; payload: string } | null>(null);
  const reload = useCallback(async () => {
    try {
      const [rules, agents] = await Promise.all([listAgentAutomations(), listCollabAgents()]);
      setRules(agentId ? rules.filter(rule => rule.agentId === agentId) : rules); setAgents(agents); setError(null);
    } catch (e) { setError(formatCollabError(e)); }
  }, [agentId]);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void reload();
    void onCollabChanged(() => void reload()).then(fn => { if (disposed) fn(); else unlisten = fn; });
    return () => { disposed = true; unlisten?.(); };
  }, [reload]);
  const mutate = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await action(); await reload(); } catch (e) { message.error(formatCollabError(e)); }
    finally { setBusy(false); }
  };
  const [actionsTarget, setActionsTarget] = useState<HTMLElement | null>(null);
  useEffect(() => { setActionsTarget(actionsTargetId ? document.getElementById(actionsTargetId) : null); }, [actionsTargetId]);
  const addButton = <Button size="small" icon={<PlusOutlined />} onClick={() => setEditor({ ...emptyRule(), agentId: agentId ?? "" })}>添加触发任务</Button>;
  const globalAgents = agents.filter(a => (!agentId || a.id === agentId) && a.activeRevision > 0);
  return <section className="global-agent-automations" aria-label="智能体自动化" style={agentId ? { flexShrink: 0, maxHeight: "35vh", overflow: "auto" } : { marginBottom: 24 }}>
    {actionsTarget ? createPortal(addButton, actionsTarget) : null}
    {!actionsTarget && <Space wrap style={{ width: "100%", justifyContent: "space-between", marginBottom: 12 }}>
      <Typography.Title level={5} style={{ margin: 0 }}>智能体自动化</Typography.Title>
      <Space wrap>
        {!agentId && <Button size="small" onClick={() => setCreatingAgent(true)}>创建全局智能体</Button>}
        <Button size="small" onClick={() => setEvent({ name: "", payload: "{}" })}>发送事件</Button>
        <Button size="small" icon={<PlusOutlined />} onClick={() => setEditor({ ...emptyRule(), agentId: agentId ?? "" })}>新建智能体任务</Button>
      </Space>
    </Space>}
    {!agentId && <p>按时间或事件执行智能体，可添加多条独立规则。应用运行时自动触发，执行过程和产物可在任务记录中查看。</p>}
    {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => void reload()}>重试</Button>} />}
    {(!agentId || rules.length > 0) && <Table<AgentAutomation> size="small" rowKey="id" pagination={false} dataSource={rules} locale={{ emptyText: "还没有智能体自动化任务" }} columns={[
      { title: "启用", width: 65, render: (_, r) => <Switch size="small" aria-label={`${r.name}自动化启用状态`} checked={r.enabled} disabled={busy} onChange={enabled => void mutate(() => saveAgentAutomation({ ...r, enabled }))} /> },
      { title: "任务 / 智能体", render: (_, r) => <><Button type="link" size="small" onClick={() => setEditor(r)}>{r.name}</Button><div>{agents.find(a => a.id === r.agentId)?.name ?? r.agentId}</div></> },
      { title: "触发", render: (_, r) => r.triggerKind === "event" ? <Tag>{r.eventName}</Tag> : `每 ${r.intervalMinutes} 分钟` },
      { title: "下次执行", render: (_, r) => !r.enabled ? "已停用" : r.triggerKind === "event" ? "等待新事件" : new Date(r.nextRunAt).toLocaleString("zh-CN") },
      { title: "最近执行", render: (_, r) => r.lastRun?.error ? <Typography.Text type="danger">{r.lastRun.error}</Typography.Text> : r.lastRun?.requirementId ? <Button size="small" type="link" onClick={() => openCollabRequirementDetail(r.lastRun!.requirementId!)}>查看执行</Button> : "尚未执行" },
      { title: "操作", render: (_, r) => <Space>
        <Button size="small" disabled={busy} onClick={() => void mutate(async () => {
          const id = await runAgentAutomation(r.id, newCollabRequestId("manual"));
          if (id) openCollabRequirementDetail(id); else message.error("未能派发，请查看最近执行中的错误");
        })}>立即执行</Button>
        <Button size="small" danger disabled={busy} onClick={() => modal.confirm({ title: `删除自动化「${r.name}」？`, content: "已产生的执行记录保留。", okText: "删除", cancelText: "取消", onOk: () => mutate(() => deleteAgentAutomation(r.id)) })}>删除</Button>
      </Space> },
    ]} />} 
    <AgentAutomationEditor rule={editor} agents={globalAgents} scoped={!!agentId} busy={busy} onCancel={() => setEditor(null)} onSave={async rule => { await mutate(async () => { await saveAgentAutomation(rule); setEditor(null); }); }} />
    <Modal title="发送智能体事件" open={event != null} okText="发送" cancelText="取消" confirmLoading={busy} onCancel={() => setEvent(null)} onOk={() => event && void mutate(async () => {
      if (!event.name.trim()) throw new Error("请填写事件名称");
      const payload: unknown = JSON.parse(event.payload);
      await emitAgentEvent(newCollabRequestId("event"), event.name.trim(), payload); setEvent(null); message.success("事件已入队，将触发匹配的已启用任务");
    })}>
      {event && <Form layout="vertical"><Form.Item label="事件名称" required><Input value={event.name} onChange={e => setEvent({ ...event, name: e.target.value })} /></Form.Item><Form.Item label="事件数据（JSON）"><Input.TextArea rows={5} value={event.payload} onChange={e => setEvent({ ...event, payload: e.target.value })} /></Form.Item></Form>}
    </Modal>
    <CollabAgentCreateModal open={creatingAgent} onClose={() => setCreatingAgent(false)} onCreated={id => { setCreatingAgent(false); setEditingAgent(id); void reload(); }} />
    {editingAgent && <CollabAgentEditorDrawer open agentId={editingAgent} onClose={() => { setEditingAgent(null); void reload(); }} />}
  </section>;
}

export function AgentAutomationHeader({ agentId, actionsTargetId }: { agentId: string; actionsTargetId?: string }) {
  return <GlobalAgentAutomations agentId={agentId} actionsTargetId={actionsTargetId} />;
}
