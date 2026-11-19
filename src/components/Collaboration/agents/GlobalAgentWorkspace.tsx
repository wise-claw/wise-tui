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
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Alert, Button, Drawer, Empty, Space, Tag, Tooltip, Typography } from "antd";
import {
  CloseOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  ReloadOutlined,
  SettingOutlined,
  ClockCircleOutlined,
  ThunderboltOutlined,
  MessageOutlined,
} from "@ant-design/icons";
import {
  controlCollabRequirement,
  dispatchCollabIntent,
  formatCollabError,
  getCollabAgent,
  getCollabAgentRevision,
  getCollabRequirementSnapshot,
  listCollabAgents,
  listCollabRequirements,
  newCollabRequestId,
  onCollabChanged,
  requestCollabStop,
  setCollabAgentStatus,
} from "../../../services/collaboration";
import { cancelClaudeExecution } from "../../../services/claude";
import { openInFinder } from "../../../services/repository";
import { decideCollabComposerIntent, DEFAULT_COLLAB_COMPOSER_SELECTION } from "../../../services/collaboration/composerIntent";
import type { ClaudeSession } from "../../../types";
import type { CollabAgentProfile, CollabRequirementSnapshot, CollabRequirementSummary } from "../../../types/collaboration";
import { closeRepositoryGroup, useGroupNavigation } from "../../../stores/collabGroupNavigationStore";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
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
import {
  buildGlobalAgentStarterPrompts,
  buildGlobalAgentTimeline,
  conversationStorageKey,
  extractAutomationMeta,
  legacyHiddenRunsStorageKey,
  parseGlobalAgentConversationState,
} from "./globalAgentWorkspaceState";
import "./GlobalAgentWorkspace.css";

const Editor = lazyWithRetry(() => import("./CollabAgentEditorDrawer").then((m) => ({ default: m.CollabAgentEditorDrawer })));
const noop = () => {};
const RECENT_SNAPSHOT_WINDOW = 30;
const RELOAD_DEBOUNCE_MS = 150;

function formatRunStatusTag(summary: CollabRequirementSummary): { label: string; color?: string } {
  if (summary.controlStatus === "cancelled") return { label: "已停止" };
  if (summary.counts.activeAttempts > 0 || (summary.counts.byState.running ?? 0) > 0) {
    return { label: "运行中", color: "processing" };
  }
  if ((summary.counts.byState.ready ?? 0) > 0) {
    return { label: "排队中", color: "processing" };
  }
  if ((summary.counts.byState.failed ?? 0) > 0) {
    return { label: "未完成", color: "error" };
  }
  if (summary.businessStatus === "done" || summary.stage === "done") {
    return { label: "已完成", color: "success" };
  }
  return { label: summary.businessStatus };
}

