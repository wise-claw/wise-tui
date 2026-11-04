import { useCallback, useEffect, useState } from "react";
import { App, Alert, Button, Form, Input, InputNumber, Modal, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { PlusOutlined } from "@ant-design/icons";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { formatCollabError, listCollabAgents, newCollabRequestId, onCollabChanged } from "../../../services/collaboration";
import { deleteAgentAutomation, emitAgentEvent, listAgentAutomations, runAgentAutomation, saveAgentAutomation, type AgentAutomation } from "../../../services/collaboration/agentAutomations";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";

const emptyRule = (): AgentAutomation => ({ id: "", name: "", agentId: "", prompt: "", triggerKind: "interval", intervalMinutes: 60, eventName: "", enabled: true, nextRunAt: 0, revision: 0, lastRun: null });
export function GlobalAgentAutomations() {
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
      setRules(rules); setAgents(agents); setError(null);
    } catch (e) { setError(formatCollabError(e)); }
  }, []);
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
  const globalAgents = agents.filter(a => a.scope === "global" && a.activeRevision > 0);
  return <section className="global-agent-automations" aria-label="智能体自动化" style={{ marginBottom: 24 }}>
    <Space wrap style={{ width: "100%", justifyContent: "space-between", marginBottom: 12 }}>
      <Typography.Title level={5} style={{ margin: 0 }}>智能体自动化</Typography.Title>
      <Space wrap>
        <Button size="small" onClick={() => setCreatingAgent(true)}>创建全局智能体</Button>
        <Button size="small" onClick={() => setEvent({ name: "", payload: "{}" })}>发送事件</Button>
        <Button size="small" icon={<PlusOutlined />} onClick={() => setEditor(emptyRule())}>新建智能体任务</Button>
      </Space>
    </Space>
    <p>无需仓库，按时间或事件直接执行全局智能体。应用运行时自动触发，执行过程和产物可在任务记录中查看。</p>
    {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => void reload()}>重试</Button>} />}
    <Table<AgentAutomation> size="small" rowKey="id" pagination={false} dataSource={rules} locale={{ emptyText: "还没有智能体自动化任务" }} columns={[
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
    ]} />
    <Modal title={editor?.id ? "编辑智能体任务" : "新建智能体任务"} open={editor != null} confirmLoading={busy} okText="保存" cancelText="取消" onCancel={() => setEditor(null)} onOk={() => editor && void mutate(async () => { await saveAgentAutomation(editor); setEditor(null); })}>
      {editor && <Form layout="vertical">
        <Form.Item label="任务名称" required><Input value={editor.name} onChange={e => setEditor({ ...editor, name: e.target.value })} /></Form.Item>
        <Form.Item label="全局智能体" required extra="智能体需处于启用状态。"><Select value={editor.agentId || undefined} placeholder="选择全局智能体" options={globalAgents.map(a => ({ value: a.id, label: `${a.name}${a.status === "enabled" ? "" : "（未启用）"}` }))} onChange={agentId => setEditor({ ...editor, agentId })} /></Form.Item>
        <Form.Item label="执行内容" required><Input.TextArea rows={4} value={editor.prompt} onChange={e => setEditor({ ...editor, prompt: e.target.value })} /></Form.Item>
        <Form.Item label="触发方式"><Select value={editor.triggerKind} options={[{ value: "interval", label: "定时执行" }, { value: "event", label: "事件触发" }]} onChange={triggerKind => setEditor({ ...editor, triggerKind })} /></Form.Item>
        {editor.triggerKind === "interval" ? <Form.Item label="执行间隔（分钟）" extra="首次执行在保存后的一个间隔；错过的多次执行合并为一次。"><InputNumber min={1} max={525600} value={editor.intervalMinutes} onChange={n => setEditor({ ...editor, intervalMinutes: n ?? 60 })} /></Form.Item> : <Form.Item label="事件名称" required extra="内置事件：requirement.done（需求完成）、attempt.finished（执行结束）；也可填写 Channel 或集成发送的自定义事件名。"><Input placeholder="例如：daily-report.ready" value={editor.eventName} onChange={e => setEditor({ ...editor, eventName: e.target.value })} /></Form.Item>}
      </Form>}
    </Modal>
    <Modal title="发送智能体事件" open={event != null} okText="发送" cancelText="取消" confirmLoading={busy} onCancel={() => setEvent(null)} onOk={() => event && void mutate(async () => {
      if (!event.name.trim()) throw new Error("请填写事件名称");
      const payload: unknown = JSON.parse(event.payload);
      await emitAgentEvent(newCollabRequestId("event"), event.name.trim(), payload); setEvent(null); message.success("事件已入队，将触发匹配的已启用任务");
    })}>
      {event && <Form layout="vertical"><Form.Item label="事件名称" required><Input value={event.name} onChange={e => setEvent({ ...event, name: e.target.value })} /></Form.Item><Form.Item label="事件数据（JSON）"><Input.TextArea rows={5} value={event.payload} onChange={e => setEvent({ ...event, payload: e.target.value })} /></Form.Item></Form>}
    </Modal>
    <CollabAgentCreateModal open={creatingAgent} onClose={() => setCreatingAgent(false)} onCreated={id => { setCreatingAgent(false); setEditingAgent(id); void reload(); }} />
    <CollabAgentEditorDrawer open={editingAgent != null} agentId={editingAgent} onClose={() => { setEditingAgent(null); void reload(); }} />
  </section>;
}
