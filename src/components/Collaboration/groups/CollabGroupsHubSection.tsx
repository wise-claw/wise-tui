import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Collapse, Drawer, Empty, Input, Mentions, Modal, Popconfirm, Select, Space, Spin, Tag, Typography } from "antd";
import {
  archiveCollabGroup, controlCollabGroup, controlCollabGroupTask, createCollabGroup, ensureRepositoryProject, formatCollabError,
  GROUP_RUN_LABELS, groupMemberState, hydrateCollabAutomationSettings, listCollabGroups, newCollabRequestId, onCollabChanged,
  probeCollabEngine, repositorySelectOptions, sendCollabGroupMessage, setCollabGroupMember, updateCollabGroup, useCollabAutomationSettings,
} from "../../../services/collaboration";
import { hydrateAutomationPause, useAutomationPause } from "../../../services/automationPauseStore";
import { openWorkspaceRequirementExecutionSession } from "../../../stores/workspaceMemoPanelStore";
import type { CollabAgentGroup, CollabGroupRun } from "../../../types/collaboration";
import { useCollabDirectory } from "../resources/useCollabDirectory";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";
import { CollabGroupScopeFields, CollabGroupSettings, emptyGroupScope } from "./CollabGroupSettings";
import { useGroupHistory } from "./useGroupHistory";
import "../collaboration.css";

