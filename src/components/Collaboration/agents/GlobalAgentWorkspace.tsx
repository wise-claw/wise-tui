import { lazyWithRetry } from "../../../utils/lazyWithRetry";
import { WindowChromeDragUnderlay } from "../../shared/WindowChromeDragUnderlay";
import { resetOverlayDragCursorOnInteractiveHover } from "../../../services/windowChromeDrag";
import { AgentAutomationHeader } from "../automation/GlobalAgentAutomations";
import { useAgentRegistryCodexAvailable } from "../../../hooks/useAgentRegistryCodexAvailable";
import { useAgentRegistryCursorAvailable } from "../../../hooks/useAgentRegistryCursorAvailable";
import { useAgentRegistryGeminiAvailable } from "../../../hooks/useAgentRegistryGeminiAvailable";
import { useAgentRegistryOpencodeAvailable } from "../../../hooks/useAgentRegistryOpencodeAvailable";
import { useAgentRegistryQoderAvailable } from "../../../hooks/useAgentRegistryQoderAvailable";
import { useAgentRegistryDeepseekAvailable } from "../../../hooks/useAgentRegistryDeepseekAvailable";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { App, Alert, Button } from "antd";
import { ClearOutlined, CloseOutlined, SettingOutlined } from "@ant-design/icons";
import { dispatchCollabIntent, listCollabAgents, formatCollabError, getCollabAgent, getCollabAgentRevision, getCollabRequirementSnapshot, listCollabRequirements, newCollabRequestId, onCollabChanged } from "../../../services/collaboration";
import { decideCollabComposerIntent, DEFAULT_COLLAB_COMPOSER_SELECTION } from "../../../services/collaboration/composerIntent";
import type { ClaudeMessage, ClaudeSession } from "../../../types";
import type { CollabAgentProfile, CollabRequirementSnapshot } from "../../../types/collaboration";
import { closeRepositoryGroup, useGroupNavigation } from "../../../stores/collabGroupNavigationStore";
import { useClaudeSessionsLiveSnapshot } from "../../../stores/claudeSessionsLiveStore";
import { ExecutionEngineStatusBar } from "../../ClaudeSessions/ExecutionEngineStatusBar";
import { ClaudeSessionMessagesColumn } from "../../ClaudeSessions/ClaudeSessionMessagesColumn";
import { ClaudeChatQuickActionsChrome } from "../../ClaudeSessions/ClaudeChatQuickActionsChrome";
import { ComposerRegion } from "../../ClaudeChatInput/composer-region";
import { ComposerRuntimeSettingsTrigger } from "../../ClaudeChatInput/ComposerRuntimeSettingsTrigger";
import { resolveEngineSwitchComposerModel } from "../../../utils/newSessionComposerDefaults";
import type { SessionExecutionEngine } from "../../../constants/sessionExecutionEngine";
import { ComposerModelPicker } from "../../ClaudeChatInput/ComposerModelPicker";
import { normalizeSessionExecutionEngine } from "../../../constants/sessionExecutionEngine";
import "./GlobalAgentWorkspace.css";
const Editor = lazyWithRetry(() => import("./CollabAgentEditorDrawer").then(m => ({ default: m.CollabAgentEditorDrawer })));
const noop = () => {};

