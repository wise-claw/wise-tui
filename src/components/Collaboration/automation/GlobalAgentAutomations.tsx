import "./AgentAutomationCards.css";
import { AgentAutomationEditor } from "./AgentAutomationEditor";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useState } from "react";
import { App, Alert, Button, Form, Input, Modal, Space, Switch, Dropdown, Empty, Tooltip, Typography } from "antd";
import { PlusOutlined, MoreOutlined, ClockCircleOutlined, ThunderboltOutlined, PlayCircleOutlined } from "@ant-design/icons";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { formatCollabError, listCollabAgents, newCollabRequestId, onCollabChanged } from "../../../services/collaboration";
import { deleteAgentAutomation, emitAgentEvent, listAgentAutomations, runAgentAutomation, saveAgentAutomation, type AgentAutomation } from "../../../services/collaboration/agentAutomations";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";
import { formatAutomationIntervalLabel } from "../agents/globalAgentWorkspaceState";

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
    {rules.length > 0 ? <div className="agent-automation-cards">{rules.map(r => <article key={r.id} className={`agent-automation-card${r.enabled ? "" : " agent-automation-card--paused"}`}>
      <header>
        <span className="agent-automation-card__icon">{r.triggerKind === "event" ? <ThunderboltOutlined /> : <ClockCircleOutlined />}</span>
        <button className="agent-automation-card__title" onClick={() => setEditor(r)} title={r.name}>{r.name}</button>
        <Tooltip title="立即执行一次">
          <Button
            type="text"
            size="small"
            icon={<PlayCircleOutlined />}
            aria-label={`立即执行${r.name}`}
            disabled={busy}
            onClick={() => void mutate(async () => {
              const id = await runAgentAutomation(r.id, newCollabRequestId("manual"));
              if (id) {
                if (agentId) message.success(`已触发「${r.name}」，正在执行`);
                else openCollabRequirementDetail(id);
              } else {
                message.error("未能派发，请查看最近执行中的错误");
              }
            })}
          />
        </Tooltip>
        <Switch size="small" aria-label={`${r.name}自动化启用状态`} checked={r.enabled} disabled={busy} onChange={enabled => void mutate(() => saveAgentAutomation({ ...r, enabled }))} />
        <Dropdown trigger={["click"]} menu={{ items: [{ key: "edit", label: "编辑任务" }, { key: "run", label: "立即执行", disabled: busy }, ...(r.lastRun?.requirementId ? [{ key: "history", label: "查看最近执行" }] : []), { key: "delete", label: "删除任务", danger: true, disabled: busy }], onClick: ({ key }) => {
          if (key === "edit") setEditor(r);
          if (key === "history" && r.lastRun?.requirementId) openCollabRequirementDetail(r.lastRun.requirementId);
          if (key === "run") void mutate(async () => {
            const id = await runAgentAutomation(r.id, newCollabRequestId("manual"));
            if (id) {
              if (agentId) message.success(`已触发「${r.name}」，正在执行`);
              else openCollabRequirementDetail(id);
            } else {
              message.error("未能派发，请查看最近执行中的错误");
            }
          });
          if (key === "delete") modal.confirm({ title: `删除自动化「${r.name}」？`, content: "已产生的执行记录保留。", okText: "删除", cancelText: "取消", onOk: () => mutate(() => deleteAgentAutomation(r.id)) });
        } }}><Button type="text" size="small" icon={<MoreOutlined />} aria-label={`${r.name}更多操作`} /></Dropdown>
      </header>
      {!agentId && <div className="agent-automation-card__agent">{agents.find(a => a.id === r.agentId)?.name ?? r.agentId}</div>}
      <dl><div><dt>触发规则</dt><dd>{r.triggerKind === "event" ? `事件 · ${r.eventName}` : formatAutomationIntervalLabel(r.intervalMinutes)}</dd></div><div><dt>下次触发</dt><dd>{!r.enabled ? "已暂停" : r.triggerKind === "event" ? "等待匹配事件" : new Date(r.nextRunAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</dd></div></dl>
      {r.lastRun?.error && <div className="agent-automation-card__error" role="status">最近执行失败：{r.lastRun.error}</div>}
    </article>)}</div> : !agentId && <Empty description="还没有智能体自动化任务" />}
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