/** Shared workspace instances are managed here; execution uses the primary window's durable bridge. */
export function CollabGroupsHubSection({ presentation = "hub" }: { presentation?: "hub" | "sidebar" }) {
  const { message } = AntApp.useApp();
  const directory = useCollabDirectory(true);
  const automation = useCollabAutomationSettings();
  const pause = useAutomationPause();
  const [groups, setGroups] = useState<CollabAgentGroup[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const includeArchivedRef = useRef(includeArchived); includeArchivedRef.current = includeArchived;
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [repositoryId, setRepositoryId] = useState<number | null>(null);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [scope, setScope] = useState(emptyGroupScope);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [modes, setModes] = useState<Record<string, "discuss" | "execute">>({});
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settingsGroup, setSettingsGroup] = useState<CollabAgentGroup | null>(null);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const operation = useRef(false);
  const mounted = useRef(true);
  const listGeneration = useRef(0);
  const pendingSends = useRef(new Map<string, { key: string; id: string }>());
  const pendingCreate = useRef<{ key: string; id: string } | null>(null);
  const selectedRef = useRef(selectedId); selectedRef.current = selectedId;
  const group = groups.find((g) => g.id === selectedId);
  const history = useGroupHistory(selectedId, group?.requirementId);
  const mode = selectedId ? modes[selectedId] ?? "execute" : "execute";
  const content = selectedId ? drafts[selectedId] ?? "" : "";
  const setContent = (value: string) => { if (selectedId) { setDrafts((d) => ({ ...d, [selectedId]: value })); setSendErrors((errors) => ({ ...errors, [selectedId]: "" })); } };
  const available = directory.agents.filter((a) => a.activeRevision > 0 && !["disabled", "archived"].includes(a.status));
  const globallyPaused = pause.global || automation.paused;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const feedPosition = useRef({ groupId: null as string | null, first: 0, last: 0, height: 0, sticky: true });
  const [newMessages, setNewMessages] = useState(false);
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const previous = feedPosition.current;
    const first = history.messages[0]?.sequence ?? 0;
    const last = history.messages[history.messages.length - 1]?.sequence ?? 0;
    if (previous.groupId !== selectedId || previous.sticky) {
      feed.scrollTop = feed.scrollHeight; setNewMessages(false);
    } else if (first && previous.first && first < previous.first) {
      feed.scrollTop += feed.scrollHeight - previous.height;
    } else if (last > previous.last) { setNewMessages(true); }
    feedPosition.current = { groupId: selectedId, first, last, height: feed.scrollHeight, sticky: previous.groupId !== selectedId || previous.sticky };
  }, [history.messages, selectedId]);

  const load = useCallback(async () => {
    const generation = ++listGeneration.current;
    try {
      const rows = await listCollabGroups(includeArchivedRef.current);
      if (mounted.current && generation === listGeneration.current) { setGroups(rows); setError(null); }
    } catch (e) { if (mounted.current && generation === listGeneration.current) setError(formatCollabError(e)); }
    finally { if (mounted.current && generation === listGeneration.current) setLoading(false); }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void hydrateCollabAutomationSettings(); void hydrateAutomationPause();
    return () => { mounted.current = false; listGeneration.current++; };
  }, []);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let inFlight = false;
    const refresh = async () => { if (disposed || inFlight) return; inFlight = true; try { await load(); } finally { inFlight = false; } };
    void refresh();
    void onCollabChanged(() => void refresh()).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => { disposed = true; unlisten?.(); window.clearInterval(timer); listGeneration.current++; };
  }, [load, includeArchived]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true; setBusy(key);
    try { await action(); await load(); }
    catch (e) { if (mounted.current) message.error(formatCollabError(e)); }
    finally { operation.current = false; if (mounted.current) setBusy(null); }
  };
  const create = () => run("create", async () => {
    const repo = directory.repositories.find((r) => r.id === repositoryId);
    if (!repo || !name.trim() || !agentIds.length) { message.warning("请填写名称，选择工作范围和智能体"); return; }
    const key = JSON.stringify({ name: name.trim(), repositoryId, agentIds, scope });
    if (pendingCreate.current?.key !== key) pendingCreate.current = { key, id: newCollabRequestId("create-group") };
    const { projectId } = await ensureRepositoryProject(directory.projects, repo);
    const created = await createCollabGroup({ name: name.trim(), projectId, repositoryId: repo.id, agentIds, scope, requestId: pendingCreate.current.id });
    if (!mounted.current) return;
    setGroups((rows) => [...rows.filter((g) => g.id !== created.id), created]);
    setCreating(false); setSelectedId(created.id); setName(""); setAgentIds([]); setScope(emptyGroupScope()); pendingCreate.current = null;
  });
  const send = () => run("send", async () => {
    if (!group || !content.trim()) return;
    const targetId = group.id; const submitted = content;
    const key = JSON.stringify({ content: submitted, mode });
    const previous = pendingSends.current.get(targetId);
    const request = previous?.key === key ? previous : { key, id: newCollabRequestId("group-msg") };
    pendingSends.current.set(targetId, request);
    try {
      await sendCollabGroupMessage({ groupId: targetId, requestId: request.id, content: submitted, mentions: [], mode });
    } catch (error) {
      if (mounted.current) setSendErrors((errors) => ({ ...errors, [targetId]: formatCollabError(error) }));
      throw error;
    }
    setSendErrors((errors) => ({ ...errors, [targetId]: "" }));
    pendingSends.current.delete(targetId);
    if (!mounted.current) return;
    // Typing or switching groups while sending must not erase another draft.
    setDrafts((d) => d[targetId] === submitted ? { ...d, [targetId]: "" } : d);
    if (selectedRef.current === targetId) await history.refresh();
  });
  const controlTask = (task: CollabGroupRun, cancel: boolean) => run(`task-${task.taskId}`, async () => {
    if (!group) return;
    await controlCollabGroupTask(group.id, task.taskId, cancel);
    await history.refresh();
  });
  const openSession = (sessionId: string) => { setSelectedId(null); openWorkspaceRequirementExecutionSession(sessionId); };
  const renderRun = (task: CollabGroupRun) => {
    const member = group?.members.find((m) => m.taskId === task.taskId);
    const state = member?.taskState ?? task.state;
    const active = task.active && group?.members.some((m) => m.instanceId === task.instanceId) && !group.archivedAt;
    return <div className="collab-group-run" key={task.taskId}>
      <Space wrap><Tag color={state === "failed" ? "error" : state === "succeeded" ? "success" : undefined}>{task.agentName} · {GROUP_RUN_LABELS[state] ?? state}</Tag>
        {task.sessionId && <Button size="small" type="link" onClick={() => openSession(task.sessionId!)}>查看执行</Button>}
        {state === "failed" && active && <Button aria-label={`重试 ${task.agentName} 的任务`} size="small" disabled={busy != null} onClick={() => void controlTask(task, false)}>重试</Button>}
        {!["succeeded", "failed", "cancelled"].includes(state) && active && <Button size="small" disabled={busy != null} onClick={() => void controlTask(task, true)}>取消任务</Button>}
      </Space>
      {state === "failed" && task.error && <Typography.Paragraph type="danger" style={{ marginBottom: 0 }}>{task.error}</Typography.Paragraph>}
    </div>;
  };

  return <section className="cockpit-hub__recents collab-hub-agents" aria-label="智能体群组">
    <div className="collab-hub-agents__head">
      <h2 className="cockpit-hub__section-title">智能体群组</h2>
      <Space wrap><Button size="small" type="link" onClick={() => setIncludeArchived((v) => { includeArchivedRef.current = !v; return !v; })}>{includeArchived ? "隐藏已归档" : "显示已归档"}</Button>
        <Button size="small" onClick={() => setCreating(true)}>创建群组</Button></Space>
    </div>
    <p className="collab-hub-agents__empty">{presentation === "sidebar" ? "选择群组查看成员、共享消息与运行状态。" : "共同工作范围让智能体保活待命。共享消息、技能和 MCP，@成员即可协作；单成员也可独立运行。Wise 运行期间自动调度，重启后恢复待办。"}</p>
    {globallyPaused && <Alert type="warning" showIcon title="自动化调度已暂停，群消息会保留排队。请在自动化中恢复调度。" />}
    {error && <Alert type="error" showIcon title={error} action={<Button onClick={() => void load()}>重试加载</Button>} />}
    {loading ? <Spin /> : !groups.length && !error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无智能体群组" /> : null}
    <ul className="cockpit-hub__recent-list">{groups.map((g) => <li key={g.id}>
      <button type="button" className="cockpit-hub__recent-item" onClick={() => setSelectedId(g.id)}>
        <span className="cockpit-hub__recent-title">{g.name} <Tag>{g.archivedAt ? "已归档" : g.status === "paused" ? "已暂停" : globallyPaused ? "调度暂停" : !g.members.length ? "暂无成员" : g.members.every((m) => m.blockReasons?.length) ? "配置待完善" : "保活中"}</Tag></span>
        <span className="cockpit-hub__recent-meta">{g.members.length} 位成员 · {directory.repositories.find((r) => r.id === g.repositoryId)?.name ?? `仓库 #${g.repositoryId}`}</span>
      </button>
    </li>)}</ul>
    <Modal title="创建智能体群组" open={creating} onCancel={() => setCreating(false)} onOk={() => void create()} confirmLoading={busy === "create"}
      width="min(860px, calc(100vw - 32px))" okText="创建并保活" okButtonProps={{ disabled: !name.trim() || repositoryId == null || !agentIds.length }}>
      <Space orientation="vertical" style={{ width: "100%" }} size="middle">
        <Input aria-label="群组名称" placeholder="群组名称" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <Select aria-label="共同工作范围" placeholder="选择共同工作范围" style={{ width: "100%" }} value={repositoryId} options={repositorySelectOptions(directory.repositories, directory.projects)} onChange={setRepositoryId} />
        <Select aria-label="群组智能体" mode="multiple" placeholder="选择已发布的智能体（可只选一位）" style={{ width: "100%" }} value={agentIds} options={available.map((a) => ({ value: a.id, label: a.name }))} onChange={setAgentIds} />
        <Space wrap><Typography.Text type="secondary">从模板创建身份，配置能力并发布后即可加入群组。</Typography.Text><Button size="small" onClick={() => setCreatingAgent(true)}>创建智能体</Button></Space>
        {!available.length && <Alert type="info" title="还没有已发布的智能体。创建后在配置面板发布一个版本，无需先做仓库绑定。" />}
        <Collapse items={[{ key: "scope", label: "工作范围的共享指令、技能与 MCP", children:
          <CollabGroupScopeFields scope={scope} onChange={setScope} repositories={directory.repositories.filter((r) => r.id === repositoryId)} /> }]} />
      </Space>
    </Modal>
    <Drawer title={group?.name ?? "群组"} open={selectedId != null} onClose={() => setSelectedId(null)} width="min(760px, 100vw)">
      {!group && selectedId && <Alert type="info" title={error ?? "正在加载群组…"} action={<Button onClick={() => void load()}>刷新</Button>} />}
      {group && <Space orientation="vertical" style={{ width: "100%" }} size="middle">
        <Space wrap>
          <Tag>{group.archivedAt ? "已归档" : group.status === "paused" ? "已暂停" : globallyPaused ? "调度暂停" : "保活中"}</Tag>
          {!group.archivedAt && <>
            <Button aria-label={group.status === "paused" ? "恢复保活" : "暂停群组"} disabled={busy != null} onClick={() => void run("control", async () => { await controlCollabGroup(group.id, group.status !== "paused"); })}>{group.status === "paused" ? "恢复保活" : "暂停群组"}</Button>
            <Button aria-label="群组设置" disabled={busy != null} onClick={() => setSettingsGroup(group)}>群组设置</Button>
            <Button disabled={busy != null} onClick={() => void run("probe", async () => { await probeCollabEngine(); message.success("运行环境检查已更新"); })}>检查运行环境</Button>
          </>}
        </Space>
        <Typography.Text className="collab-group-path" type="secondary">工作范围：{directory.repositories.find((r) => r.id === group.repositoryId)?.path ?? `仓库 #${group.repositoryId}`}</Typography.Text>
        {globallyPaused && <Alert type="warning" showIcon title="自动化全局调度暂停中，恢复群组不会解除全局暂停。消息已保留。" />}
        {group.archivedAt && <Alert type="info" title="群组已归档，消息和执行历史保留可查。" />}
        {!group.members.length && <Alert type="warning" title="群中暂无成员，添加成员后即可发送问题。" />}
        <div aria-label="群成员">{group.members.map((m) => <div key={m.instanceId} className="collab-group-member">
          <div className="collab-group-member-info"><Button type="link" size="small" onClick={() => setEditingAgent(m.agentId)}>{m.name}</Button><Tag>{groupMemberState(group, m)}</Tag>
            {!!m.pendingCount && <Typography.Text type="secondary">{m.pendingCount} 项待办</Typography.Text>}
            {m.blockReasons?.length ? <Typography.Paragraph type="warning" style={{ marginBottom: 0 }}>{m.blockReasons.join("；")}</Typography.Paragraph> : null}
            {m.degradations?.length ? <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>运行限制：{m.degradations.join("；")}</Typography.Paragraph> : null}
            {m.taskState === "failed" && m.taskError && <Typography.Paragraph type="danger" style={{ marginBottom: 0 }}>{m.taskError}</Typography.Paragraph>}
          </div>
          {!group.archivedAt && <Space wrap><Button size="small" onClick={() => setContent(`${content}${content ? " " : ""}@${m.name} `)}>@成员</Button>
            <Button size="small" danger disabled={busy != null} onClick={() => void run("member", async () => { await setCollabGroupMember(group.id, m.agentId, false); })}>移出</Button></Space>}
        </div>)}</div>
        {!group.archivedAt && <Select aria-label="添加群成员" placeholder="添加已发布的智能体" value={null} style={{ width: "100%" }} disabled={busy != null}
          options={available.filter((a) => !group.members.some((m) => m.agentId === a.id)).map((a) => ({ value: a.id, label: a.name }))}
          onChange={(id: string) => void run("member", async () => { await setCollabGroupMember(group.id, id, true); })} />}
        {history.error && <Alert type="error" title={history.error} action={<Button onClick={() => void history.refresh()}>重试消息加载</Button>} />}
        <div ref={feedRef} className="collab-group-messages" onScroll={() => {
          const el = feedRef.current; if (!el) return;
          feedPosition.current.sticky = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (feedPosition.current.sticky) setNewMessages(false);
        }} role="log" aria-label="群消息" aria-busy={history.loading}>
          {history.hasOlder && <Button size="small" block loading={history.loading} onClick={() => void history.loadOlder()}>加载更早消息</Button>}
          {history.messages.map((m) => <article key={m.id} className="collab-group-message">
            <Typography.Text strong>{m.senderName ?? (m.senderAgentId ? group.members.find((a) => a.agentId === m.senderAgentId)?.name ?? "已离群成员" : "你")}</Typography.Text>
            <Typography.Text type="secondary"> · {new Date(m.createdAt).toLocaleString()}</Typography.Text>{m.kind === "result" && <Tag>处理结果</Tag>}
            <p>{m.content}</p>
            {m.runs?.map(renderRun)}
          </article>)}
          {!history.messages.length && (history.loading ? <Spin /> : !history.error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="发送问题，开始共同处理" /> : null)}
        </div>
        {newMessages && <Button size="small" onClick={() => { const feed = feedRef.current; if (feed) { feed.scrollTop = feed.scrollHeight; feedPosition.current.sticky = true; setNewMessages(false); } }}>查看最新消息</Button>}
        {!group.archivedAt && <>
          {sendErrors[group.id] && <Alert type="error" showIcon title={sendErrors[group.id]} />}
          <Mentions aria-label="发送群消息" rows={3} value={content} onChange={setContent} options={[...group.members.map((m) => ({ value: m.name, label: m.name })), { value: "所有人", label: "所有人" }]}
            placeholder="输入问题，或 @成员；不指定成员时唤醒全体" onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
          <Space wrap><Select aria-label="群消息模式" value={mode} style={{ width: 130 }} options={[{ value: "execute", label: "执行协作" }, { value: "discuss", label: "并行讨论" }]}
            onChange={(value: "execute" | "discuss") => setModes((previous) => ({ ...previous, [group.id]: value }))} />
            <Button type="primary" loading={busy === "send"} disabled={busy != null || !content.trim() || !group.members.length} onClick={() => void send()}>发送群消息</Button>
            <Typography.Text type="secondary">Ctrl / ⌘ + Enter 发送</Typography.Text></Space>
          <Typography.Text type="secondary">暂停期间消息保留排队。空闲成员不占执行进程；每轮结果自动共享。@无法识别时会提示修正。</Typography.Text>
          <Popconfirm title="归档群组？" description="停止待办并保留全部消息和执行历史。" okText="归档" cancelText="取消" onConfirm={() => run("archive", async () => { await archiveCollabGroup(group.id); includeArchivedRef.current = true; setIncludeArchived(true); })}>
            <Button size="small" danger disabled={busy != null}>归档群组</Button>
          </Popconfirm>
        </>}
      </Space>}
    </Drawer>
    <CollabGroupSettings group={settingsGroup} repositories={directory.repositories} busy={busy === "settings"} onClose={() => setSettingsGroup(null)} onSave={(input) => run("settings", async () => { await updateCollabGroup(input); setSettingsGroup(null); })} />
    <CollabAgentCreateModal open={creatingAgent} onClose={() => setCreatingAgent(false)} onCreated={(id) => { setCreatingAgent(false); setEditingAgent(id); }} />
    <CollabAgentEditorDrawer open={editingAgent != null} agentId={editingAgent} onClose={() => setEditingAgent(null)} onDuplicated={setEditingAgent} />
  </section>;
}