function AgentWorkspace({ agentId, projectContext }: { agentId: string; projectContext?: string | null }) {
  const { message } = App.useApp();
  const codexAvailable = useAgentRegistryCodexAvailable();
  const cursorAvailable = useAgentRegistryCursorAvailable();
  const geminiAvailable = useAgentRegistryGeminiAvailable();
  const opencodeAvailable = useAgentRegistryOpencodeAvailable();
  const qoderAvailable = useAgentRegistryQoderAvailable();
  const deepseekAvailable = useAgentRegistryDeepseekAvailable();

  const [agent, setAgent] = useState<CollabAgentProfile | null>(null);
  const [allRuns, setRuns] = useState<CollabRequirementSnapshot[]>([]);
  const [hiddenRunIds, setHiddenRunIds] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem(`wise.globalAgent.hiddenRuns.${agentId}`) ?? "[]") as string[]); } catch { return new Set(); } });
  const [conversationIndex, setConversationIndex] = useState(0);
  useEffect(() => { localStorage.setItem(`wise.globalAgent.hiddenRuns.${agentId}`, JSON.stringify([...hiddenRunIds])); }, [agentId, hiddenRunIds]);
  const runs = useMemo(() => allRuns.filter(run => !hiddenRunIds.has(run.requirement.id)), [allRuns, hiddenRunIds]);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtimeConfig, setRuntimeConfig] = useState<{ engine: string; model: string | null } | null>(null);
  const [engineOverride, setEngineOverride] = useState<SessionExecutionEngine>();
  const [modelOverride, setModelOverride] = useState<string | undefined>();
  const liveSessions = useClaudeSessionsLiveSnapshot();
  const reload = useCallback(async () => {
    try {
      const [data, requirements] = await Promise.all([getCollabAgent(agentId), listCollabRequirements(null, true)]);
      const relevant = requirements.filter(r => r.ownerAgentId === agentId).sort((a, b) => a.createdAt - b.createdAt);
      const snapshots = await Promise.all(relevant.map(r => getCollabRequirementSnapshot(r.id)));
      const config = data.profile.activeRevision > 0 ? (await getCollabAgentRevision(agentId, data.profile.activeRevision)).config : data.profile.draft;
      setRuntimeConfig({ engine: config.engineId, model: config.model });
      setAgent(data.profile); setRuns(snapshots); setError(null);
    } catch (e) { setError(formatCollabError(e)); }
  }, [agentId]);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void reload();
    void onCollabChanged(() => void reload()).then(fn => { if (disposed) fn(); else off = fn; });
    return () => { disposed = true; off?.(); };
  }, [reload]);
  const session = useMemo<ClaudeSession>(() => {
    const messages: ClaudeMessage[] = [];
    let id = 0;
    let streaming = false;
    for (const run of runs) {
      messages.push({ id: ++id, role: "user", content: run.requirement.body, parts: [], timestamp: run.requirement.createdAt });
      for (const attempt of run.attempts) {
        const live = attempt.sessionId ? liveSessions.find(s => s.id === attempt.sessionId || s.claudeSessionId === attempt.sessionId) : undefined;
        if (live && (live.status === "running" || live.status === "connecting")) streaming = true;
        const responses = live?.messages.filter(m => m.role === "assistant") ?? [];
        if (responses.length) {
          for (const response of responses) messages.push({ ...response, id: ++id });
        } else {
          const result = attempt.resultJson as { reply?: unknown } | null;
          if (typeof result?.reply === "string" && result.reply.trim()) messages.push({ id: ++id, role: "assistant", content: result.reply, parts: [], timestamp: attempt.finishedAt ?? attempt.createdAt });
        }
      }
    }
    return { id: `global-agent:${agentId}:${conversationIndex}`, claudeSessionId: null, repositoryPath: "", repositoryName: agent?.name ?? "智能体", model: modelOverride === undefined ? runtimeConfig?.model ?? "default" : modelOverride || "default", executionEngine: engineOverride ?? normalizeSessionExecutionEngine(runtimeConfig?.engine), status: streaming ? "running" : "idle", messages, createdAt: 0, pendingPrompt: "" };
  }, [agentId, conversationIndex, agent?.name, runs, liveSessions, modelOverride, runtimeConfig, engineOverride]);
  const latestAttempt = useMemo(() => runs.flatMap(run => run.attempts)
    .reduce<(typeof runs)[number]["attempts"][number] | undefined>((latest, attempt) =>
      !latest || attempt.createdAt > latest.createdAt ? attempt : latest, undefined), [runs]);
  const executionSession = latestAttempt?.sessionId
    ? liveSessions.find(s => s.id === latestAttempt.sessionId || s.claudeSessionId === latestAttempt.sessionId)
    : undefined;
  const turnTiming = executionSession?.turnTiming ?? (latestAttempt?.startedAt != null &&
    (latestAttempt.finishedAt != null || ["claimed", "running", "stop_requested", "stop_pending"].includes(latestAttempt.state))
    ? { startedAt: latestAttempt.startedAt, completedAt: latestAttempt.finishedAt }
    : undefined);
  const send = async (body: string) => {
    if (!body.trim() || busy) return;
    setBusy(true);
    try {
      const decision = decideCollabComposerIntent({
        text: body,
        selection: DEFAULT_COLLAB_COMPOSER_SELECTION,
        agents: await listCollabAgents(),
        sessionRequirements: [],
      });
      if (decision.kind === "error") throw new Error(decision.message);
      const targetId = decision.kind === "dispatch" ? decision.agentId : agentId;
      await dispatchCollabIntent({ requestId: newCollabRequestId("global"), agentId: targetId,
        projectContext: targetId === agentId ? projectContext : undefined, mode: "execute",
        body: decision.kind === "dispatch" ? decision.body : body.trim(),
        modelOverride: targetId === agentId ? modelOverride : undefined,
        engineOverride: targetId === agentId ? engineOverride : undefined });
      if (targetId !== agentId) message.success("已发送给所选智能体");
      await reload();
    } catch (e) { message.error(formatCollabError(e)); throw e; }
    finally { setBusy(false); }
  };
  return <div className="global-agent-workspace__content app-claude-chat">
    <div className="global-agent-workspace__heading" onPointerOver={event => resetOverlayDragCursorOnInteractiveHover(event.target)}><WindowChromeDragUnderlay className="global-agent-workspace__drag" /><strong>{agent?.name ?? "全局智能体"}</strong><div><span id={`agent-automation-actions-${agentId}`} /><Button type="text" icon={<SettingOutlined />} onClick={() => setEditing(true)} aria-label="配置智能体" /><Button type="text" aria-label="关闭智能体" icon={<CloseOutlined />} onClick={closeRepositoryGroup} /></div></div>
    <AgentAutomationHeader agentId={agentId} actionsTargetId={`agent-automation-actions-${agentId}`} />
    {error && <Alert type="error" message={error} action={<Button onClick={() => void reload()}>重试</Button>} />}
    {agent && agent.status !== "enabled" && <Alert type="info" showIcon message="启用智能体后，即可直接交给它执行任务。" />}
    {runs.length === 0 && !error ? <div className="global-agent-workspace__empty">
      <div className="global-agent-workspace__empty-icon" aria-hidden>✦</div>
      <h2>你好，我是{agent?.name ?? "智能体"}</h2>
      <p>{agent?.description || "告诉我你想完成的任务，我会帮你处理。"}</p>
      <div className="global-agent-workspace__suggestions">
        {["介绍一下你能做什么", "帮我整理今天的工作重点"].map(prompt => <Button key={prompt} disabled={agent?.status !== "enabled" || busy} onClick={() => void send(prompt).catch(() => {})}>{prompt}</Button>)}
      </div>
    </div> : <ClaudeSessionMessagesColumn session={session} listVariant="chat" />}
    <div className="app-claude-chat-bottom">
      <ClaudeChatQuickActionsChrome extraTrailingSlot={<button type="button" className="app-session-quick-pill" disabled={busy || session.status === "running" || runs.length === 0} onClick={() => { setHiddenRunIds(new Set(allRuns.map(run => run.requirement.id))); setConversationIndex(index => index + 1); }} title="清空当前会话消息，任务记录和自动化配置保留"><ClearOutlined /><span>清空会话</span></button>} sessionId={session.id} composerSessionBusyWithoutEnqueue={busy || agent?.status !== "enabled"} onCreateNewSession={() => { setHiddenRunIds(new Set(allRuns.map(run => run.requirement.id))); setConversationIndex(index => index + 1); }} />
      <ComposerRegion key={session.id} session={session} draftBucketKey={session.id}
      onExecute={noop} onSessionModelChange={noop} onCancel={noop} todos={[]} questionRequest={null} permissionRequest={null} followupItems={[]} revertItems={[]}
      respondQuestionAt={noop} dismissQuestionAt={noop} onRespondToPermission={noop} onSendFollowup={noop} onRestoreRevert={noop}
      conversationTarget={{ onSend: send, disabled: agent?.status !== "enabled" || busy, insertRequest: null, placeholder: "输入消息，Enter 发送，Shift+Enter 换行", footer: runtimeConfig && <><ComposerRuntimeSettingsTrigger codexAvailable={codexAvailable} cursorAvailable={cursorAvailable} geminiAvailable={geminiAvailable} opencodeAvailable={opencodeAvailable} qoderAvailable={qoderAvailable} deepseekAvailable={deepseekAvailable} engine={session.executionEngine!} onEngineChange={engine => { setModelOverride(resolveEngineSwitchComposerModel(engine, session.model, session.executionEngine!)); setEngineOverride(engine); }} disabled={busy || session.status === "running"} /><ComposerModelPicker session={session} sessionExecutionEngine={session.executionEngine!} model={session.model} onModelChange={model => setModelOverride(model === "default" ? "" : model)} disabled={busy} /></> }} />
      <ExecutionEngineStatusBar engine={session.executionEngine!} turnTiming={turnTiming} session={executionSession} showUnavailableContext />
    </div>
    {editing && <Suspense fallback={null}><Editor open agentId={agentId} onClose={() => { setEditing(false); void reload(); }} /></Suspense>}
  </div>;
}
export function GlobalAgentWorkspace({ parked = false }: { parked?: boolean }) {
  const state = useGroupNavigation();
  if (!state.globalAgentId) return null;
  return <div className={`global-agent-workspace-layer${parked ? " app-workspace-layer--parked" : ""}`}><AgentWorkspace key={state.globalAgentId} agentId={state.globalAgentId} projectContext={state.agentProjectContext} /></div>;
}
