import { lazyWithRetry } from "../../../utils/lazyWithRetry";
import { WindowChromeDragUnderlay } from "../../shared/WindowChromeDragUnderlay";
import { resetOverlayDragCursorOnInteractiveHover } from "../../../services/windowChromeDrag";
import { useAgentRegistryCodexAvailable } from "../../../hooks/useAgentRegistryCodexAvailable";
import { useAgentRegistryCursorAvailable } from "../../../hooks/useAgentRegistryCursorAvailable";
import { useAgentRegistryOpencodeAvailable } from "../../../hooks/useAgentRegistryOpencodeAvailable";
import { useAgentRegistryQoderAvailable } from "../../../hooks/useAgentRegistryQoderAvailable";
import { useAgentRegistryAntigravityAvailable } from "../../../hooks/useAgentRegistryAntigravityAvailable";
import { useAgentRegistryDeepseekAvailable } from "../../../hooks/useAgentRegistryDeepseekAvailable";
import { useAgentRegistryCodebuddyAvailable } from "../../../hooks/useAgentRegistryCodebuddyAvailable";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Alert, Badge, Button, Popover, Space, Tooltip } from "antd";
import {
  BookOutlined,
  CloseOutlined,
  DatabaseOutlined,
  FolderOutlined,
  FormOutlined,
  GlobalOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SafetyOutlined,
  ScheduleOutlined,
  SettingOutlined,
  ShareAltOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import {
  controlCollabRequirement,
  createBotThread,
  dispatchCollabIntent,
  formatCollabError,
  getCollabAgent,
  getCollabAgentRevision,
  getCollabRequirementSnapshot,
  listBotApprovals,
  listBotLocalSkills,
  listBotThreads,
  listCollabAgents,
  listCollabRequirements,
  newCollabRequestId,
  onCollabChanged,
  requestCollabStop,
  setCollabAgentStatus,
  type buildRoutinePresetFromSkill,
} from "../../../services/collaboration";
import { listAgentAutomations, type AgentAutomation } from "../../../services/collaboration/agentAutomations";
import { cancelClaudeExecution } from "../../../services/claude";
import { decideCollabComposerIntent, DEFAULT_COLLAB_COMPOSER_SELECTION } from "../../../services/collaboration/composerIntent";
import type { ClaudeSession } from "../../../types";
import type {
  BotApproval,
  BotLocalSkill,
  BotThread,
  CollabAgentProfile,
  CollabAgentSummary,
  CollabRequirementSnapshot,
  CollabRequirementSummary,
} from "../../../types/collaboration";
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
  isRunActive,
} from "./globalAgentWorkspaceState";
import { BotThreadsSidebar, type BotThreadSelection } from "./BotThreadsSidebar";
import { BotInspectorPanel, type BotInspectorTab } from "./BotInspectorPanel";
import {
  BotWorkspaceFileEditorHost,
  GLOBAL_AGENT_FILE_EDITOR_PANE_INDEX,
  useBotWorkspaceFileEditor,
} from "./BotWorkspaceFileEditorPanel";
import { BotBrowserPanel, useBotBrowserTabs } from "../../BotWorkbench/BotBrowserPanel";
import { BotApprovalCard } from "./BotApprovalCard";
import { BotTaskBriefModal } from "./BotTaskBriefModal";
import { BotTeachSkillModal } from "./BotTeachSkillModal";
import { BotBlueprintExportModal } from "./BotBlueprintModal";
import "./GlobalAgentWorkspace.css";
import "../../BotWorkbench/BotWorkbench.css";

const Editor = lazyWithRetry(() => import("./CollabAgentEditorDrawer").then((m) => ({ default: m.CollabAgentEditorDrawer })));
const noop = () => {};
const RECENT_SNAPSHOT_WINDOW = 36;
const RELOAD_DEBOUNCE_MS = 150;

