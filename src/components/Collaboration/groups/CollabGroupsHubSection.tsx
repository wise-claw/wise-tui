import { decideGroupComposerIntent } from "../../../services/collaboration/groupComposerIntent";
import { listCollabAgents, dispatchComposerToCollabAgent } from "../../../services/collaboration";
import { AgentAutomationHeader } from "../automation/GlobalAgentAutomations";
import { CollabMemberExecution } from "./CollabMemberExecution";
import type { GroupActionRequest } from "../../../stores/collabGroupNavigationStore";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, App as AntApp, Button, Collapse, Drawer, Empty, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Typography } from "antd";
import {
  archiveCollabGroup, controlCollabGroup, controlCollabGroupTask, createCollabGroup, ensureRepositoryProject, formatCollabError,
  collabMemberConversationMessages, GROUP_RUN_LABELS, groupMemberState, hydrateCollabAutomationSettings, listCollabGroups, newCollabRequestId, onCollabChanged,
  probeCollabEngine, repositorySelectOptions, sendCollabGroupMessage, setCollabGroupMember, updateCollabGroup, useCollabAutomationSettings,
} from "../../../services/collaboration";
import { hydrateAutomationPause, useAutomationPause } from "../../../services/automationPauseStore";
import type { CollabAgentGroup, CollabGroupRun } from "../../../types/collaboration";
import { useCollabDirectory } from "../resources/useCollabDirectory";
import { startAdaptiveInterval } from "../../../utils/adaptivePoll";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";
import { CollabGroupScopeFields, CollabGroupSettings, emptyGroupScope } from "./CollabGroupSettings";
import { useGroupHistory } from "./useGroupHistory";
import { ArrowLeftOutlined, TeamOutlined, SettingOutlined, WarningOutlined } from "@ant-design/icons";
import { CollabGroupMessage } from "./CollabGroupMessage";
import { CollabGroupComposer } from "./CollabGroupComposer";
import "../collaboration.css";

function GroupConversation({ inline, title, subtitle, actions, open, onClose, children }: { inline: boolean; title: string; subtitle?: ReactNode; actions?: ReactNode; open: boolean; onClose: () => void; children: ReactNode }) {
  if (inline) return open ? <div className="collab-group-conversation"><header className="collab-group-conversation__header">
    <Button type="text" size="small" icon={<ArrowLeftOutlined />} aria-label="返回对话" title="返回对话" onClick={onClose} />
    <div className="collab-group-conversation__identity"><h2>{title}</h2>{subtitle}</div>
    <div className="collab-group-conversation__actions">{actions}</div>
  </header>{children}</div> : null;
  return <Drawer title={title} extra={actions} open={open} onClose={onClose} width="min(760px, 100vw)">{children}</Drawer>;
}