function AgentWorkspace({ agentId, projectContext }: { agentId: string; projectContext?: string | null }) {
  const { message } = App.useApp();
  const codexAvailable = useAgentRegistryCodexAvailable();
  const cursorAvailable = useAgentRegistryCursorAvailable();
  const geminiAvailable = useAgentRegistryGeminiAvailable();
  const opencodeAvailable = useAgentRegistryOpencodeAvailable();
  const qoderAvailable = useAgentRegistryQoderAvailable();
  const deepseekAvailable = useAgentRegistryDeepseekAvailable();

  const [agent, setAgent] = useState<CollabAgentProfile | null>(null);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [allSummaries, setAllSummaries] = useState<CollabRequirementSummary[]>([]);
  const [allRuns, setRuns] = useState<CollabRequirementSnapshot[]>([]);
  const [conversationState, setConversationState] = useState(() =>
    parseGlobalAgentConversationState(
      localStorage.getItem(conversationStorageKey(agentId)),
      localStorage.getItem(legacyHiddenRunsStorageKey(agentId)),
    ),
  );
  const [conversationIndex, setConversationIndex] = useState(0);
  const [dismissedFailureId, setDismissedFailureId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [stopping, setStopping] = useState(false);

  const hiddenRunIds = useMemo(() => new Set(conversationState.hiddenRunIds), [conversationState.hiddenRunIds]);

  useEffect(() => {
    try {
      localStorage.setItem(conversationStorageKey(agentId), JSON.stringify(conversationState));
    } catch {
      // ignore quota errors
    }
  }, [agentId, conversationState]);

  const runs = useMemo(() => allRuns.filter((run) => !hiddenRunIds.has(run.requirement.id)), [allRuns, hiddenRunIds]);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtimeConfig, setRuntimeConfig] = useState<{ engine: string; model: string | null } | null>(null);
  const [engineOverride, setEngineOverride] = useState<SessionExecutionEngine>();
  const [modelOverride, setModelOverride] = useState<string | undefined>();
  const liveSessions = useClaudeSessionsLiveSnapshot();

  const reloadSeqRef = useRef(0);
  const hiddenRunIdsRef = useRef(hiddenRunIds);
  hiddenRunIdsRef.current = hiddenRunIds;

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const [data, requirements] = await Promise.all([getCollabAgent(agentId), listCollabRequirements(null, true)]);
      if (seq !== reloadSeqRef.current) return;
      const relevant = requirements
        .filter((r) => r.ownerAgentId === agentId)
        .sort((a, b) => a.createdAt - b.createdAt);
      // Fetch snapshots only for the recent window plus any currently visible older runs to avoid N+1 IPC storms.
      const hidden = hiddenRunIdsRef.current;
      const recentSlice = relevant.slice(-RECENT_SNAPSHOT_WINDOW);
      const recentIds = new Set(recentSlice.map((r) => r.id));
      const extraVisible = relevant.filter((r) => !recentIds.has(r.id) && !hidden.has(r.id));
      const toFetch = [...extraVisible, ...recentSlice];
      const snapshots = await Promise.all(toFetch.map((r) => getCollabRequirementSnapshot(r.id)));
      const config =
        data.profile.activeRevision > 0
          ? (await getCollabAgentRevision(agentId, data.profile.activeRevision)).config
          : data.profile.draft;
      if (seq !== reloadSeqRef.current) return;
      setRuntimeConfig({ engine: config.engineId, model: config.model });
      setAgent(data.profile);
      setWorkspacePath(data.workspacePath ?? data.configPath ?? null);
      setAllSummaries(relevant);
      setRuns(snapshots);
      setError(null);
    } catch (e) {
      if (seq === reloadSeqRef.current) {
        setError(formatCollabError(e));
      }
    }
  }, [agentId]);

  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    let timer: number | undefined;
    const scheduleReload = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed) void reload();
      }, RELOAD_DEBOUNCE_MS);
    };
    void reload();
    void onCollabChanged(() => scheduleReload()).then((fn) => {
      if (disposed) fn();
      else off = fn;
    });
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      off?.();
    };
  }, [reload]);

  const timeline = useMemo(() => buildGlobalAgentTimeline(runs, liveSessions), [runs, liveSessions]);

  const session = useMemo<ClaudeSession>(
    () => ({
      id: `global-agent:${agentId}:${conversationIndex}`,
      claudeSessionId: null,
      repositoryPath: workspacePath ?? "",
      repositoryName: agent?.name ?? "智能体",
      model: modelOverride === undefined ? runtimeConfig?.model ?? "default" : modelOverride || "default",
      executionEngine: engineOverride ?? normalizeSessionExecutionEngine(runtimeConfig?.engine),
      status: timeline.isActive || busy ? "running" : "idle",
      messages: timeline.messages,
      createdAt: 0,
      pendingPrompt: "",
    }),
    [agentId, conversationIndex, workspacePath, agent?.name, modelOverride, runtimeConfig, engineOverride, timeline.isActive, timeline.messages, busy],
  );

  const latestAttempt = useMemo(
    () =>
      runs
        .flatMap((run) => run.attempts)
        .reduce<(typeof runs)[number]["attempts"][number] | undefined>(
          (latest, attempt) => (!latest || attempt.createdAt > latest.createdAt ? attempt : latest),
          undefined,
        ),
    [runs],
  );
  const executionSession = latestAttempt?.sessionId
    ? liveSessions.find((s) => s.id === latestAttempt.sessionId || s.claudeSessionId === latestAttempt.sessionId)
    : undefined;
  const turnTiming =
    executionSession?.turnTiming ??
    (latestAttempt?.startedAt != null &&
    (latestAttempt.finishedAt != null ||
      ["claimed", "running", "stop_requested", "stop_pending"].includes(latestAttempt.state))
      ? { startedAt: latestAttempt.startedAt, completedAt: latestAttempt.finishedAt }
      : undefined);

  const send = useCallback(
    async (body: string) => {
      if (!body.trim() || busy) return;
      setBusy(true);
      setDismissedFailureId(null);
      try {
        const decision = decideCollabComposerIntent({
          text: body,
          selection: DEFAULT_COLLAB_COMPOSER_SELECTION,
          agents: await listCollabAgents(),
          sessionRequirements: [],
        });
        if (decision.kind === "error") throw new Error(decision.message);
        const targetId = decision.kind === "dispatch" ? decision.agentId : agentId;
        await dispatchCollabIntent({
          requestId: newCollabRequestId("global"),
          agentId: targetId,
          projectContext: targetId === agentId ? projectContext : undefined,
          mode: "execute",
          body: decision.kind === "dispatch" ? decision.body : body.trim(),
          modelOverride: targetId === agentId ? modelOverride : undefined,
          engineOverride: targetId === agentId ? engineOverride : undefined,
          conversationSinceMs: targetId === agentId ? conversationState.conversationSinceMs : undefined,
        });
        if (targetId !== agentId) message.success("已发送给所选智能体");
        await reload();
      } catch (e) {
        message.error(formatCollabError(e));
        throw e;
      } finally {
        setBusy(false);
      }
    },
    [agentId, busy, conversationState.conversationSinceMs, engineOverride, message, modelOverride, projectContext, reload],
  );

  const handleCancel = useCallback(async () => {
    if (stopping || !timeline.activeRun) return;
    setStopping(true);
    try {
      const ops: Promise<unknown>[] = [];
      if (timeline.activeAttempt) {
        ops.push(requestCollabStop(timeline.activeAttempt.id, "user_stopped").catch(() => undefined));
        if (timeline.activeAttempt.sessionId) {
          ops.push(cancelClaudeExecution(timeline.activeAttempt.sessionId).catch(() => undefined));
        }
      }
      ops.push(
        controlCollabRequirement({
          requestId: newCollabRequestId("cancel"),
          requirementId: timeline.activeRun.requirement.id,
          action: "cancel",
        }),
      );
      await Promise.all(ops);
      message.info("已停止当前任务");
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setStopping(false);
    }
  }, [message, reload, stopping, timeline.activeAttempt, timeline.activeRun]);

  const handleNewConversation = useCallback(() => {
    const now = Date.now();
    const allIds = Array.from(new Set([...conversationState.hiddenRunIds, ...allSummaries.map((r) => r.id), ...allRuns.map((r) => r.requirement.id)]));
    setConversationState({ hiddenRunIds: allIds, conversationSinceMs: now });
    setConversationIndex((index) => index + 1);
    setDismissedFailureId(null);
  }, [allRuns, allSummaries, conversationState.hiddenRunIds]);

  const handleRestoreRun = useCallback(
    (requirementId: string) => {
      setConversationState((prev) => ({
        ...prev,
        hiddenRunIds: prev.hiddenRunIds.filter((id) => id !== requirementId),
      }));
      setHistoryOpen(false);
      void reload();
    },
    [reload],
  );

  const handleEnableAgent = useCallback(async () => {
    if (!agent || enabling) return;
    setEnabling(true);
    try {
      await setCollabAgentStatus(agent.id, "enable", agent.rowVersion);
      message.success(`已启用「${agent.name}」`);
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setEnabling(false);
    }
  }, [agent, enabling, message, reload]);

  const starterPrompts = useMemo(() => buildGlobalAgentStarterPrompts(agent), [agent]);
  const skillCount = agent?.draft.skillBindings?.length ?? 0;
  const mcpCount = agent?.draft.mcpBindings?.length ?? 0;
  const memoryEnabled = Boolean(agent?.draft.memoryPolicy?.enabled);
  const snapshotById = useMemo(() => new Map(allRuns.map((r) => [r.requirement.id, r])), [allRuns]);

  const visibleFailure =
    !timeline.isActive &&
    timeline.latestFailedRun &&
    timeline.latestFailedRun.requirementId !== dismissedFailureId
      ? timeline.latestFailedRun
      : null;

  return (
    <div className="global-agent-workspace__content app-claude-chat">
      <div
        className="global-agent-workspace__heading"
        onPointerOver={(event) => resetOverlayDragCursorOnInteractiveHover(event.target)}
      >
        <WindowChromeDragUnderlay className="global-agent-workspace__drag" />
        <div className="global-agent-workspace__title-group">
          <strong>{agent?.name ?? "全局智能体"}</strong>
          {timeline.isActive && (
            <span className="global-agent-workspace__live-badge">
              <span className="global-agent-workspace__live-dot" aria-hidden />
              执行中
            </span>
          )}
          {agent && (skillCount > 0 || mcpCount > 0 || memoryEnabled) && (
            <span className="global-agent-workspace__meta-caps">
              {memoryEnabled ? "记忆" : null}
              {memoryEnabled && (skillCount > 0 || mcpCount > 0) ? " · " : null}
              {skillCount > 0 ? `${skillCount} 技能` : null}
              {skillCount > 0 && mcpCount > 0 ? " · " : null}
              {mcpCount > 0 ? `${mcpCount} MCP` : null}
            </span>
          )}
        </div>
        <div className="global-agent-workspace__heading-actions">
          <span id={`agent-automation-actions-${agentId}`} />
          {workspacePath && (
            <Tooltip title={`打开工作目录：${workspacePath}`}>
              <Button
                type="text"
                size="small"
                icon={<FolderOpenOutlined />}
                aria-label="打开智能体工作目录"
                onClick={() => {
                  void openInFinder(workspacePath).catch((e) => message.error(formatCollabError(e)));
                }}
              />
            </Tooltip>
          )}
          <Tooltip title="配置智能体">
            <Button type="text" size="small" icon={<SettingOutlined />} onClick={() => setEditing(true)} aria-label="配置智能体" />
          </Tooltip>
          <Tooltip title="关闭">
            <Button type="text" size="small" aria-label="关闭智能体" icon={<CloseOutlined />} onClick={closeRepositoryGroup} />
          </Tooltip>
        </div>
      </div>

      <AgentAutomationHeader agentId={agentId} actionsTargetId={`agent-automation-actions-${agentId}`} />

      {error && (
        <Alert
          type="error"
          message={error}
          className="global-agent-workspace__banner"
          action={<Button size="small" onClick={() => void reload()}>重试</Button>}
        />
      )}
      {agent && agent.status !== "enabled" && (
        <Alert
          type="info"
          showIcon
          className="global-agent-workspace__banner"
          message="启用智能体后，即可直接交给它执行任务。"
          action={
            agent.status !== "archived" ? (
              <Button size="small" type="primary" loading={enabling} onClick={() => void handleEnableAgent()}>
                立即启用
              </Button>
            ) : undefined
          }
        />
      )}

      {runs.length === 0 && !error ? (
        <div className="global-agent-workspace__empty">
          <div className="global-agent-workspace__empty-icon" aria-hidden>✦</div>
          <h2>你好，我是{agent?.name ?? "智能体"}</h2>
          <p>{agent?.description || "告诉我你想完成的任务，我会结合已配置的技能、知识与记忆帮你处理。"}</p>
          <div className="global-agent-workspace__suggestions">
            {starterPrompts.map((prompt) => (
              <Button
                key={prompt}
                disabled={agent?.status !== "enabled" || busy}
                onClick={() => void send(prompt).catch(() => {})}
              >
                {prompt}
              </Button>
            ))}
          </div>
          <p className="global-agent-workspace__empty-hint">
            支持多轮上下文衔接{memoryEnabled ? "与跨会话长期记忆" : ""}，也可直接让我创建技能或更新工作规则
          </p>
        </div>
      ) : (
        <ClaudeSessionMessagesColumn session={session} listVariant="chat" />
      )}

      <div className="app-claude-chat-bottom">
        {visibleFailure && (
          <div className="global-agent-workspace__failure-bar" role="status">
            <span className="global-agent-workspace__failure-text">
              上次执行未完成：{visibleFailure.reason}
            </span>
            <Space size={6}>
              <Button
                size="small"
                type="primary"
                icon={<ReloadOutlined />}
                disabled={busy || agent?.status !== "enabled"}
                onClick={() => void send(visibleFailure.body).catch(() => {})}
              >
                重试
              </Button>
              <Button
                size="small"
                onClick={() => openCollabRequirementDetail(visibleFailure.requirementId)}
              >
                详情
              </Button>
              <Button
                size="small"
                type="text"
                icon={<CloseOutlined />}
                aria-label="关闭错误提示"
                onClick={() => setDismissedFailureId(visibleFailure.requirementId)}
              />
            </Space>
          </div>
        )}
        <ClaudeChatQuickActionsChrome
          extraTrailingSlot={
            allSummaries.length > 0 ? (
              <button
                type="button"
                className="app-session-quick-pill"
                onClick={() => setHistoryOpen(true)}
                title="查看该智能体的历史对话与自动化执行记录"
              >
                <HistoryOutlined />
                <span>历史记录 ({allSummaries.length})</span>
              </button>
            ) : null
          }
          sessionId={session.id}
          composerSessionBusyWithoutEnqueue={busy || timeline.isActive || agent?.status !== "enabled"}
          onCreateNewSession={handleNewConversation}
        />
        <ComposerRegion
          key={session.id}
          session={session}
          draftBucketKey={session.id}
          onExecute={noop}
          onSessionModelChange={noop}
          onCancel={() => {
            void handleCancel();
          }}
          todos={[]}
          questionRequest={null}
          permissionRequest={null}
          followupItems={[]}
          revertItems={[]}
          respondQuestionAt={noop}
          dismissQuestionAt={noop}
          onRespondToPermission={noop}
          onSendFollowup={noop}
          onRestoreRevert={noop}
          conversationTarget={{
            onSend: send,
            disabled: agent?.status !== "enabled" || busy || timeline.isActive,
            insertRequest: null,
            placeholder: timeline.isActive
              ? "智能体正在执行，可点击右侧停止按钮中止…"
              : "输入消息，支持连续多轮对话，Enter 发送，Shift+Enter 换行",
            footer: runtimeConfig && (
              <>
                <ComposerRuntimeSettingsTrigger
                  codexAvailable={codexAvailable}
                  cursorAvailable={cursorAvailable}
                  geminiAvailable={geminiAvailable}
                  opencodeAvailable={opencodeAvailable}
                  qoderAvailable={qoderAvailable}
                  deepseekAvailable={deepseekAvailable}
                  engine={session.executionEngine!}
                  onEngineChange={(engine) => {
                    setModelOverride(resolveEngineSwitchComposerModel(engine, session.model, session.executionEngine!));
                    setEngineOverride(engine);
                  }}
                  disabled={busy || session.status === "running"}
                />
                <ComposerModelPicker
                  session={session}
                  sessionExecutionEngine={session.executionEngine!}
                  model={session.model}
                  onModelChange={(model) => setModelOverride(model === "default" ? "" : model)}
                  disabled={busy || session.status === "running"}
                />
              </>
            ),
          }}
        />
        <ExecutionEngineStatusBar
          engine={session.executionEngine!}
          turnTiming={turnTiming}
          session={executionSession}
          showUnavailableContext
        />
      </div>

      <Drawer
        title={`${agent?.name ?? "智能体"} · 历史记录（${allSummaries.length}）`}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        width={440}
      >
        {allSummaries.length === 0 ? (
          <Empty description="暂无历史执行记录" />
        ) : (
          <div className="global-agent-workspace__history-list">
            {[...allSummaries].reverse().map((summary) => {
              const snap = snapshotById.get(summary.id);
              const autoMeta = snap ? extractAutomationMeta(snap) : null;
              const statusTag = formatRunStatusTag(summary);
              const isHidden = hiddenRunIds.has(summary.id);
              return (
                <article key={summary.id} className="global-agent-workspace__history-item">
                  <div className="global-agent-workspace__history-head">
                    <Space size={6} wrap>
                      {autoMeta ? (
                        <Tag icon={autoMeta.triggerKind === "event" ? <ThunderboltOutlined /> : <ClockCircleOutlined />} color="blue">
                          {autoMeta.triggerKind === "event" ? "事件" : "定时"}
                        </Tag>
                      ) : (
                        <Tag icon={<MessageOutlined />}>对话</Tag>
                      )}
                      <Tag color={statusTag.color}>{statusTag.label}</Tag>
                    </Space>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      {new Date(summary.createdAt).toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </Typography.Text>
                  </div>
                  <div className="global-agent-workspace__history-body">{summary.body}</div>
                  <div className="global-agent-workspace__history-actions">
                    {isHidden && (
                      <Button size="small" type="link" onClick={() => handleRestoreRun(summary.id)}>
                        恢复到当前对话
                      </Button>
                    )}
                    <Button
                      size="small"
                      type="link"
                      disabled={busy || timeline.isActive || agent?.status !== "enabled"}
                      onClick={() => {
                        setHistoryOpen(false);
                        void send(summary.body).catch(() => {});
                      }}
                    >
                      再次发送
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => {
                        setHistoryOpen(false);
                        openCollabRequirementDetail(summary.id);
                      }}
                    >
                      查看详情
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Drawer>

      {editing && (
        <Suspense fallback={null}>
          <Editor
            open
            agentId={agentId}
            onClose={() => {
              setEditing(false);
              void reload();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

export function GlobalAgentWorkspace({ parked = false }: { parked?: boolean }) {
  const state = useGroupNavigation();
  if (!state.globalAgentId) return null;
  return (
    <div className={`global-agent-workspace-layer${parked ? " app-workspace-layer--parked" : ""}`}>
      <AgentWorkspace key={state.globalAgentId} agentId={state.globalAgentId} projectContext={state.agentProjectContext} />
    </div>
  );
}