function AgentWorkspace({
  agentId,
  projectContext,
  parked,
  dark,
}: {
  agentId: string;
  projectContext?: string | null;
  parked: boolean;
  dark?: boolean;
}) {
  const { message } = App.useApp();
  const codexAvailable = useAgentRegistryCodexAvailable();
  const cursorAvailable = useAgentRegistryCursorAvailable();
  const opencodeAvailable = useAgentRegistryOpencodeAvailable();
  const qoderAvailable = useAgentRegistryQoderAvailable();
  const antigravityAvailable = useAgentRegistryAntigravityAvailable();
  const deepseekAvailable = useAgentRegistryDeepseekAvailable();
  const codebuddyAvailable = useAgentRegistryCodebuddyAvailable();

  const [agent, setAgent] = useState<CollabAgentProfile | null>(null);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [allSummaries, setAllSummaries] = useState<CollabRequirementSummary[]>([]);
  const [allRuns, setRuns] = useState<CollabRequirementSnapshot[]>([]);
  const [threads, setThreads] = useState<BotThread[]>([]);
  const [approvals, setApprovals] = useState<BotApproval[]>([]);
  const [localSkillsCount, setLocalSkillsCount] = useState(0);
  const [routineCount, setRoutineCount] = useState(0);
  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0);

  const [activeSelection, setActiveSelection] = useState<BotThreadSelection>("__new__");
  const initializedThreadRef = useRef(false);
  const [threadsOpen, setThreadsOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab | null>(null);
  const browser = useBotBrowserTabs();

  const [dismissedFailureId, setDismissedFailureId] = useState<string | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtimeConfig, setRuntimeConfig] = useState<{ engine: string; model: string | null } | null>(null);
  const [engineOverride, setEngineOverride] = useState<SessionExecutionEngine>();
  const [modelOverride, setModelOverride] = useState<string | undefined>();

  // Workbench modal states
  const [taskBriefOpen, setTaskBriefOpen] = useState(false);
  const [teachModalState, setTeachModalState] = useState<{
    open: boolean;
    editingSkill: BotLocalSkill | null;
    useThreadMessages: boolean;
  }>({ open: false, editingSkill: null, useThreadMessages: true });
  const [exportOpen, setExportOpen] = useState(false);
  const [routinePresetDraft, setRoutinePresetDraft] = useState<Partial<AgentAutomation> | null>(null);
  const [insertRequest, setInsertRequest] = useState<{ id: number; text: string } | null>(null);
  const insertSeqRef = useRef(0);

  const liveSessions = useClaudeSessionsLiveSnapshot();
  const reloadSeqRef = useRef(0);
  const activeSelectionRef = useRef<BotThreadSelection>(activeSelection);
  activeSelectionRef.current = activeSelection;

  const queueInsertText = useCallback((text: string) => {
    setInsertRequest({ id: ++insertSeqRef.current, text });
  }, []);

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const [data, requirements, threadRows, approvalRows, localSkills, allAutos] = await Promise.all([
        getCollabAgent(agentId),
        listCollabRequirements(null, true),
        listBotThreads(agentId, false).catch(() => [] as BotThread[]),
        listBotApprovals({ agentId }).catch(() => [] as BotApproval[]),
        listBotLocalSkills(agentId).catch(() => [] as BotLocalSkill[]),
        listAgentAutomations().catch(() => [] as AgentAutomation[]),
      ]);
      if (seq !== reloadSeqRef.current) return;

      const relevant = requirements
        .filter((r) => r.ownerAgentId === agentId)
        .sort((a, b) => a.createdAt - b.createdAt);

      // Select initial thread once when entering the Bot workspace.
      let sel = activeSelectionRef.current;
      if (!initializedThreadRef.current) {
        initializedThreadRef.current = true;
        if (threadRows.length > 0) {
          sel = threadRows[0].id;
          setActiveSelection(sel);
        } else if (relevant.length > 0) {
          sel = "__legacy__";
          setActiveSelection(sel);
        }
      }

      // Fetch snapshots for recent window + all runs belonging to the currently selected thread.
      const selectedThread = threadRows.find((t) => t.id === sel);
      const selectedIds = new Set(selectedThread?.requirementIds ?? []);
      const recentSlice = relevant.slice(-RECENT_SNAPSHOT_WINDOW);
      const recentIds = new Set(recentSlice.map((r) => r.id));
      const extraSelected = relevant.filter((r) => selectedIds.has(r.id) && !recentIds.has(r.id));
      const toFetch = [...extraSelected, ...recentSlice];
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
      setThreads(threadRows);
      setApprovals(approvalRows);
      setLocalSkillsCount(localSkills.length);
      setRoutineCount(allAutos.filter((a) => a.agentId === agentId).length);
      setInspectorRefreshKey((k) => k + 1);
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

  const assignedRequirementIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of threads) {
      for (const rid of t.requirementIds) ids.add(rid);
    }
    return ids;
  }, [threads]);

  const legacyRunCount = useMemo(
    () => allSummaries.filter((r) => !assignedRequirementIds.has(r.id)).length,
    [allSummaries, assignedRequirementIds],
  );

  const activeThread = useMemo(
    () =>
      activeSelection !== "__new__" && activeSelection !== "__legacy__"
        ? threads.find((t) => t.id === activeSelection) ?? null
        : null,
    [activeSelection, threads],
  );

  const visibleRuns = useMemo(() => {
    if (activeSelection === "__new__") return [];
    if (activeSelection === "__legacy__") {
      return allRuns.filter((run) => !assignedRequirementIds.has(run.requirement.id));
    }
    const ids = new Set(activeThread?.requirementIds ?? []);
    return allRuns.filter((run) => ids.has(run.requirement.id));
  }, [activeSelection, activeThread, allRuns, assignedRequirementIds]);

  const activeThreadIds = useMemo(() => {
    const activeReqIds = new Set(
      allRuns.filter((run) => isRunActive(run, liveSessions)).map((run) => run.requirement.id),
    );
    const out = new Set<string>();
    for (const t of threads) {
      if (t.requirementIds.some((rid) => activeReqIds.has(rid))) {
        out.add(t.id);
      }
    }
    return out;
  }, [allRuns, liveSessions, threads]);

  const timeline = useMemo(() => buildGlobalAgentTimeline(visibleRuns, liveSessions), [visibleRuns, liveSessions]);

  const pendingApprovalsAll = useMemo(
    () => approvals.filter((a) => a.status === "pending"),
    [approvals],
  );
  const pendingApprovalsForThread = useMemo(() => {
    if (activeSelection === "__new__") return [];
    if (activeSelection === "__legacy__") {
      return pendingApprovalsAll.filter((a) => !a.threadId);
    }
    return pendingApprovalsAll.filter((a) => a.threadId === activeSelection);
  }, [activeSelection, pendingApprovalsAll]);

  const session = useMemo<ClaudeSession>(
    () => ({
      id: `global-agent:${agentId}:${activeSelection}`,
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
    [agentId, activeSelection, workspacePath, agent?.name, modelOverride, runtimeConfig, engineOverride, timeline.isActive, timeline.messages, busy],
  );

  const latestAttempt = useMemo(
    () =>
      visibleRuns
        .flatMap((run) => run.attempts)
        .reduce<(typeof visibleRuns)[number]["attempts"][number] | undefined>(
          (latest, attempt) => (!latest || attempt.createdAt > latest.createdAt ? attempt : latest),
          undefined,
        ),
    [visibleRuns],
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

        let targetThreadId: string | undefined;
        if (targetId === agentId) {
          if (activeSelectionRef.current === "__new__" || activeSelectionRef.current === "__legacy__") {
            const created = await createBotThread(agentId, "新对话", "chat");
            targetThreadId = created.id;
            activeSelectionRef.current = created.id;
            setActiveSelection(created.id);
          } else {
            targetThreadId = activeSelectionRef.current;
          }
        }

        await dispatchCollabIntent({
          requestId: newCollabRequestId("global"),
          agentId: targetId,
          projectContext: targetId === agentId ? projectContext : undefined,
          mode: "execute",
          body: decision.kind === "dispatch" ? decision.body : body.trim(),
          modelOverride: targetId === agentId ? modelOverride : undefined,
          engineOverride: targetId === agentId ? engineOverride : undefined,
          threadId: targetThreadId,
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
    [agentId, busy, engineOverride, message, modelOverride, projectContext, reload],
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
    setActiveSelection("__new__");
    setDismissedFailureId(null);
  }, []);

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

  const toggleInspector = (tab: BotInspectorTab) => {
    setInspectorTab((prev) => {
      const next = prev === tab ? null : tab;
      if (next) browser.closePanel();
      return next;
    });
  };

  const fileEditor = useBotWorkspaceFileEditor({
    workspacePath,
    paneIndex: GLOBAL_AGENT_FILE_EDITOR_PANE_INDEX,
    onFileSaved: () => void reload(),
  });

  const handleOpenWorkspaceFile = useCallback(
    (relativePath: string) => {
      if (browser.open) {
        browser.closePanel();
      }
      fileEditor.openWorkspaceFile(relativePath);
    },
    [browser, fileEditor],
  );

  const handleToggleBrowser = useCallback(() => {
    if (!browser.open) {
      setInspectorTab(null);
    }
    browser.toggleOpen();
  }, [browser]);

  const handleConvertSkillToRoutine = (preset: ReturnType<typeof buildRoutinePresetFromSkill>) => {
    setRoutinePresetDraft({
      name: preset.name,
      skillId: preset.skillId,
      prompt: preset.prompt,
      triggerKind: preset.triggerKind,
      scheduleExpr: preset.scheduleExpr,
      isolateThread: true,
      enabled: true,
    });
    setInspectorTab("routines");
  };

  const handleDelegateToPeer = (peer: CollabAgentSummary) => {
    queueInsertText(`@${peer.name} `);
    message.info(`已插入 @${peer.name}，输入具体任务即可直接交接`);
  };

  const starterPrompts = useMemo(() => buildGlobalAgentStarterPrompts(agent), [agent]);
  const totalSkillCount = (agent?.draft.skillBindings?.length ?? 0) + localSkillsCount;
  const memoryEnabled = Boolean(agent?.draft.memoryPolicy?.enabled);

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
          <Tooltip title={threadsOpen ? "收起会话线程列表" : "展开会话线程列表"}>
            <Button
              type="text"
              size="small"
              style={{ pointerEvents: "auto" }}
              icon={threadsOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
              aria-label="切换线程列表"
              onClick={() => setThreadsOpen((v) => !v)}
            />
          </Tooltip>
          <span
            className="bot-avatar-dot"
            style={{ background: agent?.avatarColor ?? "var(--ant-color-primary, #1677ff)" }}
          />
          <strong>{agent?.name ?? "全局智能体"}</strong>
          {activeThread && (
            <span className="global-agent-workspace__thread-crumb" title={activeThread.title}>
              / {activeThread.title}
            </span>
          )}
          {timeline.isActive && (
            <span className="global-agent-workspace__live-badge">
              <span className="global-agent-workspace__live-dot" aria-hidden />
              执行中
            </span>
          )}
          {pendingApprovalsAll.length > 0 && (
            <button
              type="button"
              className="global-agent-workspace__approval-pill"
              onClick={() => setInspectorTab("approvals")}
            >
              <SafetyOutlined />
              待审批 {pendingApprovalsAll.length}
            </button>
          )}
          {agent && (totalSkillCount > 0 || routineCount > 0 || memoryEnabled) && (
            <span className="global-agent-workspace__meta-caps">
              {memoryEnabled ? "记忆" : null}
              {memoryEnabled && (totalSkillCount > 0 || routineCount > 0) ? " · " : null}
              {totalSkillCount > 0 ? `${totalSkillCount} 技能` : null}
              {totalSkillCount > 0 && routineCount > 0 ? " · " : null}
              {routineCount > 0 ? `${routineCount} Routine` : null}
            </span>
          )}
        </div>

        <div className="global-agent-workspace__heading-actions">
          <Tooltip title="工作区文件（查看/编辑/上传）">
            <Button
              type={inspectorTab === "files" ? "primary" : "text"}
              ghost={inspectorTab === "files"}
              size="small"
              icon={<FolderOutlined />}
              onClick={() => toggleInspector("files")}
            >
              文件
            </Button>
          </Tooltip>
          <Tooltip title="自动化 Routines（定时 / Cron / 事件 / Webhook）">
            <Button
              type={inspectorTab === "routines" ? "primary" : "text"}
              ghost={inspectorTab === "routines"}
              size="small"
              icon={<ScheduleOutlined />}
              onClick={() => toggleInspector("routines")}
            >
              自动化
            </Button>
          </Tooltip>
          <Tooltip title="技能与教学（Teach / Save as Skill）">
            <Button
              type={inspectorTab === "skills" ? "primary" : "text"}
              ghost={inspectorTab === "skills"}
              size="small"
              icon={<BookOutlined />}
              onClick={() => toggleInspector("skills")}
            >
              技能
            </Button>
          </Tooltip>
          <Tooltip title="长期记忆管理">
            <Button
              type={inspectorTab === "memory" ? "primary" : "text"}
              ghost={inspectorTab === "memory"}
              size="small"
              icon={<DatabaseOutlined />}
              onClick={() => toggleInspector("memory")}
            />
          </Tooltip>
          <Tooltip title="审批队列与安全边界">
            <Badge count={pendingApprovalsAll.length} size="small" offset={[-2, 2]}>
              <Button
                type={inspectorTab === "approvals" ? "primary" : "text"}
                ghost={inspectorTab === "approvals"}
                size="small"
                icon={<SafetyOutlined />}
                onClick={() => toggleInspector("approvals")}
              />
            </Badge>
          </Tooltip>
          <Tooltip title="团队智能体与跨 Bot 交接">
            <Button
              type={inspectorTab === "team" ? "primary" : "text"}
              ghost={inspectorTab === "team"}
              size="small"
              icon={<TeamOutlined />}
              onClick={() => toggleInspector("team")}
            />
          </Tooltip>
          <Tooltip title={browser.open ? "收起 Wise 内置浏览器" : "打开 Wise 内置浏览器"}>
            <Button
              type={browser.open ? "primary" : "text"}
              ghost={browser.open}
              size="small"
              icon={<GlobalOutlined />}
              aria-label="打开内置浏览器"
              onClick={handleToggleBrowser}
            />
          </Tooltip>
          <Tooltip title="分享 / 导出智能体蓝图（脱敏）">
            <Button
              type="text"
              size="small"
              icon={<ShareAltOutlined />}
              aria-label="导出蓝图"
              onClick={() => setExportOpen(true)}
            />
          </Tooltip>
          <Tooltip title="配置智能体">
            <Button
              type="text"
              size="small"
              icon={<SettingOutlined />}
              onClick={() => setEditing(true)}
              aria-label="配置智能体"
            />
          </Tooltip>
          <Tooltip title="关闭">
            <Button
              type="text"
              size="small"
              aria-label="关闭智能体"
              icon={<CloseOutlined />}
              onClick={closeRepositoryGroup}
            />
          </Tooltip>
        </div>
      </div>

      <div className="global-agent-workspace__body">
        {threadsOpen && (
          <BotThreadsSidebar
            threads={threads}
            activeSelection={activeSelection}
            legacyRunCount={legacyRunCount}
            activeThreadIds={activeThreadIds}
            onSelect={(sel) => {
              setActiveSelection(sel);
              setDismissedFailureId(null);
            }}
            onCreateNew={handleNewConversation}
            onChanged={() => void reload()}
            onTeachThread={() =>
              setTeachModalState({ open: true, editingSkill: null, useThreadMessages: true })
            }
          />
        )}

        <div className="global-agent-workspace__main">
          {error && (
            <Alert
              type="error"
              message={error}
              className="global-agent-workspace__banner"
              action={
                <Button size="small" onClick={() => void reload()}>
                  重试
                </Button>
              }
            />
          )}
          {agent && agent.status !== "enabled" && (
            <Alert
              type="info"
              showIcon
              className="global-agent-workspace__banner"
              message="启用智能体后，即可直接交给它执行任务或开启自动化 Routine。"
              action={
                agent.status !== "archived" ? (
                  <Button
                    size="small"
                    type="primary"
                    loading={enabling}
                    onClick={() => void handleEnableAgent()}
                  >
                    立即启用
                  </Button>
                ) : undefined
              }
            />
          )}

          {pendingApprovalsForThread.length > 0 && (
            <div className="global-agent-workspace__inline-approvals">
              {pendingApprovalsForThread.map((item) => (
                <BotApprovalCard key={item.id} approval={item} onDecided={() => void reload()} />
              ))}
            </div>
          )}

          {visibleRuns.length === 0 && !error ? (
            <div className="global-agent-workspace__empty">
              <div
                className="global-agent-workspace__empty-icon"
                style={{ color: agent?.avatarColor ?? "var(--ant-color-primary)" }}
                aria-hidden
              >
                ✦
              </div>
              <h2>你好，我是{agent?.name ?? "智能体"}</h2>
              <p>
                {agent?.description ||
                  "告诉我你想完成的任务，我会结合工作区文件、专属技能、长期记忆与安全策略帮你持续推进。"}
              </p>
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
                <Button
                  type="dashed"
                  icon={<FormOutlined />}
                  disabled={agent?.status !== "enabled" || busy}
                  onClick={() => setTaskBriefOpen(true)}
                >
                  五要素结构化派单
                </Button>
              </div>
              <p className="global-agent-workspace__empty-hint">
                支持独立多会话线程 · 完成后可一键沉淀为技能并设为 Cron / Webhook 自动化 Routine
              </p>
            </div>
          ) : (
            <ClaudeSessionMessagesColumn session={session} listVariant="chat" />
          )}

          <div className="app-claude-chat-bottom">
            <ClaudeChatQuickActionsChrome
              extraTrailingSlot={
                <>
                  <button
                    type="button"
                    className="app-session-quick-pill"
                    onClick={() => setTaskBriefOpen(true)}
                    disabled={agent?.status !== "enabled" || busy}
                    title="按「目标 / 来源 / 约束 / 交付 / 确认点」五要素派单"
                  >
                    <FormOutlined />
                    <span>五要素派单</span>
                  </button>
                  {timeline.messages.length > 0 && (
                    <button
                      type="button"
                      className="app-session-quick-pill"
                      onClick={() =>
                        setTeachModalState({ open: true, editingSkill: null, useThreadMessages: true })
                      }
                      title="把当前线程的工作流提炼并保存为可复用技能（SKILL.md）"
                    >
                      <BookOutlined />
                      <span>沉淀为技能</span>
                    </button>
                  )}
                  {visibleFailure && (
                    <Popover
                      trigger={["click", "hover"]}
                      placement="topRight"
                      content={
                        <div className="global-agent-workspace__failure-popover" role="status">
                          <div className="global-agent-workspace__failure-popover-header">
                            <span className="global-agent-workspace__failure-popover-title">
                              上次执行未完成
                            </span>
                            <Button
                              size="small"
                              type="text"
                              icon={<CloseOutlined />}
                              aria-label="关闭错误提示"
                              onClick={() => setDismissedFailureId(visibleFailure.requirementId)}
                            />
                          </div>
                          <div className="global-agent-workspace__failure-popover-reason">
                            {visibleFailure.reason}
                          </div>
                          <div className="global-agent-workspace__failure-popover-actions">
                            <Button
                              size="small"
                              icon={<ReloadOutlined />}
                              disabled={busy || agent?.status !== "enabled"}
                              onClick={() => void send(visibleFailure.body).catch(() => {})}
                            >
                              重试
                            </Button>
                            <Button
                              size="small"
                              type="text"
                              onClick={() => openCollabRequirementDetail(visibleFailure.requirementId)}
                            >
                              查看详情
                            </Button>
                          </div>
                        </div>
                      }
                    >
                      <button
                        type="button"
                        className="global-agent-workspace__failure-trigger"
                        title={visibleFailure.reason}
                      >
                        <span className="global-agent-workspace__failure-dot" aria-hidden />
                        <span>上次未完成</span>
                      </button>
                    </Popover>
                  )}
                </>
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
                insertRequest,
                placeholder: timeline.isActive
                  ? "智能体正在执行，可点击右侧停止按钮中止…"
                  : "输入任务或 @其他智能体 协同，支持语音输入，Enter 发送，Shift+Enter 换行",
                footer: runtimeConfig && (
                  <>
                    <ComposerRuntimeSettingsTrigger
                      codexAvailable={codexAvailable}
                      cursorAvailable={cursorAvailable}
                      opencodeAvailable={opencodeAvailable}
                      qoderAvailable={qoderAvailable}
                      antigravityAvailable={antigravityAvailable}
                      deepseekAvailable={deepseekAvailable}
                      codebuddyAvailable={codebuddyAvailable}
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
          <BotWorkspaceFileEditorHost
            controller={fileEditor}
            activeSessionId={session.id}
            dark={dark}
          />
        </div>

        {inspectorTab && (
          <BotInspectorPanel
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            onClose={() => setInspectorTab(null)}
            agent={agent}
            agentId={agentId}
            workspacePath={workspacePath}
            refreshKey={inspectorRefreshKey}
            approvals={approvals}
            canTeachFromThread={timeline.messages.length > 0}
            routinePresetDraft={routinePresetDraft}
            onRoutinePresetConsumed={() => setRoutinePresetDraft(null)}
            activeWorkspaceFilePath={fileEditor.fileEditorActivePath}
            onOpenWorkspaceFile={handleOpenWorkspaceFile}
            onWorkspaceFileDeleted={fileEditor.handleFileDeleted}
            onOpenThread={(tid) => {
              setActiveSelection(tid);
              setDismissedFailureId(null);
            }}
            onCiteWorkspacePath={(rel) => {
              queueInsertText(`请参考工作区文件 \`${rel}\`：`);
              message.info(`已插入文件引用：${rel}`);
            }}
            onTeachFromThread={() =>
              setTeachModalState({ open: true, editingSkill: null, useThreadMessages: true })
            }
            onCreateBlankSkill={() =>
              setTeachModalState({ open: true, editingSkill: null, useThreadMessages: false })
            }
            onEditSkill={(skill) =>
              setTeachModalState({ open: true, editingSkill: skill, useThreadMessages: false })
            }
            onConvertSkillToRoutine={handleConvertSkillToRoutine}
            onDelegateToPeer={handleDelegateToPeer}
            onChanged={() => void reload()}
          />
        )}

        {browser.open && (
          <BotBrowserPanel
            tabs={browser.tabs}
            activeKey={browser.activeKey}
            visible={!parked}
            onSelectTab={browser.selectTab}
            onNewTab={browser.openNewBlankTab}
            onOpenUrl={browser.openUrl}
            onCloseTab={browser.closeTab}
            onUpdateTab={browser.updateTab}
            onClose={browser.closePanel}
          />
        )}
      </div>

      <BotTaskBriefModal
        open={taskBriefOpen}
        busy={busy}
        onClose={() => setTaskBriefOpen(false)}
        onSend={send}
      />

      <BotTeachSkillModal
        open={teachModalState.open}
        agentId={agentId}
        agentName={agent?.name}
        threadTitle={activeThread?.title}
        messages={teachModalState.useThreadMessages ? timeline.messages : []}
        editingSkill={teachModalState.editingSkill}
        onClose={() => setTeachModalState((s) => ({ ...s, open: false }))}
        onSaved={() => void reload()}
        onCreateRoutineFromSkill={handleConvertSkillToRoutine}
      />

      <BotBlueprintExportModal
        open={exportOpen}
        agentId={agentId}
        agentName={agent?.name}
        onClose={() => setExportOpen(false)}
      />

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

export function GlobalAgentWorkspace({
  parked = false,
  dark,
}: {
  parked?: boolean;
  dark?: boolean;
}) {
  const state = useGroupNavigation();
  if (!state.globalAgentId) return null;
  return (
    <div className={`global-agent-workspace-layer${parked ? " app-workspace-layer--parked" : ""}`}>
      <AgentWorkspace
        key={state.globalAgentId}
        agentId={state.globalAgentId}
        projectContext={state.agentProjectContext}
        parked={parked}
        dark={dark}
      />
    </div>
  );
}