/** Shared workspace instances are managed here; execution uses the primary window's durable bridge. */
export function CollabGroupsHubSection({ presentation = "hub", groupId, memberAgentId = null, actionRequest, createRepositoryId, onSelectGroup, onCloseConversation, onCancelCreate, onReloadExecutionTranscript }: {
  presentation?: "hub" | "sidebar" | "workspace";
  groupId?: string | null;
  memberAgentId?: string | null;
  actionRequest?: GroupActionRequest | null;
  createRepositoryId?: number | null;
  onSelectGroup?: (id: string) => void;
  onCloseConversation?: () => void;
  onCancelCreate?: () => void;
  onReloadExecutionTranscript?: (sessionId: string) => void | Promise<void>;
}) {
  const { message } = AntApp.useApp();
  const directory = useCollabDirectory(true);
  const automation = useCollabAutomationSettings();
  const pause = useAutomationPause();
  const [groups, setGroups] = useState<CollabAgentGroup[]>([]);
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const selectedId = presentation === "workspace" ? groupId ?? null : localSelectedId;
  const setSelectedId = (id: string | null) => {
    if (presentation === "workspace") { if (id) onSelectGroup?.(id); else onCloseConversation?.(); }
    else setLocalSelectedId(id);
  };
  const [includeArchived, setIncludeArchived] = useState(false);
  const includeArchivedRef = useRef(includeArchived); includeArchivedRef.current = includeArchived;
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [repositoryId, setRepositoryId] = useState<number | null>(null);
  useEffect(() => {
    if (createRepositoryId != null) { setRepositoryId(createRepositoryId); setCreating(true); }
  }, [createRepositoryId]);
  const cancelCreate = () => { setCreating(false); onCancelCreate?.(); };
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [scope, setScope] = useState(emptyGroupScope);
  const [insertRequest, setInsertRequest] = useState<{ id: number; text: string; groupId: string } | null>(null);
  const insertSequence = useRef(0);
  const [modes, setModes] = useState<Record<string, "discuss" | "execute">>({});
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settingsGroup, setSettingsGroup] = useState<CollabAgentGroup | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  useEffect(() => { setMembersOpen(false); setInsertRequest(null); }, [selectedId]);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const editingFromGroup = useRef<string | null>(null);
  const editMember = (agentId: string) => {
    editingFromGroup.current = selectedId;
    setMembersOpen(false);
    setEditingAgent(agentId);
  };
  const operation = useRef(false);
  const mounted = useRef(true);
  const listGeneration = useRef(0);
  const pendingSends = useRef(new Map<string, { key: string; id: string }>());
  const pendingCreate = useRef<{ key: string; id: string } | null>(null);
  const selectedRef = useRef(selectedId); selectedRef.current = selectedId;
  const group = groups.find((g) => g.id === selectedId);
  const handledGroupAction = useRef<number | null>(null);
  useEffect(() => {
    if (!group || !actionRequest || handledGroupAction.current === actionRequest.sequence) return;
    handledGroupAction.current = actionRequest.sequence;
    if (actionRequest.kind === "members") setMembersOpen(true);
    else setSettingsGroup(group);
  }, [group, actionRequest]);
  const history = useGroupHistory(selectedId, group?.requirementId);
  const focusedMember = group?.members.find((member) => member.agentId === memberAgentId) ?? null;
  const visibleMessages = useMemo(() => collabMemberConversationMessages(history.messages, focusedMember?.agentId ?? null), [history.messages, focusedMember?.agentId]);
  const conversationKey = `${selectedId ?? ""}:${focusedMember?.agentId ?? "all"}`;
  const executionSessionId = focusedMember?.sessionId ?? [...history.messages].reverse().flatMap((message) => message.runs ?? []).find((task) => task.agentId === focusedMember?.agentId && task.sessionId)?.sessionId;
  const mode = modes[conversationKey] ?? "execute";
  const available = directory.agents.filter((a) => a.activeRevision > 0 && !["disabled", "archived"].includes(a.status));
  const globallyPaused = pause.global || automation.paused;
  const feedRef = useRef<HTMLDivElement | null>(null);
  const feedPosition = useRef({ groupId: null as string | null, first: 0, last: 0, height: 0, sticky: true });
  const [showExecution, setShowExecution] = useState(true);
  const [executionOverride, setExecutionOverride] = useState<string | null>(null);
  useEffect(() => { setShowExecution(true); setExecutionOverride(null); }, [conversationKey]);
  const inlineExecutionId = executionOverride ?? (focusedMember && showExecution ? executionSessionId : null);
  const [newMessages, setNewMessages] = useState(false);
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const previous = feedPosition.current;
    const first = visibleMessages[0]?.sequence ?? 0;
    const last = visibleMessages[visibleMessages.length - 1]?.sequence ?? 0;
    if (previous.groupId !== conversationKey || previous.sticky) {
      feed.scrollTop = feed.scrollHeight; setNewMessages(false);
    } else if (first && previous.first && first < previous.first) {
      feed.scrollTop += feed.scrollHeight - previous.height;
    } else if (last > previous.last) { setNewMessages(true); }
    feedPosition.current = { groupId: conversationKey, first, last, height: feed.scrollHeight, sticky: previous.groupId !== conversationKey || previous.sticky };
  }, [visibleMessages, conversationKey]);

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
    const stopPolling = startAdaptiveInterval(() => void refresh(), 5000, 30000);
    return () => { disposed = true; unlisten?.(); stopPolling(); listGeneration.current++; };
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
    setSelectedId(created.id); cancelCreate(); setName(""); setAgentIds([]); setScope(emptyGroupScope()); pendingCreate.current = null;
  });
  const send = async (submitted: string) => {
    if (!group || !submitted.trim() || operation.current) throw new Error("群组暂时无法发送，请稍后重试");
    const targetId = group.id;
    const mentions = focusedMember ? [focusedMember.agentId] : [];
    const dispatchKey = `${targetId}:${focusedMember?.agentId ?? "all"}`;
    const key = JSON.stringify({ content: submitted, mode, mentions });
    const previous = pendingSends.current.get(dispatchKey);
    const request = previous?.key === key ? previous : { key, id: newCollabRequestId("group-msg") };
    pendingSends.current.set(dispatchKey, request);
    operation.current = true; setBusy("send");
    try {
      const agents = /^[@＠]/.test(submitted.trim()) ? await listCollabAgents() : [];
      const decision = decideGroupComposerIntent(submitted, mode, agents,
        group.members.map(member => member.agentId), focusedMember?.agentId ?? null);
      if (decision.kind === "error") throw new Error(decision.message);
      if (decision.kind === "direct") {
        const target = agents.find(agent => agent.id === decision.agentId)!;
        const outcome = await dispatchComposerToCollabAgent({ originSessionId: `group:${targetId}`,
          agentId: target.id, agentName: target.name, mode: decision.mode,
          body: decision.body, requirementId: null, attachments: [] });
        message.success(outcome.result.message);
      } else {
        await sendCollabGroupMessage({ groupId: targetId, requestId: request.id,
          content: decision.body,
          mentions: decision.agentId ? [decision.agentId] : [], mode });
      }
      pendingSends.current.delete(dispatchKey);
      if (mounted.current) setSendErrors((errors) => ({ ...errors, [dispatchKey]: "" }));
    } catch (error) {
      const detail = formatCollabError(error);
      if (mounted.current) setSendErrors((errors) => ({ ...errors, [dispatchKey]: detail }));
      throw new Error(detail);
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(null);
    }
    if (mounted.current && selectedRef.current === targetId) await history.refresh();
    await load();
  };
  const controlTask = (task: CollabGroupRun, cancel: boolean) => run(`task-${task.taskId}`, async () => {
    if (!group) return;
    await controlCollabGroupTask(group.id, task.taskId, cancel);
    await history.refresh();
  });
  const openSession = (sessionId: string) => { setMembersOpen(false); setExecutionOverride(sessionId); setShowExecution(true); };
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

  return <section className={`cockpit-hub__recents collab-hub-agents${presentation === "workspace" ? " collab-group-workspace" : ""}`} aria-label="智能体群组">
    {presentation !== "workspace" && <><div className="collab-hub-agents__head">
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
        <span className="cockpit-hub__recent-meta">{g.members.length} 位成员 · {g.repositoryId != null ? (directory.repositories.find((r) => r.id === g.repositoryId)?.name ?? `仓库 #${g.repositoryId}`) : "全局协作空间"}</span>
      </button>
    </li>)}</ul>
    </>}
    {presentation === "workspace" && error && <Alert type="error" title={error} action={<Button onClick={() => void load()}>重试加载</Button>} />}
    <Modal title="创建智能体群组" open={creating} onCancel={cancelCreate} onOk={() => void create()} confirmLoading={busy === "create"}
      width="min(860px, calc(100vw - 32px))" okText="创建并保活" cancelText="取消" okButtonProps={{ disabled: !name.trim() || repositoryId == null || !agentIds.length }}>
      <Space orientation="vertical" style={{ width: "100%" }} size="middle">
        <Input aria-label="群组名称" placeholder="群组名称" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <Select disabled={presentation === "workspace"} aria-label="共同工作范围" placeholder="选择共同工作范围" style={{ width: "100%" }} value={repositoryId} options={repositorySelectOptions(directory.repositories, directory.projects)} onChange={setRepositoryId} />
        <Select aria-label="群组智能体" mode="multiple" placeholder="选择已发布的智能体（可只选一位）" style={{ width: "100%" }} value={agentIds} options={available.map((a) => ({ value: a.id, label: a.name }))} onChange={setAgentIds} />
        <Space wrap><Typography.Text type="secondary">创建独立身份，配置能力并发布后即可加入群组。</Typography.Text><Button size="small" onClick={() => setCreatingAgent(true)}>创建智能体</Button></Space>
        {!available.length && <Alert type="info" title="还没有已发布的智能体。创建后在配置面板发布一个版本，无需先做仓库绑定。" />}
        <Collapse items={[{ key: "scope", label: "工作范围的共享指令、技能与 MCP", children:
          <CollabGroupScopeFields scope={scope} onChange={setScope} repositories={directory.repositories.filter((r) => r.id === repositoryId)} /> }]} />
      </Space>
    </Modal>
    <GroupConversation inline={presentation === "workspace"} title={focusedMember ? `${focusedMember.name} · ${group?.name}` : group?.name ?? "群组"}
      subtitle={group && <span className="collab-group-conversation__scope"><i className={group.status === "paused" || globallyPaused || group.archivedAt ? "is-paused" : ""} />{group.repositoryId != null ? (directory.repositories.find((r) => r.id === group.repositoryId)?.name ?? `仓库 #${group.repositoryId}`) : "全局协作空间"}{group.archivedAt ? " · 已归档" : group.status === "paused" || globallyPaused ? " · 已暂停" : ""}</span>}
      actions={group && <>{focusedMember && <span id={`member-automation-actions-${focusedMember.agentId}`} />}{executionOverride && !focusedMember && <Button type="text" size="small" onClick={() => setExecutionOverride(null)}>返回群聊</Button>}{focusedMember && <><Button size="small" type="text" onClick={() => onSelectGroup?.(group.id)}>返回群聊</Button>{executionSessionId && <Button size="small" type="text" onClick={() => { setExecutionOverride(null); setShowExecution(!showExecution); }}>{inlineExecutionId ? "查看回复" : "查看执行"}</Button>}</>}<Button type="text" size="small" icon={<TeamOutlined />} aria-label="群成员与运行状态" onClick={() => setMembersOpen(true)}>{group.members.length}</Button>{!group.archivedAt && <Button type="text" size="small" icon={<SettingOutlined />} title={focusedMember ? "成员配置" : "群组设置"} aria-label={focusedMember ? `配置 ${focusedMember.name}` : "群组设置"} onClick={() => focusedMember ? editMember(focusedMember.agentId) : setSettingsGroup(group)} />}</>}
      open={selectedId != null} onClose={() => setSelectedId(null)}>
      {!group && selectedId && <Alert type="info" title={error ?? "正在加载群组…"} action={<Button onClick={() => void load()}>刷新</Button>} />}
      {focusedMember && <AgentAutomationHeader agentId={focusedMember.agentId} actionsTargetId={`member-automation-actions-${focusedMember.agentId}`} />}
      {group && <div className="collab-group-chat">
        {globallyPaused && <Alert type="warning" showIcon title="调度已暂停，消息会保留排队。" />}
        {group.status === "paused" && !globallyPaused && <Alert type="info" showIcon title="群组已暂停，恢复后继续处理排队消息。" action={<Button size="small" disabled={busy != null} onClick={() => void run("control", async () => { await controlCollabGroup(group.id, false); })}>恢复群组</Button>} />}
        {group.members.some((m) => m.blockReasons?.length) && <button className="collab-group-chat__notice" onClick={() => setMembersOpen(true)}><WarningOutlined /><span>{group.members.filter((m) => m.blockReasons?.length).length} 位成员待配置</span><span className="collab-group-chat__notice-action">查看详情</span></button>}
        {!group.members.length && !group.archivedAt && <Alert type="info" showIcon title="添加智能体，开始群组协作。" action={<Button size="small" onClick={() => setMembersOpen(true)}>添加成员</Button>} />}
        {history.error && <Alert type="error" title={history.error} action={<Button onClick={() => void history.refresh()}>重试消息加载</Button>} />}
        {inlineExecutionId ? <CollabMemberExecution sessionId={inlineExecutionId} onReload={onReloadExecutionTranscript} /> : <>
        <div ref={feedRef} className="collab-group-messages" onScroll={() => {
          const el = feedRef.current; if (!el) return;
          feedPosition.current.sticky = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (feedPosition.current.sticky) setNewMessages(false);
        }} role="log" aria-label="群消息" aria-busy={history.loading}>
          {history.hasOlder && <Button size="small" block loading={history.loading} onClick={() => void history.loadOlder()}>加载更早消息</Button>}
          {visibleMessages.map((m) => <CollabGroupMessage key={m.id} message={m}
            senderName={m.senderName ?? (m.senderAgentId ? group.members.find((a) => a.agentId === m.senderAgentId)?.name ?? "已离群成员" : "你")} />)}
          {!visibleMessages.length && (history.loading ? <Spin /> : !history.error ? <div className="collab-group-chat__empty"><div className="collab-group-chat__empty-mark" aria-hidden="true">@</div><h3>{focusedMember ? `${focusedMember.name} 的回复会话` : "开始一次协作"}</h3><p>{focusedMember ? "当前记录中还没有该成员的回复" : "发送问题，让群成员一起处理。"}</p><span>{focusedMember ? "在下方发送消息，默认交给该成员处理" : "@ 指定成员，或直接发送给全体成员"}</span></div> : null)}
        </div>
        {newMessages && <Button size="small" onClick={() => { const feed = feedRef.current; if (feed) { feed.scrollTop = feed.scrollHeight; feedPosition.current.sticky = true; setNewMessages(false); } }}>查看最新消息</Button>}
        </>}
        {!group.archivedAt && <div className="collab-group-chat__composer">
          {sendErrors[conversationKey] && <div className="collab-group-chat__send-error" role="alert">{sendErrors[conversationKey]} · 内容已保留，可重试</div>}
          <CollabGroupComposer key={conversationKey} group={group} targetMember={focusedMember} repository={directory.repositories.find((repository) => repository.id === group.repositoryId)}
            mode={mode} onModeChange={(value) => setModes((previous) => ({ ...previous, [conversationKey]: value }))}
            onSend={send} disabled={busy != null || !group.members.length} insertRequest={insertRequest?.groupId === group.id ? insertRequest : null} />
        </div>}
        <Drawer title="群成员与运行状态" open={membersOpen} onClose={() => setMembersOpen(false)} width="min(460px, 100vw)">
          <div className="collab-group-management">
        <Space wrap>
          <Tag>{group.archivedAt ? "已归档" : group.status === "paused" ? "已暂停" : globallyPaused ? "调度暂停" : "保活中"}</Tag>
          {!group.archivedAt && <>
            <Button aria-label={group.status === "paused" ? "恢复保活" : "暂停群组"} disabled={busy != null} onClick={() => void run("control", async () => { await controlCollabGroup(group.id, group.status !== "paused"); })}>{group.status === "paused" ? "恢复保活" : "暂停群组"}</Button>
            <Button aria-label="群组设置" disabled={busy != null} onClick={() => setSettingsGroup(group)}>群组设置</Button>
            <Button disabled={busy != null} onClick={() => void run("probe", async () => { await probeCollabEngine(); message.success("运行环境检查已更新"); })}>检查运行环境</Button>
          </>}
        </Space>
        <Typography.Text className="collab-group-path" type="secondary">工作范围：{group.repositoryId != null ? (directory.repositories.find((r) => r.id === group.repositoryId)?.path ?? `仓库 #${group.repositoryId}`) : "全局协作空间（各成员使用独立 Bot 工作区）"}</Typography.Text>
        {globallyPaused && <Alert type="warning" showIcon title="自动化全局调度暂停中，恢复群组不会解除全局暂停。消息已保留。" />}
        {group.archivedAt && <Alert type="info" title="群组已归档，消息和执行历史保留可查。" />}
        {!group.members.length && <Alert type="warning" title="群中暂无成员，添加成员后即可发送问题。" />}
        <Typography.Paragraph type="secondary">修改配置会更新该智能体的共享配置；保存后，后续任务使用更新后的配置。</Typography.Paragraph>
        <div aria-label="群成员">{group.members.map((m) => <div key={m.instanceId} className="collab-group-member">
          <div className="collab-group-member-info"><Button type="link" size="small" onClick={() => editMember(m.agentId)}>{m.name}</Button><Tag>{groupMemberState(group, m)}</Tag>
            {!!m.pendingCount && <Typography.Text type="secondary">{m.pendingCount} 项待办</Typography.Text>}
            {!!(m.blockReasons?.length || m.degradations?.length) && <Collapse size="small" ghost items={[{ key: "diagnostics", label: "配置诊断", children: <>
              {m.blockReasons?.map((reason, index) => <Typography.Paragraph type="warning" key={`block-${index}`}>{reason}</Typography.Paragraph>)}
              {m.degradations?.map((reason, index) => <Typography.Paragraph type="secondary" key={`degrade-${index}`}>{reason}</Typography.Paragraph>)}
            </> }]} />}
            {history.messages.some((message) => message.runs?.some((task) => task.agentId === m.agentId)) && <Collapse size="small" ghost items={[{ key: "tasks", label: "处理记录", children: Array.from(new Map(history.messages.flatMap((message) => message.runs ?? []).filter((task) => task.agentId === m.agentId).map((task) => [task.taskId, task])).values()).map(renderRun) }]} />}
            {m.taskState === "failed" && m.taskError && <Typography.Paragraph type="danger" style={{ marginBottom: 0 }}>{m.taskError}</Typography.Paragraph>}
          </div>
          {!group.archivedAt && <Space wrap><Button size="small" aria-label={`修改 ${m.name} 的配置`} onClick={() => editMember(m.agentId)}>修改配置</Button><Button size="small" onClick={() => { setInsertRequest({ id: ++insertSequence.current, text: `@${m.name} `, groupId: group.id }); setMembersOpen(false); }}>@成员</Button>
            <Button size="small" danger disabled={busy != null} onClick={() => void run("member", async () => { await setCollabGroupMember(group.id, m.agentId, false); })}>移出</Button></Space>}
        </div>)}</div>
        {!group.archivedAt && <Select aria-label="添加群成员" placeholder="添加已发布的智能体" value={null} style={{ width: "100%" }} disabled={busy != null}
          options={available.filter((a) => !group.members.some((m) => m.agentId === a.id)).map((a) => ({ value: a.id, label: a.name }))}
          onChange={(id: string) => void run("member", async () => { await setCollabGroupMember(group.id, id, true); })} />}

          {!group.archivedAt && <div className="collab-group-management__archive">          <Popconfirm title="归档群组？" description="停止待办并保留全部消息和执行历史。" okText="归档" cancelText="取消" onConfirm={() => run("archive", async () => { await archiveCollabGroup(group.id); includeArchivedRef.current = true; setIncludeArchived(true); })}>
            <Button size="small" danger disabled={busy != null}>归档群组</Button>
          </Popconfirm></div>}
          </div>
        </Drawer>
      </div>}
    </GroupConversation>
    <CollabGroupSettings group={settingsGroup} repositories={directory.repositories} busy={busy === "settings"} onClose={() => setSettingsGroup(null)} onSave={(input) => run("settings", async () => { await updateCollabGroup(input); setSettingsGroup(null); })} />
    <CollabAgentCreateModal open={creatingAgent} onClose={() => setCreatingAgent(false)} onCreated={(id) => { setCreatingAgent(false); setEditingAgent(id); }} />
    <CollabAgentEditorDrawer open={editingAgent != null} agentId={editingAgent} onClose={() => {
      setEditingAgent(null);
      if (editingFromGroup.current === selectedRef.current && selectedRef.current) setMembersOpen(true);
      editingFromGroup.current = null;
      void load();
    }} onDuplicated={setEditingAgent} />
  </section>;
}
