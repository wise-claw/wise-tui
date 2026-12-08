import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { App, Alert, Button, Dropdown, Input, Modal, Popover, Space, Tag, Tooltip, Typography } from "antd";
import type { MenuProps } from "antd";
import {
  BookOutlined,
  BulbOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DownOutlined,
  FolderOutlined,
  FormOutlined,
  GatewayOutlined,
  LinkOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyOutlined,
  SaveOutlined,
  ScheduleOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  UpOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { useAgentRegistryCodexAvailable } from "../../hooks/useAgentRegistryCodexAvailable";
import { useAgentRegistryCursorAvailable } from "../../hooks/useAgentRegistryCursorAvailable";
import { useAgentRegistryOpencodeAvailable } from "../../hooks/useAgentRegistryOpencodeAvailable";
import { useAgentRegistryQoderAvailable } from "../../hooks/useAgentRegistryQoderAvailable";
import { useAgentRegistryAntigravityAvailable } from "../../hooks/useAgentRegistryAntigravityAvailable";
import { useAgentRegistryDeepseekAvailable } from "../../hooks/useAgentRegistryDeepseekAvailable";
import { useAgentRegistryCodebuddyAvailable } from "../../hooks/useAgentRegistryCodebuddyAvailable";
import {
  addCollabMemory,
  BOT_TEAM_PRESETS,
  BOT_TEMPLATE_CATEGORIES,
  buildGlobalBotAgentConfig,
  controlCollabRequirement,
  createBotThread,
  createCollabAgent,
  createCollabGroup,
  dispatchCollabIntent,
  filterGlobalBotTemplates,
  findBotTeamPreset,
  formatCollabError,
  getCollabAgent,
  getCollabAgentRevision,
  getCollabCapabilityMatrix,
  getCollabRequirementSnapshot,
  GLOBAL_BOT_TEMPLATES,
  listBotApprovals,
  listBotBackgroundTasks,
  listBotLocalSkills,
  listBotRoster,
  listBotThreads,
  listBotWorkspaceFiles,
  listCollabAgents,
  listCollabGroups,
  listCollabMemories,
  listCollabRequirements,
  markBotRead,
  newCollabRequestId,
  onCollabChanged,
  publishCollabAgent,
  requestCollabStop,
  setCollabAgentStatus,
  updateBotRosterPrefs,
  updateCollabAgent,
  writeBotWorkspaceFile,
  type BotTeamPreset,
  type BotTemplateCategory,
  type buildRoutinePresetFromSkill,
  type GlobalBotTemplate,
} from "../../services/collaboration";
import {
  listAgentAutomations,
  runAgentAutomation,
  saveAgentAutomation,
  type AgentAutomation,
} from "../../services/collaboration/agentAutomations";
import { cancelClaudeExecution } from "../../services/claude";
import {
  decideCollabComposerIntent,
  DEFAULT_COLLAB_COMPOSER_SELECTION,
} from "../../services/collaboration/composerIntent";
import type { ClaudeSession, Repository, WorkflowGraph, WorkflowTemplateItem } from "../../types";
import { indexAgentCapabilityLinks, type AgentWorkflowReference } from "../../services/wiseCapabilityGraph";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import type {
  BotApproval,
  BotAvatarStyle,
  BotBackgroundTask,
  BotLocalSkill,
  BotRosterItem,
  BotThread,
  BotWorkspaceFileEntry,
  CollabAgentGroup,
  CollabAgentProfile,
  CollabAgentSummary,
  CollabRequirementSnapshot,
  CollabRequirementSummary,
} from "../../types/collaboration";
import {
  canonicalExecutionEngineId,
  normalizeSessionExecutionEngine,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { resolveEngineSwitchComposerModel } from "../../utils/newSessionComposerDefaults";
import { useClaudeSessionsLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import { openCollabRequirementDetail } from "../../stores/collabUiStore";
import { syncBotActivityBadgeFromRoster } from "../../stores/botActivityBadgeStore";
import { ExecutionEngineStatusBar } from "../ClaudeSessions/ExecutionEngineStatusBar";
import { ClaudeSessionMessagesColumn } from "../ClaudeSessions/ClaudeSessionMessagesColumn";
import { ClaudeChatQuickActionsChrome } from "../ClaudeSessions/ClaudeChatQuickActionsChrome";
import { ComposerRegion } from "../ClaudeChatInput/composer-region";
import { ComposerRuntimeSettingsTrigger } from "../ClaudeChatInput/ComposerRuntimeSettingsTrigger";
import { ComposerModelPicker } from "../ClaudeChatInput/ComposerModelPicker";
import {
  buildGlobalAgentStarterPrompts,
  buildGlobalAgentTimeline,
  isRunActive,
} from "../Collaboration/agents/globalAgentWorkspaceState";
import { BotThreadsSidebar, type BotThreadSelection } from "../Collaboration/agents/BotThreadsSidebar";
import { BotInspectorPanel, type BotInspectorTab } from "../Collaboration/agents/BotInspectorPanel";
import {
  BOT_STUDIO_FILE_EDITOR_PANE_INDEX,
  BotWorkspaceFileEditorHost,
  useBotWorkspaceFileEditor,
} from "../Collaboration/agents/BotWorkspaceFileEditorPanel";
import { BotApprovalCard } from "../Collaboration/agents/BotApprovalCard";
import { BotTaskBriefModal } from "../Collaboration/agents/BotTaskBriefModal";
import { BotTeachSkillModal } from "../Collaboration/agents/BotTeachSkillModal";
import {
  BotBlueprintExportModal,
  BotBlueprintImportModal,
} from "../Collaboration/agents/BotBlueprintModal";
import { CollabAgentCreateModal } from "../Collaboration/agents/CollabAgentCreateModal";
import { BotAvatar } from "./BotAvatar";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotFloatingHeader } from "./BotFloatingHeader";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { BotTeamCreateModal } from "./BotTeamCreateModal";
import { BotTeamStage } from "./BotTeamStage";
import {
  BotBrowserPanel,
  useBotBrowserTabs,
  type BotBrowserController,
} from "./BotBrowserPanel";
import { BotBackgroundTaskCard } from "./BotBackgroundTaskCard";
import { BotBackgroundTaskModal } from "./BotBackgroundTaskModal";
import {
  BotChatConfigNoticeCard,
  type BotChatConfigNotice,
} from "./BotChatConfigNoticeCard";
import { parseBotChatConfigCommand } from "./botChatConfigCommand";
import { isWebPreviewBlankUrl, webPreviewTabLabel } from "../../utils/webPreviewUrl";
import {
  buildBrowserPageCitePrompt,
  buildSaveReplyFilePath,
  engineDisplayBadge,
  extractBotPersonaSummary,
  extractMemoryDraftFromReply,
  formatRoutineTriggerShort,
  partitionBackgroundTasks,
  resolveInitialWorkbenchSelection,
  type BotWorkbenchSelection,
} from "./botWorkbenchHelpers";
import "../Collaboration/agents/GlobalAgentWorkspace.css";
import "./BotWorkbench.css";

const LazyAgentEditor = lazyWithRetry(() =>
  import("../Collaboration/agents/CollabAgentEditorDrawer").then((m) => ({
    default: m.CollabAgentEditorDrawer,
  })),
);

const noop = () => {};
const RECENT_SNAPSHOT_WINDOW = 36;
const RELOAD_DEBOUNCE_MS = 160;

function deriveBotThreadTitle(text?: string): string {
  const raw = (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!raw) return "新对话";
  const cleaned = raw
    .replace(/^@[^\s]+\s+/, "")
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "新对话";
  return cleaned.length > 24 ? `${cleaned.slice(0, 24)}…` : cleaned;
}

const DEV_TEAM_PRESET = findBotTeamPreset("dev-full-lifecycle");
const DEV_TEAM_TEMPLATE_ID_SET = new Set<string>(DEV_TEAM_PRESET.templateIds);
const GENERAL_TEAM_PRESET = findBotTeamPreset("starter-general");
const GENERAL_TEAM_TEMPLATE_ID_SET = new Set<string>(GENERAL_TEAM_PRESET.templateIds);

function getTemplatePackBadge(templateId: string): { label: string; title: string; tone: "dev" | "general" } | null {
  if (DEV_TEAM_TEMPLATE_ID_SET.has(templateId)) {
    return {
      label: DEV_TEAM_PRESET.shortTag,
      title: `包含在「一键组建${DEV_TEAM_PRESET.label}」中`,
      tone: "dev",
    };
  }
  if (GENERAL_TEAM_TEMPLATE_ID_SET.has(templateId)) {
    return {
      label: GENERAL_TEAM_PRESET.shortTag,
      title: `包含在「${GENERAL_TEAM_PRESET.label}」团队套件中`,
      tone: "general",
    };
  }
  return null;
}

interface BotTemplateCapabilityChip {
  key: string;
  label: string;
  title: string;
  tone: "routine" | "webhook" | "guard" | "parallel" | "repo";
}

function getTemplateCapabilityChips(tpl: GlobalBotTemplate): BotTemplateCapabilityChip[] {
  const chips: BotTemplateCapabilityChip[] = [];
  if (tpl.suggestedRoutine) {
    if (tpl.suggestedRoutine.triggerKind === "webhook") {
      chips.push({
        key: "webhook",
        label: "Webhook 触发",
        title: tpl.suggestedRoutine.name,
        tone: "webhook",
      });
    } else {
      const scheduleSuffix = tpl.suggestedRoutine.scheduleExpr
        ? `（${tpl.suggestedRoutine.scheduleExpr}）`
        : "";
      chips.push({
        key: "routine",
        label: "定时巡检",
        title: `${tpl.suggestedRoutine.name}${scheduleSuffix}`,
        tone: "routine",
      });
    }
  }
  if (tpl.approvalPolicy.mode === "strict") {
    chips.push({
      key: "guard",
      label: "严格审批",
      title: "高风险动作或对外提交前暂停并请求人工审批",
      tone: "guard",
    });
  } else {
    chips.push({
      key: "parallel",
      label: "后台并行",
      title: "支持将独立子任务异步派发到后台多引擎并行处理",
      tone: "parallel",
    });
  }
  if (tpl.workspaceHint) {
    chips.push({
      key: "repo",
      label: "关联仓库",
      title: tpl.workspaceHint,
      tone: "repo",
    });
  }
  return chips;
}

function renderTemplateCapabilityIcon(tone: BotTemplateCapabilityChip["tone"]) {
  if (tone === "webhook") return <GatewayOutlined />;
  if (tone === "routine") return <ClockCircleOutlined />;
  if (tone === "guard") return <SafetyOutlined />;
  if (tone === "repo") return <FolderOutlined />;
  return <ThunderboltOutlined />;
}

export interface BotWorkbenchProps {
  repositories: Repository[];
  dark?: boolean;
  requestedBotId?: string | null;
  active?: boolean;
  browserOpenRequest?: { id: number; url: string } | null;
  workflowTemplates?: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId?: Record<string, WorkflowGraph>;
  onOpenScheduledTasks?: () => void;
  onOpenChannels?: () => void;
}

interface BotActiveStageProps {
  agentId: string;
  dark?: boolean;
  rosterItem: BotRosterItem | null;
  repositories: Repository[];
  partnerAgents: CollabAgentSummary[];
  linkedWorkflows: AgentWorkflowReference[];
  workbenchActive: boolean;
  browser: BotBrowserController;
  requestedInspectorTab?: BotInspectorTab | null;
  requestedAction?: { kind: "dispatch-bg-task" | "task-brief" | "new-chat"; nonce: number } | null;
  rosterOpen: boolean;
  onToggleRoster: () => void;
  onRosterChanged: () => void;
  onOpenSettings: (agentId: string) => void;
  onOpenShare: (agentId: string) => void;
  onSelectBot: (agentId: string) => void;
  onOpenChannels?: () => void;
}

function BotActiveStage({
  agentId,
  dark,
  rosterItem,
  repositories,
  partnerAgents,
  linkedWorkflows,
  workbenchActive,
  browser,
  requestedInspectorTab = null,
  requestedAction = null,
  rosterOpen,
  onToggleRoster,
  onRosterChanged,
  onOpenSettings,
  onOpenShare,
  onSelectBot,
  onOpenChannels,
}: BotActiveStageProps) {
  const { message } = App.useApp();
  const codexAvailable = useAgentRegistryCodexAvailable();
  const cursorAvailable = useAgentRegistryCursorAvailable();
  const opencodeAvailable = useAgentRegistryOpencodeAvailable();
  const qoderAvailable = useAgentRegistryQoderAvailable();
  const antigravityAvailable = useAgentRegistryAntigravityAvailable();
  const deepseekAvailable = useAgentRegistryDeepseekAvailable();
  const codebuddyAvailable = useAgentRegistryCodebuddyAvailable();

  const availableEngines = useMemo(() => {
    const engines: string[] = ["claude"];
    if (codexAvailable) engines.push("codex-rpc");
    if (antigravityAvailable) engines.push("antigravity");
    if (cursorAvailable) engines.push("cursor");
    if (deepseekAvailable) engines.push("deepseek");
    if (codebuddyAvailable) engines.push("codebuddy");
    if (opencodeAvailable) engines.push("opencode");
    if (qoderAvailable) engines.push("qoder");
    return engines;
  }, [
    antigravityAvailable,
    codebuddyAvailable,
    codexAvailable,
    cursorAvailable,
    deepseekAvailable,
    opencodeAvailable,
    qoderAvailable,
  ]);

  const [agent, setAgent] = useState<CollabAgentProfile | null>(null);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [allSummaries, setAllSummaries] = useState<CollabRequirementSummary[]>([]);
  const [allRuns, setRuns] = useState<CollabRequirementSnapshot[]>([]);
  const [threads, setThreads] = useState<BotThread[]>([]);
  const [approvals, setApprovals] = useState<BotApproval[]>([]);
  const [backgroundTasks, setBackgroundTasks] = useState<BotBackgroundTask[]>([]);
  const [routines, setRoutines] = useState<AgentAutomation[]>([]);
  const [localSkills, setLocalSkills] = useState<BotLocalSkill[]>([]);
  const [memoryCount, setMemoryCount] = useState(0);
  const [workspaceFiles, setWorkspaceFiles] = useState<BotWorkspaceFileEntry[]>([]);
  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0);

  const [activeSelection, setActiveSelection] = useState<BotThreadSelection>("__new__");
  const initializedThreadRef = useRef(false);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab | null>(null);

  const [dismissedFailureId, setDismissedFailureId] = useState<string | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [savingDefaultRuntime, setSavingDefaultRuntime] = useState(false);
  const [quickMemoryOpen, setQuickMemoryOpen] = useState(false);
  const [quickMemoryDraft, setQuickMemoryDraft] = useState("");
  const [savingQuickMemory, setSavingQuickMemory] = useState(false);
  const [savingReplyFile, setSavingReplyFile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtimeConfig, setRuntimeConfig] = useState<{ engine: string; model: string | null } | null>(null);
  const [engineOverride, setEngineOverride] = useState<SessionExecutionEngine>();
  const [modelOverride, setModelOverride] = useState<string | undefined>();

  const [taskBriefOpen, setTaskBriefOpen] = useState(false);
  const [bgTaskModalOpen, setBgTaskModalOpen] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [configNotices, setConfigNotices] = useState<BotChatConfigNotice[]>([]);

  useEffect(() => {
    setConfigNotices([]);
  }, [agentId]);

  const handledRequestedActionNonceRef = useRef<number>(0);
  useEffect(() => {
    if (requestedInspectorTab) {
      browser.closePanel();
      setInspectorTab(requestedInspectorTab);
    }
  }, [browser, requestedInspectorTab]);

  useEffect(() => {
    if (browser.open) {
      setInspectorTab(null);
    }
  }, [browser.open]);

  useEffect(() => {
    if (!requestedAction || handledRequestedActionNonceRef.current === requestedAction.nonce) return;
    handledRequestedActionNonceRef.current = requestedAction.nonce;
    if (requestedAction.kind === "dispatch-bg-task") {
      setBgTaskModalOpen(true);
    } else if (requestedAction.kind === "task-brief") {
      setTaskBriefOpen(true);
    } else if (requestedAction.kind === "new-chat") {
      setActiveSelection("__new__");
      setDismissedFailureId(null);
    }
  }, [requestedAction]);
  const [teachModalState, setTeachModalState] = useState<{
    open: boolean;
    editingSkill: BotLocalSkill | null;
    useThreadMessages: boolean;
  }>({ open: false, editingSkill: null, useThreadMessages: true });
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
      const [data, requirements, threadRows, approvalRows, bgTaskRows, allAutomations, skillRows, memoryRows, fileRows] =
        await Promise.all([
          getCollabAgent(agentId),
          listCollabRequirements(null, true),
          listBotThreads(agentId, false).catch(() => [] as BotThread[]),
          listBotApprovals({ agentId }).catch(() => [] as BotApproval[]),
          listBotBackgroundTasks(agentId, null, 80).catch(() => [] as BotBackgroundTask[]),
          listAgentAutomations().catch(() => [] as AgentAutomation[]),
          listBotLocalSkills(agentId).catch(() => [] as BotLocalSkill[]),
          listCollabMemories(agentId, false).catch(() => []),
          listBotWorkspaceFiles(agentId, "").catch(() => [] as BotWorkspaceFileEntry[]),
        ]);
      if (seq !== reloadSeqRef.current) return;

      const bgChildReqIds = new Set(
        bgTaskRows.map((t) => t.childRequirementId).filter((id): id is string => Boolean(id)),
      );

      // Exclude child background task requirements from the foreground conversation runs
      // so they render exclusively as Ekko-style deliverable return cards instead of duplicate user turns.
      const relevant = requirements
        .filter((r) => r.ownerAgentId === agentId && !bgChildReqIds.has(r.id))
        .sort((a, b) => a.createdAt - b.createdAt);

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
      setBackgroundTasks(bgTaskRows);
      setRoutines(allAutomations.filter((r) => r.agentId === agentId));
      setLocalSkills(skillRows);
      setMemoryCount(memoryRows.filter((m) => !m.deletedAt && m.trust !== "candidate").length);
      setWorkspaceFiles(
        fileRows.filter(
          (f) => !f.isDir && !["agent.json", "SOUL.md", "AGENTS.md"].includes(f.relativePath),
        ),
      );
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
    for (const bg of backgroundTasks) {
      if ((bg.status === "queued" || bg.status === "running") && bg.parentThreadId) {
        out.add(bg.parentThreadId);
      }
    }
    return out;
  }, [allRuns, backgroundTasks, liveSessions, threads]);

  const timeline = useMemo(
    () => buildGlobalAgentTimeline(visibleRuns, liveSessions),
    [visibleRuns, liveSessions],
  );

  const threadBgTasks = useMemo(() => {
    if (activeSelection === "__new__") {
      return backgroundTasks.filter((t) => !t.parentThreadId);
    }
    if (activeSelection === "__legacy__") {
      return backgroundTasks.filter((t) => !t.parentThreadId);
    }
    return backgroundTasks.filter((t) => t.parentThreadId === activeSelection);
  }, [activeSelection, backgroundTasks]);

  const {
    active: activeThreadBgTasks,
    delivered: deliveredThreadBgTasks,
    failedOrCancelled: failedThreadBgTasks,
  } = useMemo(() => partitionBackgroundTasks(threadBgTasks), [threadBgTasks]);

  const totalRunningBgCount = useMemo(
    () => backgroundTasks.filter((t) => t.status === "queued" || t.status === "running").length,
    [backgroundTasks],
  );

  const pendingApprovalsAll = useMemo(
    () => approvals.filter((a) => a.status === "pending"),
    [approvals],
  );
  const pendingApprovalsForThread = useMemo(() => {
    if (activeSelection === "__new__") return pendingApprovalsAll.filter((a) => !a.threadId);
    if (activeSelection === "__legacy__") return pendingApprovalsAll.filter((a) => !a.threadId);
    return pendingApprovalsAll.filter((a) => a.threadId === activeSelection);
  }, [activeSelection, pendingApprovalsAll]);

  const boundRepo = useMemo(
    () =>
      rosterItem?.boundRepositoryId != null
        ? repositories.find((r) => r.id === rosterItem.boundRepositoryId) ?? null
        : null,
    [repositories, rosterItem?.boundRepositoryId],
  );

  const activeBotName = agent?.name ?? rosterItem?.agent.name ?? "Bot 搭档";

  const session = useMemo<ClaudeSession>(
    () => ({
      id: `bot-studio:${agentId}:${activeSelection}`,
      claudeSessionId: null,
      repositoryPath: boundRepo?.path ?? workspacePath ?? "",
      repositoryName: activeBotName,
      model: modelOverride === undefined ? runtimeConfig?.model ?? "default" : modelOverride || "default",
      executionEngine: engineOverride ?? normalizeSessionExecutionEngine(runtimeConfig?.engine),
      status: timeline.isActive || busy ? "running" : "idle",
      messages: timeline.messages,
      createdAt: 0,
      pendingPrompt: "",
    }),
    [
      agentId,
      activeSelection,
      boundRepo?.path,
      workspacePath,
      activeBotName,
      modelOverride,
      runtimeConfig,
      engineOverride,
      timeline.isActive,
      timeline.messages,
      busy,
    ],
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

  const ensureActiveThreadId = useCallback(async (initialMessage?: string): Promise<string> => {
    if (activeSelectionRef.current !== "__new__" && activeSelectionRef.current !== "__legacy__") {
      return activeSelectionRef.current;
    }
    const created = await createBotThread(agentId, deriveBotThreadTitle(initialMessage), "chat");
    activeSelectionRef.current = created.id;
    setActiveSelection(created.id);
    return created.id;
  }, [agentId]);

  const applyBotEngineChange = useCallback(
    async (nextEngine: SessionExecutionEngine): Promise<{ label: string; relaxed: boolean }> => {
      const [fresh, matrix] = await Promise.all([
        getCollabAgent(agentId),
        getCollabCapabilityMatrix().catch(() => null),
      ]);
      const cap = matrix?.[canonicalExecutionEngineId(nextEngine)];
      const supportsStrict =
        !cap ||
        (cap.independentInstructions === "verified" &&
          cap.memoryIsolation === "verified" &&
          cap.mcpRestriction === "verified");
      const nextRunPolicy =
        !supportsStrict && fresh.profile.draft.runPolicy.isolation === "strict"
          ? { ...fresh.profile.draft.runPolicy, isolation: "best_effort" as const }
          : fresh.profile.draft.runPolicy;
      const updated = await updateCollabAgent({
        agentId,
        expectedRowVersion: fresh.profile.rowVersion,
        draft: {
          ...fresh.profile.draft,
          engineId: nextEngine,
          runPolicy: nextRunPolicy,
        },
      });
      await publishCollabAgent(agentId, updated.rowVersion, "通过对话调整执行环境");
      setEngineOverride(undefined);
      return {
        label: engineDisplayBadge(nextEngine).label,
        relaxed: nextRunPolicy.isolation !== fresh.profile.draft.runPolicy.isolation,
      };
    },
    [agentId],
  );

  const applyBotRepositoryChange = useCallback(
    async (nextRepositoryId: number | null) => {
      await updateBotRosterPrefs({
        agentId,
        boundRepositoryId: nextRepositoryId,
      });
    },
    [agentId],
  );

  const handlePickEngineFromNotice = useCallback(
    async (nextEngine: SessionExecutionEngine, notice: BotChatConfigNotice) => {
      if (busy) return;
      setBusy(true);
      try {
        const prevLabel = engineDisplayBadge(
          engineOverride ?? runtimeConfig?.engine ?? rosterItem?.agent.engineId,
        ).label;
        const { label, relaxed } = await applyBotEngineChange(nextEngine);
        const line = `执行环境：${prevLabel} → ${label}${relaxed ? "（已自动切换为尽力隔离）" : ""}`;
        setConfigNotices((prev) =>
          prev.map((item) =>
            item.id === notice.id
              ? {
                  ...item,
                  appliedLines: [...item.appliedLines, line],
                  showEnginePicker: false,
                  hint: item.showRepoPicker ? item.hint : undefined,
                }
              : item,
          ),
        );
        message.success(`已将「${activeBotName}」执行环境调整为 ${label}`);
        await reload();
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(false);
      }
    },
    [
      activeBotName,
      applyBotEngineChange,
      busy,
      engineOverride,
      message,
      onRosterChanged,
      reload,
      rosterItem?.agent.engineId,
      runtimeConfig?.engine,
    ],
  );

  const handlePickRepoFromNotice = useCallback(
    async (nextRepositoryId: number | null, notice: BotChatConfigNotice) => {
      if (busy) return;
      setBusy(true);
      try {
        const prevRepoLabel = boundRepo ? boundRepo.displayName?.trim() || boundRepo.name : "独立工作区";
        const nextRepo =
          nextRepositoryId != null
            ? repositories.find((r) => r.id === nextRepositoryId) ?? null
            : null;
        await applyBotRepositoryChange(nextRepositoryId);
        const nextRepoLabel = nextRepo
          ? `${nextRepo.displayName?.trim() || nextRepo.name}（${nextRepo.path}）`
          : "独立工作区";
        const line = `仓库目录：${prevRepoLabel} → ${nextRepoLabel}`;
        setConfigNotices((prev) =>
          prev.map((item) =>
            item.id === notice.id
              ? {
                  ...item,
                  appliedLines: [...item.appliedLines, line],
                  showRepoPicker: false,
                  repoCandidates: undefined,
                  hint: item.showEnginePicker ? item.hint : undefined,
                }
              : item,
          ),
        );
        message.success(
          nextRepo
            ? `已将「${activeBotName}」作用目录绑定为 ${nextRepo.displayName?.trim() || nextRepo.name}`
            : `已将「${activeBotName}」切换为独立工作区`,
        );
        await reload();
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(false);
      }
    },
    [
      activeBotName,
      applyBotRepositoryChange,
      boundRepo,
      busy,
      message,
      onRosterChanged,
      reload,
      repositories,
    ],
  );

  const send = useCallback(
    async (body: string) => {
      if (!body.trim() || busy) return;
      setBusy(true);
      setDismissedFailureId(null);
      try {
        const configCmd = parseBotChatConfigCommand(body, { repositories });
        if (configCmd) {
          const appliedLines: string[] = [];
          const hints: string[] = [];
          let mutated = false;

          if (configCmd.engineIntent?.kind === "set") {
            const prevLabel = engineDisplayBadge(
              engineOverride ?? runtimeConfig?.engine ?? rosterItem?.agent.engineId,
            ).label;
            const { label, relaxed } = await applyBotEngineChange(configCmd.engineIntent.engineId);
            appliedLines.push(
              `执行环境：${prevLabel} → ${label}${relaxed ? "（已自动切换为尽力隔离）" : ""}`,
            );
            mutated = true;
          } else if (configCmd.engineIntent?.kind === "pick") {
            if (configCmd.engineIntent.query) {
              hints.push(`未识别执行环境「${configCmd.engineIntent.query}」，请从下方直接选择。`);
            }
          }

          if (configCmd.repoIntent?.kind === "bind") {
            const prevRepoLabel = boundRepo
              ? boundRepo.displayName?.trim() || boundRepo.name
              : "独立工作区";
            const repo = configCmd.repoIntent.repository;
            await applyBotRepositoryChange(repo.id);
            appliedLines.push(
              `仓库目录：${prevRepoLabel} → ${repo.displayName?.trim() || repo.name}（${repo.path}）`,
            );
            mutated = true;
          } else if (configCmd.repoIntent?.kind === "unbind") {
            const prevRepoLabel = boundRepo
              ? boundRepo.displayName?.trim() || boundRepo.name
              : "独立工作区";
            await applyBotRepositoryChange(null);
            appliedLines.push(`仓库目录：${prevRepoLabel} → 独立工作区`);
            mutated = true;
          } else if (configCmd.repoIntent?.kind === "pick") {
            if (configCmd.repoIntent.candidates && configCmd.repoIntent.candidates.length > 1) {
              hints.push(`匹配到多个包含「${configCmd.repoIntent.query}」的仓库，请点击选择：`);
            } else if (configCmd.repoIntent.query) {
              hints.push(`未找到匹配的仓库「${configCmd.repoIntent.query}」，请从下方选择：`);
            }
          }

          setConfigNotices((prev) => [
            ...prev,
            {
              id: newCollabRequestId("cfg"),
              userPrompt: body.trim(),
              createdAt: Date.now(),
              appliedLines,
              hint: hints.length > 0 ? hints.join(" ") : undefined,
              showEnginePicker: configCmd.engineIntent?.kind === "pick",
              showRepoPicker: configCmd.repoIntent?.kind === "pick",
              repoCandidates:
                configCmd.repoIntent?.kind === "pick" ? configCmd.repoIntent.candidates : undefined,
              unbindRepoLabel: "独立工作区",
            },
          ]);

          if (mutated) {
            message.success(`已更新「${activeBotName}」配置`);
            await reload();
            onRosterChanged();
          }
          return;
        }

        const decision = decideCollabComposerIntent({
          text: body,
          selection: DEFAULT_COLLAB_COMPOSER_SELECTION,
          agents: await listCollabAgents(),
          sessionRequirements: [],
        });
        if (decision.kind === "error") throw new Error(decision.message);
        const targetId = decision.kind === "dispatch" ? decision.agentId : agentId;
        const isPeerHandoff = decision.kind === "dispatch" && targetId !== agentId;

        let targetThreadId: string | undefined;
        if (targetId === agentId) {
          targetThreadId = await ensureActiveThreadId(body);
        }

        await dispatchCollabIntent({
          requestId: newCollabRequestId("bot"),
          originSessionId: isPeerHandoff ? "wise-bot-handoff" : undefined,
          originMessageId: isPeerHandoff ? agentId : undefined,
          agentId: targetId,
          mode: "execute",
          body: decision.kind === "dispatch" ? decision.body : body.trim(),
          modelOverride: targetId === agentId ? modelOverride : undefined,
          engineOverride: targetId === agentId ? engineOverride : undefined,
          threadId: targetThreadId,
        });
        if (isPeerHandoff) message.success("已交接给所选搭档 Bot");
        await reload();
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
        throw e;
      } finally {
        setBusy(false);
      }
    },
    [
      activeBotName,
      agentId,
      applyBotEngineChange,
      applyBotRepositoryChange,
      boundRepo,
      busy,
      engineOverride,
      ensureActiveThreadId,
      message,
      modelOverride,
      onRosterChanged,
      reload,
      repositories,
      rosterItem?.agent.engineId,
      runtimeConfig?.engine,
    ],
  );

  const handleCancel = useCallback(async () => {
    if (stopping || !timeline.activeRun) return;
    setStopping(true);
    try {
      const ops: Promise<unknown>[] = [];
      if (timeline.activeAttempt) {
        ops.push(requestCollabStop(timeline.activeAttempt.id, "user_stopped").catch(() => undefined));
        if (timeline.activeAttempt.sessionId && session.executionEngine === "claude") {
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
      message.info("已停止当前回复");
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setStopping(false);
    }
  }, [message, reload, session.executionEngine, stopping, timeline.activeAttempt, timeline.activeRun]);

  const handleEnableAgent = useCallback(async () => {
    if (!agent || enabling) return;
    setEnabling(true);
    try {
      await setCollabAgentStatus(agent.id, "enable", agent.rowVersion);
      message.success(`已启用「${agent.name}」`);
      await reload();
      onRosterChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setEnabling(false);
    }
  }, [agent, enabling, message, onRosterChanged, reload]);

  const handleChangeAvatarStyle = useCallback(
    async (style: BotAvatarStyle) => {
      try {
        await updateBotRosterPrefs({ agentId, avatarStyle: style });
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      }
    },
    [agentId, message, onRosterChanged],
  );

  const handleChangeAvatarColor = useCallback(
    async (color: string) => {
      try {
        const fresh = await getCollabAgent(agentId);
        await updateCollabAgent({
          agentId,
          expectedRowVersion: fresh.profile.rowVersion,
          avatarColor: color,
        });
        await reload();
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      }
    },
    [agentId, message, onRosterChanged, reload],
  );

  const handleProactiveCheckIn = useCallback(() => {
    const scopeHint = boundRepo
      ? `并结合当前关联项目「${boundRepo.name}」（${boundRepo.path}）的最新状态`
      : "并结合你当前工作目录中的文件、技能与近期记录";
    const prompt = `请立即进行一次主动巡检与进展汇总（${scopeHint}）：\n1. 用 ✓ 列出当前已就绪或已完成的事项；\n2. 指出发现的变化、风险、遗漏或需要同步更新之处；\n3. 给出下一步建议行动；如涉及高风险或对外动作，请主动发起人工审批请求等待我确认。`;
    void send(prompt).catch(() => {});
  }, [boundRepo, send]);

  const handleOpenBgTaskModal = useCallback(async () => {
    if (agent?.status !== "enabled") {
      message.warning("请先启用当前 Bot 后再派发后台任务");
      return;
    }
    if (activeSelectionRef.current === "__new__" || activeSelectionRef.current === "__legacy__") {
      try {
        await ensureActiveThreadId();
      } catch {
        // Non-fatal: can still dispatch without a thread
      }
    }
    setBgTaskModalOpen(true);
  }, [agent?.status, ensureActiveThreadId, message]);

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

  const handleInjectBackgroundFollowup = (prompt: string) => {
    queueInsertText(prompt);
    message.info("已将后台成果带入输入框，可直接发送给主 Bot 汇总");
  };

  const toggleInspector = (tab: BotInspectorTab) => {
    setInspectorTab((prev) => {
      const next = prev === tab ? null : tab;
      if (next) browser.closePanel();
      return next;
    });
  };

  const fileEditor = useBotWorkspaceFileEditor({
    workspacePath,
    paneIndex: BOT_STUDIO_FILE_EDITOR_PANE_INDEX,
    onFileSaved: () => {
      void reload();
      onRosterChanged();
    },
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

  const handleCiteBrowserPage = useCallback(
    (page: { url: string; title: string }) => {
      const snippet = buildBrowserPageCitePrompt(page.url, page.title);
      if (!snippet) return;
      queueInsertText(snippet);
      message.info("已将当前网页链接插入输入框");
    },
    [message, queueInsertText],
  );

  const activeBrowserPage = useMemo(() => {
    if (!browser.open || browser.tabs.length === 0) return null;
    const activeTab =
      browser.tabs.find((t) => t.key === browser.activeKey) ?? browser.tabs[0] ?? null;
    if (!activeTab || isWebPreviewBlankUrl(activeTab.state.url)) return null;
    return {
      url: activeTab.state.url.trim(),
      title: activeTab.state.title?.trim() || webPreviewTabLabel(activeTab.state),
    };
  }, [browser.activeKey, browser.open, browser.tabs]);

  const handleRunRoutineNow = useCallback(
    async (rule: AgentAutomation) => {
      if (runningRoutineId || agent?.status !== "enabled") return;
      setRunningRoutineId(rule.id);
      try {
        await runAgentAutomation(rule.id, newCollabRequestId("manual-routine"));
        message.success(`已触发定时任务「${rule.name}」`);
        const [updatedAutos, updatedThreads] = await Promise.all([
          listAgentAutomations().catch(() => [] as AgentAutomation[]),
          listBotThreads(agentId, false).catch(() => [] as BotThread[]),
        ]);
        const freshRule = updatedAutos.find((r) => r.id === rule.id);
        const latestThreadId =
          freshRule?.lastRun?.threadId ||
          updatedThreads.find((t) => t.automationId === rule.id)?.id ||
          null;
        if (latestThreadId) {
          activeSelectionRef.current = latestThreadId;
          setActiveSelection(latestThreadId);
          setDismissedFailureId(null);
        }
        await reload();
        onRosterChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setRunningRoutineId(null);
      }
    },
    [agent?.status, agentId, message, onRosterChanged, reload, runningRoutineId],
  );

  const latestAssistantReply = useMemo(() => {
    for (let i = timeline.messages.length - 1; i >= 0; i -= 1) {
      const m = timeline.messages[i];
      if (m?.role === "assistant" && typeof m.content === "string" && m.content.trim()) {
        return m.content.trim();
      }
    }
    return "";
  }, [timeline.messages]);

  const latestUserPrompt = useMemo(() => {
    for (let i = visibleRuns.length - 1; i >= 0; i -= 1) {
      const body = visibleRuns[i]?.requirement.body?.trim();
      if (body) return body;
    }
    return "";
  }, [visibleRuns]);

  const handleOpenQuickMemory = useCallback(() => {
    setQuickMemoryDraft(extractMemoryDraftFromReply(latestAssistantReply));
    setQuickMemoryOpen(true);
  }, [latestAssistantReply]);

  const handleSaveQuickMemory = useCallback(async () => {
    const content = quickMemoryDraft.trim();
    if (!content || savingQuickMemory) return;
    setSavingQuickMemory(true);
    try {
      await addCollabMemory({
        agentId,
        scope: "agent",
        content,
        trust: "user",
      });
      setQuickMemoryOpen(false);
      setQuickMemoryDraft("");
      message.success("已保存到长期记忆，后续对话将自动生效");
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSavingQuickMemory(false);
    }
  }, [agentId, message, quickMemoryDraft, reload, savingQuickMemory]);

  const handleSaveLatestReplyToFile = useCallback(async () => {
    if (!latestAssistantReply || savingReplyFile) return;
    setSavingReplyFile(true);
    try {
      const relPath = buildSaveReplyFilePath(activeThread?.title, activeBotName);
      await writeBotWorkspaceFile(agentId, relPath, latestAssistantReply);
      message.success(`已保存到工作区：${relPath}`);
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSavingReplyFile(false);
    }
  }, [activeBotName, activeThread?.title, agentId, latestAssistantReply, message, reload, savingReplyFile]);

  const handlePromoteThreadToRoutine = useCallback(() => {
    const prompt = latestUserPrompt || latestAssistantReply.slice(0, 400);
    if (!prompt) return;
    setRoutinePresetDraft({
      name: `${activeThread?.title && activeThread.title !== "新对话" ? activeThread.title : activeBotName} · 定时执行`,
      prompt,
      triggerKind: "cron",
      scheduleExpr: "0 18 * * 1-5",
      isolateThread: true,
      enabled: true,
    });
    setInspectorTab("routines");
    browser.closePanel();
  }, [activeBotName, activeThread?.title, browser, latestAssistantReply, latestUserPrompt]);

  const defaultEngineNormalized = normalizeSessionExecutionEngine(runtimeConfig?.engine);
  const defaultModelNormalized = runtimeConfig?.model?.trim() || "";
  const currentModelNormalized =
    modelOverride === undefined ? defaultModelNormalized : modelOverride.trim();
  const hasRuntimeOverride = Boolean(
    runtimeConfig &&
      ((engineOverride !== undefined && engineOverride !== defaultEngineNormalized) ||
        (modelOverride !== undefined && currentModelNormalized !== defaultModelNormalized)),
  );

  const handleSaveRuntimeAsDefault = useCallback(async () => {
    if (!agent || !runtimeConfig || savingDefaultRuntime) return;
    setSavingDefaultRuntime(true);
    try {
      const [fresh, matrix] = await Promise.all([
        getCollabAgent(agentId),
        getCollabCapabilityMatrix().catch(() => null),
      ]);
      const nextEngine = engineOverride ?? defaultEngineNormalized;
      const nextModel = currentModelNormalized || null;
      const cap = matrix?.[canonicalExecutionEngineId(nextEngine)];
      const supportsStrict =
        !cap ||
        (cap.independentInstructions === "verified" &&
          cap.memoryIsolation === "verified" &&
          cap.mcpRestriction === "verified");
      const nextRunPolicy =
        !supportsStrict && fresh.profile.draft.runPolicy.isolation === "strict"
          ? { ...fresh.profile.draft.runPolicy, isolation: "best_effort" as const }
          : fresh.profile.draft.runPolicy;
      const updated = await updateCollabAgent({
        agentId,
        expectedRowVersion: fresh.profile.rowVersion,
        draft: {
          ...fresh.profile.draft,
          engineId: nextEngine,
          model: nextModel,
          runPolicy: nextRunPolicy,
        },
      });
      await publishCollabAgent(agentId, updated.rowVersion, "从对话底栏设为默认引擎/模型");
      setEngineOverride(undefined);
      setModelOverride(undefined);
      const relaxedNote =
        nextRunPolicy.isolation !== fresh.profile.draft.runPolicy.isolation
          ? "（已自动切换为尽力隔离）"
          : "";
      message.success(
        `已将 ${engineDisplayBadge(nextEngine).label}${nextModel ? ` · ${nextModel}` : ""} 设为「${activeBotName}」默认配置${relaxedNote}`,
      );
      await reload();
      onRosterChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSavingDefaultRuntime(false);
    }
  }, [
    activeBotName,
    agent,
    agentId,
    currentModelNormalized,
    defaultEngineNormalized,
    engineOverride,
    message,
    onRosterChanged,
    reload,
    runtimeConfig,
    savingDefaultRuntime,
  ]);

  const personaSummary = useMemo(() => extractBotPersonaSummary(agent), [agent]);
  const starterPrompts = useMemo(
    () =>
      buildGlobalAgentStarterPrompts(agent, {
        localSkills,
        routines,
        boundRepositoryName: boundRepo?.name ?? null,
        memoryCount,
        recentFiles: workspaceFiles,
      }),
    [agent, boundRepo?.name, localSkills, memoryCount, routines, workspaceFiles],
  );
  const otherGlobalBotCount = useMemo(
    () => partnerAgents.filter((a) => a.scope === "global" && a.id !== agentId).length,
    [agentId, partnerAgents],
  );
  const visibleFailure =
    !timeline.isActive &&
    timeline.latestFailedRun &&
    timeline.latestFailedRun.requirementId !== dismissedFailureId
      ? timeline.latestFailedRun
      : null;
  const hasStreamContent =
    visibleRuns.length > 0 ||
    threadBgTasks.length > 0 ||
    pendingApprovalsForThread.length > 0 ||
    configNotices.length > 0;
  const conversationTurns = visibleRuns.length;
  const showRoleBadge =
    Boolean(rosterItem?.roleBadge) &&
    rosterItem!.roleBadge.trim() !== activeBotName.trim();
  const showContextMeter =
    conversationTurns > 0 || memoryCount > 0 || deliveredThreadBgTasks.length > 0;
  const composerMoreMenu = useMemo<MenuProps>(() => {
    const items: MenuProps["items"] = [
      {
        key: "task-brief",
        icon: <FormOutlined />,
        label: "五要素派单",
        disabled: agent?.status !== "enabled" || busy,
      },
    ];
    if (timeline.messages.length > 0 && !timeline.isActive && latestAssistantReply) {
      items.push(
        { type: "divider" },
        {
          key: "save-file",
          icon: <SaveOutlined />,
          label: "将最新回复存为文件",
          disabled: savingReplyFile,
        },
        {
          key: "promote-routine",
          icon: <ScheduleOutlined />,
          label: "将本轮任务设为定时",
        },
      );
    }
    if (timeline.messages.length > 0) {
      items.push(
        {
          key: "teach-skill",
          icon: <BookOutlined />,
          label: "沉淀当前对话为技能",
        },
        {
          key: "copy-chat",
          icon: <CopyOutlined />,
          label: "复制对话为 Markdown",
        },
      );
    }
    return {
      items,
      onClick: ({ key }) => {
        if (key === "task-brief") {
          setTaskBriefOpen(true);
        } else if (key === "save-file") {
          void handleSaveLatestReplyToFile();
        } else if (key === "promote-routine") {
          handlePromoteThreadToRoutine();
        } else if (key === "teach-skill") {
          setTeachModalState({ open: true, editingSkill: null, useThreadMessages: true });
        } else if (key === "copy-chat") {
          const title = activeThread?.title || activeBotName;
          const md = [
            `# ${title}`,
            "",
            ...timeline.messages.map((m) => {
              const role = m.role === "user" ? "用户" : activeBotName;
              const text = typeof m.content === "string" ? m.content : "";
              return `### ${role}\n\n${text}`;
            }),
          ].join("\n\n");
          void navigator.clipboard
            ?.writeText(md)
            .then(() => message.success("已复制当前对话为 Markdown"))
            .catch(() => message.error("复制失败，请检查剪贴板权限"));
        }
      },
    };
  }, [
    activeBotName,
    activeThread?.title,
    agent?.status,
    busy,
    handlePromoteThreadToRoutine,
    handleSaveLatestReplyToFile,
    latestAssistantReply,
    message,
    savingReplyFile,
    timeline.isActive,
    timeline.messages,
  ]);

  return (
    <div className="bot-studio-stage app-claude-chat">
      <BotFloatingHeader
        rosterItem={rosterItem}
        agent={agent}
        activeThread={activeThread}
        threads={threads}
        activeSelection={activeSelection}
        rosterOpen={rosterOpen}
        threadsOpen={threadsOpen}
        inspectorTab={inspectorTab}
        browserOpen={browser.open}
        runningBgCount={totalRunningBgCount}
        pendingApprovalCount={pendingApprovalsAll.length}
        isForegroundActive={timeline.isActive}
        boundRepositoryName={boundRepo?.name ?? null}
        onToggleRoster={onToggleRoster}
        onToggleThreads={() => setThreadsOpen((v) => !v)}
        onSelectThread={(sel) => {
          setActiveSelection(sel);
          setDismissedFailureId(null);
        }}
        onCreateNewThread={() => {
          setActiveSelection("__new__");
          setDismissedFailureId(null);
        }}
        onToggleInspector={toggleInspector}
        onDispatchBackgroundTask={() => void handleOpenBgTaskModal()}
        onOpenTaskBrief={() => setTaskBriefOpen(true)}
        onOpenBrowser={handleToggleBrowser}
        onOpenShare={() => onOpenShare(agentId)}
        onOpenSettings={() => onOpenSettings(agentId)}
        onChangeAvatarStyle={(style) => void handleChangeAvatarStyle(style)}
        onChangeAvatarColor={(color) => void handleChangeAvatarColor(color)}
        onProactiveCheckIn={handleProactiveCheckIn}
        linkedWorkflows={linkedWorkflows}
      />

      <div className="bot-studio-stage__body">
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
            onCreateNew={() => {
              setActiveSelection("__new__");
              setDismissedFailureId(null);
            }}
            onChanged={() => {
              void reload();
              onRosterChanged();
            }}
            onTeachThread={() =>
              setTeachModalState({ open: true, editingSkill: null, useThreadMessages: true })
            }
          />
        )}

        <div className="bot-studio-stage__main">
          {error && (
            <Alert
              type="error"
              message={error}
              className="bot-studio-stage__banner"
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
              className="bot-studio-stage__banner"
              message="启用该 Bot 角色后，即可直接对话、并行安排后台任务或运行自动化 Routine。"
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

          {!hasStreamContent && !error ? (
            <div className="bot-studio-welcome">
              <div className="bot-studio-welcome__avatar">
                <BotAvatar
                  style={rosterItem?.avatarStyle ?? "mascot"}
                  color={agent?.avatarColor ?? rosterItem?.agent.avatarColor}
                  size={56}
                />
              </div>
              <div className="bot-studio-welcome__title-row">
                <h2>你好，我是{activeBotName}</h2>
                {showRoleBadge && <Tag color="blue">{rosterItem!.roleBadge}</Tag>}
              </div>
              <p className="bot-studio-welcome__desc">{personaSummary}</p>

              {routines.length > 0 && (
                <div className="bot-studio-welcome__routines" aria-label="快捷定时任务">
                  {routines.slice(0, 2).map((rule) => {
                    const runDisabled =
                      agent?.status !== "enabled" || busy || Boolean(runningRoutineId);
                    return (
                      <div
                        key={rule.id}
                        className={`bot-welcome-routine-pill${
                          !runDisabled ? " bot-welcome-routine-pill--clickable" : ""
                        }`}
                        role="button"
                        tabIndex={runDisabled ? -1 : 0}
                        onClick={() => {
                          if (!runDisabled) void handleRunRoutineNow(rule);
                        }}
                        onKeyDown={(e) => {
                          if (!runDisabled && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            void handleRunRoutineNow(rule);
                          }
                        }}
                      >
                        <span
                          className={`bot-welcome-routine-pill__dot${
                            rule.enabled ? " bot-welcome-routine-pill__dot--on" : ""
                          }`}
                          aria-hidden
                        />
                        <span className="bot-welcome-routine-pill__name" title={rule.name}>
                          {rule.name}
                        </span>
                        <span className="bot-welcome-routine-pill__schedule">
                          {formatRoutineTriggerShort(rule)}
                        </span>
                        {rule.lastRun?.threadId && (
                          <button
                            type="button"
                            className="bot-welcome-routine-pill__link"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveSelection(rule.lastRun!.threadId!);
                              setDismissedFailureId(null);
                            }}
                          >
                            上次结果
                          </button>
                        )}
                        <Button
                          size="small"
                          type="link"
                          icon={<PlayCircleOutlined />}
                          loading={runningRoutineId === rule.id}
                          disabled={runDisabled}
                          className="bot-welcome-routine-pill__run"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRunRoutineNow(rule);
                          }}
                        >
                          立即运行
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="bot-studio-welcome__actions">
                <Button
                  type="primary"
                  ghost
                  icon={<RadarChartOutlined />}
                  disabled={agent?.status !== "enabled" || busy}
                  onClick={handleProactiveCheckIn}
                >
                  主动巡检一次
                </Button>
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
            </div>
          ) : (
            <div className="bot-studio-stream">
              {visibleRuns.length > 0 && (
                <div className="bot-studio-stream__messages">
                  <ClaudeSessionMessagesColumn session={session} listVariant="chat" />
                </div>
              )}

              {(pendingApprovalsForThread.length > 0 ||
                deliveredThreadBgTasks.length > 0 ||
                failedThreadBgTasks.length > 0 ||
                activeThreadBgTasks.length > 0 ||
                timeline.isActive) && (
                <div
                  className={`bot-studio-stream__dock${
                    visibleRuns.length === 0 ? " bot-studio-stream__dock--full" : ""
                  }`}
                >
                  {visibleRuns.length > 0 &&
                    (pendingApprovalsForThread.length > 0 ||
                      deliveredThreadBgTasks.length > 0 ||
                      failedThreadBgTasks.length > 0 ||
                      activeThreadBgTasks.length > 0) && (
                      <div className="bot-studio-dock-bar">
                        <div className="bot-studio-dock-bar__summary">
                          {pendingApprovalsForThread.length > 0 && (
                            <Tag color="warning" bordered={false}>
                              待审批 {pendingApprovalsForThread.length}
                            </Tag>
                          )}
                          {activeThreadBgTasks.length > 0 && (
                            <Tag color="processing" bordered={false}>
                              后台运行 {activeThreadBgTasks.length}
                            </Tag>
                          )}
                          {deliveredThreadBgTasks.length > 0 && (
                            <Tag color="success" bordered={false}>
                              成果已回传 {deliveredThreadBgTasks.length}
                            </Tag>
                          )}
                          {failedThreadBgTasks.length > 0 && (
                            <Tag color="error" bordered={false}>
                              异常/取消 {failedThreadBgTasks.length}
                            </Tag>
                          )}
                        </div>
                        <button
                          type="button"
                          className="bot-studio-dock-bar__toggle"
                          onClick={() => setDockCollapsed((v) => !v)}
                        >
                          {dockCollapsed ? (
                            <>
                              <span>展开卡片</span>
                              <UpOutlined />
                            </>
                          ) : (
                            <>
                              <span>收起</span>
                              <DownOutlined />
                            </>
                          )}
                        </button>
                      </div>
                    )}

                  {!dockCollapsed && (
                    <div className="bot-studio-stream__cards">
                      {pendingApprovalsForThread.map((item) => (
                        <BotApprovalCard
                          key={item.id}
                          approval={item}
                          onDecided={() => {
                            void reload();
                            onRosterChanged();
                          }}
                        />
                      ))}

                      {deliveredThreadBgTasks.map((task) => (
                        <BotBackgroundTaskCard
                          key={task.id}
                          task={task}
                          onChanged={() => {
                            void reload();
                            onRosterChanged();
                          }}
                          onInjectFollowup={handleInjectBackgroundFollowup}
                          onCiteFile={(file) => {
                            queueInsertText(`请参考后台产物文件 \`${file}\`：`);
                            message.info(`已插入文件引用：${file}`);
                          }}
                        />
                      ))}

                      {failedThreadBgTasks.map((task) => (
                        <BotBackgroundTaskCard
                          key={task.id}
                          task={task}
                          onChanged={() => {
                            void reload();
                            onRosterChanged();
                          }}
                        />
                      ))}

                      {activeThreadBgTasks.map((task) => (
                        <BotBackgroundTaskCard
                          key={task.id}
                          task={task}
                          compact
                          onChanged={() => {
                            void reload();
                            onRosterChanged();
                          }}
                        />
                      ))}
                    </div>
                  )}

                  {configNotices.length > 0 && (
                    <div className="bot-studio-stream__config-notices">
                      {configNotices.map((notice) => (
                        <BotChatConfigNoticeCard
                          key={notice.id}
                          notice={notice}
                          currentEngineId={
                            engineOverride ?? runtimeConfig?.engine ?? rosterItem?.agent.engineId
                          }
                          currentRepositoryId={boundRepo?.id ?? null}
                          availableEngines={availableEngines}
                          repositories={repositories}
                          busy={busy}
                          onPickEngine={(eng, n) => void handlePickEngineFromNotice(eng, n)}
                          onPickRepository={(repoId, n) => void handlePickRepoFromNotice(repoId, n)}
                          onDismiss={(id) =>
                            setConfigNotices((prev) => prev.filter((item) => item.id !== id))
                          }
                        />
                      ))}
                    </div>
                  )}

                  {timeline.isActive && (
                    <div className="bot-studio-stream__thinking-row">
                      <div className="bot-thinking-indicator" role="status" aria-live="polite">
                        <span className="bot-thinking-indicator__dots" aria-hidden>
                          <span style={{ background: agent?.avatarColor ?? "var(--ant-color-primary)" }} />
                          <span style={{ background: agent?.avatarColor ?? "var(--ant-color-primary)" }} />
                          <span style={{ background: agent?.avatarColor ?? "var(--ant-color-primary)" }} />
                        </span>
                        <span>{activeBotName} 正在思考执行中…</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="app-claude-chat-bottom bot-studio-composer-wrap">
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

            <div className="bot-studio-context-strip">
              <div className="bot-studio-context-strip__left">
                <ClaudeChatQuickActionsChrome
                  extraTrailingSlot={
                    <>
                      <button
                        type="button"
                        className="app-session-quick-pill"
                        onClick={() => void handleOpenBgTaskModal()}
                        disabled={agent?.status !== "enabled" || busy}
                        title="并行派发多引擎 / 多搭档后台任务，完成后成果自动回传到当前对话"
                      >
                        <ThunderboltOutlined />
                        <span>派发后台任务</span>
                      </button>
                      {timeline.messages.length > 0 && !timeline.isActive && latestAssistantReply && (
                        <Popover
                          trigger="click"
                          open={quickMemoryOpen}
                          onOpenChange={(open) => {
                            if (open) {
                              handleOpenQuickMemory();
                            } else {
                              setQuickMemoryOpen(false);
                            }
                          }}
                          content={
                            <div className="bot-quick-memory-popover">
                              <Typography.Text strong style={{ fontSize: 12 }}>
                                沉淀为长期记忆
                              </Typography.Text>
                              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                将本次偏好、规范或结论保存为「用户明确偏好」，后续所有对话自动生效。
                              </Typography.Text>
                              <Input.TextArea
                                rows={3}
                                value={quickMemoryDraft}
                                onChange={(e) => setQuickMemoryDraft(e.target.value)}
                                placeholder="例如：日报固定分为「今日完成 / 进行中 / 风险 / 明日计划」四段，用要点列出…"
                                autoFocus
                                onKeyDown={(e) => {
                                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                    e.preventDefault();
                                    void handleSaveQuickMemory();
                                  }
                                }}
                              />
                              <div className="bot-quick-memory-popover__actions">
                                <Button size="small" onClick={() => setQuickMemoryOpen(false)}>
                                  取消
                                </Button>
                                <Button
                                  size="small"
                                  type="primary"
                                  loading={savingQuickMemory}
                                  disabled={!quickMemoryDraft.trim()}
                                  onClick={() => void handleSaveQuickMemory()}
                                >
                                  保存记忆
                                </Button>
                              </div>
                            </div>
                          }
                        >
                          <button
                            type="button"
                            className="app-session-quick-pill"
                            title="将本轮结论或偏好一键存入长期记忆"
                          >
                            <BulbOutlined />
                            <span>记住要点</span>
                          </button>
                        </Popover>
                      )}
                      {activeBrowserPage && (
                        <button
                          type="button"
                          className="app-session-quick-pill bot-browser-pill--active"
                          onClick={() => handleCiteBrowserPage(activeBrowserPage)}
                          title={`将当前内置浏览器页面「${activeBrowserPage.title}」引用到输入框`}
                        >
                          <LinkOutlined />
                          <span>引用网页</span>
                        </button>
                      )}
                      <Dropdown trigger={["click"]} menu={composerMoreMenu} placement="topLeft">
                        <button
                          type="button"
                          className="app-session-quick-pill"
                          title="更多快捷操作（五要素派单、存为文件、设为定时、沉淀技能等）"
                        >
                          <MoreOutlined />
                          <span>更多</span>
                        </button>
                      </Dropdown>
                    </>
                  }
                  sessionId={session.id}
                  composerSessionBusyWithoutEnqueue={busy || timeline.isActive || agent?.status !== "enabled"}
                  onCreateNewSession={
                    hasStreamContent
                      ? () => {
                          setActiveSelection("__new__");
                          setDismissedFailureId(null);
                        }
                      : undefined
                  }
                />
              </div>

              {showContextMeter && (
                <Popover
                  trigger="click"
                  placement="topRight"
                  content={
                    <div className="bot-context-inspector-popover">
                      <div className="bot-context-inspector-popover__title">
                        下一轮自动注入的 Bot 上下文
                      </div>
                      <div className="bot-context-inspector-popover__rows">
                        <div className="bot-context-inspector-row">
                          <span>本地时间与星期</span>
                          <Tag bordered={false} color="blue" style={{ margin: 0 }}>自动注入</Tag>
                        </div>
                        <div className="bot-context-inspector-row">
                          <span>当前线程对话历史</span>
                          <span>{Math.min(conversationTurns, 10)} / 10 轮</span>
                        </div>
                        <button
                          type="button"
                          className="bot-context-inspector-row bot-context-inspector-row--link"
                          onClick={() => toggleInspector("memory")}
                        >
                          <span>已生效长期记忆</span>
                          <span>{memoryCount} 条 →</span>
                        </button>
                        <button
                          type="button"
                          className="bot-context-inspector-row bot-context-inspector-row--link"
                          onClick={() => toggleInspector("files")}
                        >
                          <span>工作区自动感知文件</span>
                          <span>{Math.min(workspaceFiles.length, 24)} 个 →</span>
                        </button>
                        <button
                          type="button"
                          className="bot-context-inspector-row bot-context-inspector-row--link"
                          onClick={() => toggleInspector("skills")}
                        >
                          <span>专属技能（含简介）</span>
                          <span>{localSkills.length} 个 →</span>
                        </button>
                        <button
                          type="button"
                          className="bot-context-inspector-row bot-context-inspector-row--link"
                          onClick={() => toggleInspector("routines")}
                        >
                          <span>已配置定时任务</span>
                          <span>{routines.length} 个 →</span>
                        </button>
                        <div className="bot-context-inspector-row">
                          <span>关联项目工作区</span>
                          <span>{boundRepo?.name ?? "独立工作区"}</span>
                        </div>
                        {deliveredThreadBgTasks.length > 0 && (
                          <button
                            type="button"
                            className="bot-context-inspector-row bot-context-inspector-row--link"
                            onClick={() => toggleInspector("tasks")}
                          >
                            <span>后台已回传成果</span>
                            <span>{deliveredThreadBgTasks.length} 项 →</span>
                          </button>
                        )}
                      </div>
                    </div>
                  }
                >
                  <button
                    type="button"
                    className="bot-studio-context-meter bot-studio-context-meter--interactive"
                    title="点击查看下一轮将注入给 Bot 的全部上下文"
                  >
                    <span>
                      上下文 · {conversationTurns} 轮
                      {memoryCount > 0 ? ` · ${memoryCount} 记忆` : ""}
                      {deliveredThreadBgTasks.length > 0 ? ` · ${deliveredThreadBgTasks.length} 回传` : ""}
                    </span>
                    <span className="bot-studio-context-meter__bar" aria-hidden>
                      <span
                        className="bot-studio-context-meter__fill"
                        style={{ width: `${Math.min(100, Math.max(8, conversationTurns * 10))}%` }}
                      />
                    </span>
                  </button>
                </Popover>
              )}
            </div>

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
                // Note: background tasks run asynchronously and NEVER block the main composer!
                disabled: agent?.status !== "enabled" || busy || timeline.isActive,
                insertRequest,
                placeholder: timeline.isActive
                  ? `${activeBotName} 正在思考回复，可点击右侧停止按钮中止…`
                  : activeThreadBgTasks.length > 0
                    ? `后台有 ${activeThreadBgTasks.length} 项任务并行推进中，你可以继续交代其他事情…`
                    : otherGlobalBotCount > 0
                      ? `直接输入目标或 @搭档 协同，Enter 发送`
                      : `告诉「${activeBotName}」你想完成的目标，Enter 发送`,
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
                        setModelOverride(
                          resolveEngineSwitchComposerModel(engine, session.model, session.executionEngine!),
                        );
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
                    {hasRuntimeOverride && (
                      <Tooltip title={`将当前引擎与模型保存为「${activeBotName}」的永久默认配置`}>
                        <Button
                          size="small"
                          type="link"
                          icon={<CheckOutlined />}
                          loading={savingDefaultRuntime}
                          disabled={busy || session.status === "running"}
                          className="bot-runtime-save-default-btn"
                          onClick={() => void handleSaveRuntimeAsDefault()}
                        >
                          设为默认
                        </Button>
                      </Tooltip>
                    )}
                  </>
                ),
              }}
            />
            {(hasStreamContent || Boolean(turnTiming) || Boolean(executionSession)) && (
              <ExecutionEngineStatusBar
                engine={session.executionEngine!}
                turnTiming={turnTiming}
                session={executionSession}
                showUnavailableContext
              />
            )}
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
            backgroundTasks={backgroundTasks}
            activeThreadId={activeThread?.id ?? null}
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
            onOpenPeerBot={onSelectBot}
            onDispatchBackgroundTask={() => void handleOpenBgTaskModal()}
            onInjectBackgroundFollowup={handleInjectBackgroundFollowup}
            onOpenChannelsWorkbench={onOpenChannels}
            onChanged={() => {
              void reload();
              onRosterChanged();
            }}
          />
        )}

        {browser.open && (
          <BotBrowserPanel
            tabs={browser.tabs}
            activeKey={browser.activeKey}
            visible={workbenchActive}
            onSelectTab={browser.selectTab}
            onNewTab={browser.openNewBlankTab}
            onOpenUrl={browser.openUrl}
            onCloseTab={browser.closeTab}
            onUpdateTab={browser.updateTab}
            onCiteCurrentPage={handleCiteBrowserPage}
            onClose={browser.closePanel}
          />
        )}
      </div>

      <BotBackgroundTaskModal
        open={bgTaskModalOpen}
        parentAgentId={agentId}
        parentAgentName={activeBotName}
        parentThreadId={activeThread?.id ?? null}
        defaultEngineId={session.executionEngine ?? "claude"}
        boundRepositoryId={rosterItem?.boundRepositoryId ?? null}
        repositories={repositories}
        availableEngines={availableEngines}
        partnerAgents={partnerAgents}
        onClose={() => setBgTaskModalOpen(false)}
        onDispatched={() => {
          void reload();
          onRosterChanged();
        }}
      />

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
        onSaved={() => {
          void reload();
          onRosterChanged();
        }}
        onCreateRoutineFromSkill={handleConvertSkillToRoutine}
      />
    </div>
  );
}

const VALID_BOT_INSPECTOR_TABS = new Set<BotInspectorTab>([
  "tasks",
  "files",
  "routines",
  "skills",
  "memory",
  "approvals",
  "team",
  "channels",
]);

export const BotWorkbench = memo(function BotWorkbench({
  repositories,
  dark,
  requestedBotId,
  active = true,
  browserOpenRequest = null,
  workflowTemplates = [],
  workflowGraphsByWorkflowId = {},
  onOpenScheduledTasks,
  onOpenChannels,
}: BotWorkbenchProps) {
  const { message } = App.useApp();
  const browser = useBotBrowserTabs();
  const lastBrowserRequestIdRef = useRef(0);
  useEffect(() => {
    if (!browserOpenRequest || browserOpenRequest.id === lastBrowserRequestIdRef.current) return;
    lastBrowserRequestIdRef.current = browserOpenRequest.id;
    browser.openUrl(browserOpenRequest.url);
  }, [browser, browserOpenRequest]);
  const [roster, setRoster] = useState<BotRosterItem[]>([]);
  const [teams, setTeams] = useState<CollabAgentGroup[]>([]);
  const [allAgents, setAllAgents] = useState<CollabAgentSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [selection, setSelection] = useState<BotWorkbenchSelection>(null);
  const [rosterOpen, setRosterOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  const [creatingTeam, setCreatingTeam] = useState<{
    open: boolean;
    initialAgentIds?: string[];
  }>({ open: false });
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [sharingBotId, setSharingBotId] = useState<string | null>(null);
  const [provisioningTemplateId, setProvisioningTemplateId] = useState<string | null>(null);
  const [provisioningTeamPresetId, setProvisioningTeamPresetId] = useState<BotTeamPreset["id"] | null>(null);
  const [templateCategory, setTemplateCategory] = useState<"all" | BotTemplateCategory>("all");
  const [modalTemplateCategory, setModalTemplateCategory] = useState<"all" | BotTemplateCategory>("all");
  const [requestedInspectorTab, setRequestedInspectorTab] = useState<BotInspectorTab | null>(null);
  const [requestedAction, setRequestedAction] = useState<{
    kind: "dispatch-bg-task" | "task-brief" | "new-chat";
    nonce: number;
  } | null>(null);
  const actionNonceRef = useRef(0);

  const selectedBotId = selection?.kind === "bot" ? selection.agentId : null;
  const selectedTeamId = selection?.kind === "team" ? selection.groupId : null;

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("bot");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("bot", peeked.id);
      if (!intent) return;
      if (intent.agentId) {
        setSelection({ kind: "bot", agentId: intent.agentId });
      }
      if (intent.tab && VALID_BOT_INSPECTOR_TABS.has(intent.tab as BotInspectorTab)) {
        setRequestedInspectorTab(intent.tab as BotInspectorTab);
      }
      if (intent.action === "dispatch-bg-task" || intent.action === "task-brief") {
        actionNonceRef.current += 1;
        setRequestedAction({ kind: intent.action, nonce: actionNonceRef.current });
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, []);

  const selectionRef = useRef<BotWorkbenchSelection>(selection);
  selectionRef.current = selection;

  const loadRoster = useCallback(async () => {
    setLoading(true);
    try {
      const [items, agents, groupRows] = await Promise.all([
        listBotRoster(false),
        listCollabAgents(false).catch(() => [] as CollabAgentSummary[]),
        listCollabGroups(false).catch(() => [] as CollabAgentGroup[]),
      ]);
      setRoster(items);
      setAllAgents(agents);
      setTeams(groupRows);
      syncBotActivityBadgeFromRoster(items);
      const nextSelection = resolveInitialWorkbenchSelection(
        items,
        groupRows,
        requestedBotId,
        selectionRef.current,
      );
      setSelection(nextSelection);
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setLoading(false);
    }
  }, [message, requestedBotId]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let timer: number | undefined;
    const scheduleLoad = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed) void loadRoster();
      }, 220);
    };
    void loadRoster();
    void onCollabChanged(() => scheduleLoad())
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      unlisten?.();
    };
  }, [loadRoster]);

  useEffect(() => {
    if (requestedBotId && roster.some((item) => item.agent.id === requestedBotId)) {
      setSelection({ kind: "bot", agentId: requestedBotId });
    }
  }, [requestedBotId, roster]);

  const handleSelectBot = useCallback(
    (agentId: string) => {
      setSelection({ kind: "bot", agentId });
      const target = roster.find((item) => item.agent.id === agentId);
      if (target?.hasUnread) {
        void markBotRead(agentId)
          .then(() => void loadRoster())
          .catch(() => {});
      }
    },
    [loadRoster, roster],
  );

  const handleSelectTeam = useCallback((groupId: string) => {
    setSelection({ kind: "team", groupId });
  }, []);

  const handleQuickCreateFromTemplate = useCallback(
    async (tpl: GlobalBotTemplate) => {
      setProvisioningTemplateId(tpl.id);
      try {
        const existingCount = roster.filter((r) => r.agent.name.startsWith(tpl.label)).length;
        const name = existingCount > 0 ? `${tpl.label} ${existingCount + 1}` : tpl.label;
        const created = await createCollabAgent({
          name,
          description: tpl.description,
          avatarColor: tpl.avatarColor,
          config: buildGlobalBotAgentConfig(tpl),
        });
        if (created.status !== "enabled") {
          await setCollabAgentStatus(created.id, "enable", created.rowVersion).catch(() => {});
        }
        await updateBotRosterPrefs({
          agentId: created.id,
          pinned: roster.filter((r) => r.pinned).length < 5,
          avatarStyle: tpl.avatarStyle ?? "pixel",
          roleBadge: tpl.roleBadge ?? tpl.label,
        }).catch(() => {});
        if (tpl.suggestedRoutine) {
          await saveAgentAutomation({
            id: "",
            name: tpl.suggestedRoutine.name,
            agentId: created.id,
            prompt: tpl.suggestedRoutine.prompt,
            triggerKind: tpl.suggestedRoutine.triggerKind,
            intervalMinutes: tpl.suggestedRoutine.intervalMinutes ?? 60,
            scheduleExpr: tpl.suggestedRoutine.scheduleExpr ?? "",
            eventName: tpl.suggestedRoutine.eventName ?? "",
            webhookToken: null,
            skillId: null,
            isolateThread: true,
            enabled: false,
            nextRunAt: 0,
            revision: 0,
            lastRun: null,
          }).catch(() => {});
        }
        message.success(`已创建并启用 Bot「${created.name}」`);
        setTemplatesOpen(false);
        setSelection({ kind: "bot", agentId: created.id });
        await loadRoster();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setProvisioningTemplateId(null);
      }
    },
    [loadRoster, message, roster],
  );

  const handleProvisionTeamPreset = useCallback(
    async (presetId: BotTeamPreset["id"] = "dev-full-lifecycle") => {
      const preset = findBotTeamPreset(presetId);
      const presetTemplates = preset.templateIds
        .map((id) => GLOBAL_BOT_TEMPLATES.find((t) => t.id === id))
        .filter((t): t is GlobalBotTemplate => Boolean(t));
      if (presetTemplates.length === 0) return;

      setProvisioningTeamPresetId(preset.id);
      try {
        const createdIds: string[] = [];
        let leadAgentId: string | null = null;
        const usedNames = new Set(roster.map((r) => r.agent.name));
        for (const [idx, tpl] of presetTemplates.entries()) {
          let name = tpl.label;
          let suffix = 2;
          while (usedNames.has(name)) {
            name = `${tpl.label} ${suffix}`;
            suffix += 1;
          }
          usedNames.add(name);

          const created = await createCollabAgent({
            name,
            description: tpl.description,
            avatarColor: tpl.avatarColor,
            config: buildGlobalBotAgentConfig(tpl),
          });
          if (created.status !== "enabled") {
            await setCollabAgentStatus(created.id, "enable", created.rowVersion).catch(() => {});
          }
          await updateBotRosterPrefs({
            agentId: created.id,
            pinned: false,
            pinOrder: idx + 1,
            avatarStyle: tpl.avatarStyle ?? "pixel",
            roleBadge: tpl.roleBadge ?? tpl.label,
          }).catch(() => {});
          if (tpl.suggestedRoutine) {
            await saveAgentAutomation({
              id: "",
              name: tpl.suggestedRoutine.name,
              agentId: created.id,
              prompt: tpl.suggestedRoutine.prompt,
              triggerKind: tpl.suggestedRoutine.triggerKind,
              intervalMinutes: tpl.suggestedRoutine.intervalMinutes ?? 60,
              scheduleExpr: tpl.suggestedRoutine.scheduleExpr ?? "",
              eventName: tpl.suggestedRoutine.eventName ?? "",
              webhookToken: null,
              skillId: null,
              isolateThread: true,
              enabled: false,
              nextRunAt: 0,
              revision: 0,
              lastRun: null,
            }).catch(() => {});
          }
          if (preset.leadTemplateId === tpl.id) {
            leadAgentId = created.id;
          }
          createdIds.push(created.id);
        }

        const usedTeamNames = new Set(teams.filter((t) => !t.archivedAt).map((t) => t.name));
        let teamName = preset.label;
        let teamSuffix = 2;
        while (usedTeamNames.has(teamName)) {
          teamName = `${preset.label} ${teamSuffix}`;
          teamSuffix += 1;
        }
        const effectiveOrgMode = preset.orgMode ?? "lead";
        const effectiveLeadId =
          effectiveOrgMode === "lead" ? leadAgentId ?? createdIds[0] ?? null : null;
        const createdTeam = await createCollabGroup({
          name: teamName,
          description: preset.description,
          avatarColor: preset.id === "dev-full-lifecycle" ? "#4f46e5" : "#ec4899",
          orgMode: effectiveOrgMode,
          leadAgentId: effectiveLeadId,
          templatePresetId: preset.id,
          pinned: true,
          projectId: null,
          repositoryId: null,
          agentIds: createdIds,
          scope: {
            agentsMd: `团队目标：${preset.description}\n协作方式：由团队统领统一接收目标并梳理全体成员分工，按阶段通过 @成员 精准派发任务，各成员专注交付并向统领汇报，最终由统领汇总结果给用户。`,
            knowledgeRefs: [],
            skillsEnable: [],
            skillsDisable: [],
            mcpsEnable: [],
            mcpsDisable: [],
          },
          requestId: newCollabRequestId(`preset-team-${preset.id}`),
        });

        message.success(
          `已一键组建团队 Bot「${createdTeam.name}」（${presetTemplates.map((t) => t.label).join(" / ")}）`,
        );
        setSelection({ kind: "team", groupId: createdTeam.id });
        await loadRoster();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setProvisioningTeamPresetId(null);
      }
    },
    [loadRoster, message, roster, teams],
  );

  const visibleOnboardingTemplates = useMemo(
    () => filterGlobalBotTemplates(templateCategory),
    [templateCategory],
  );

  const visibleModalTemplates = useMemo(
    () => filterGlobalBotTemplates(modalTemplateCategory),
    [modalTemplateCategory],
  );

  const teamPresetMenuItems = useMemo<MenuProps["items"]>(
    () =>
      BOT_TEAM_PRESETS.map((preset) => ({
        key: preset.id,
        label: (
          <div className="bot-team-preset-menu__item">
            <div className="bot-team-preset-menu__title">
              <span>{preset.label}</span>
              <span className="bot-team-preset-menu__count">{preset.templateIds.length} 位</span>
            </div>
            <div className="bot-team-preset-menu__desc">{preset.description}</div>
          </div>
        ),
        onClick: () => void handleProvisionTeamPreset(preset.id),
      })),
    [handleProvisionTeamPreset],
  );

  const selectedRosterItem = useMemo(
    () => roster.find((item) => item.agent.id === selectedBotId) ?? null,
    [roster, selectedBotId],
  );

  useEffect(() => {
    if (!active || !selectedBotId || !selectedRosterItem?.hasUnread) return;
    const needsReadSync =
      selectedRosterItem.lastReadAt === 0 ||
      selectedRosterItem.latestActivityAt > selectedRosterItem.lastReadAt;
    if (!needsReadSync) return;
    void markBotRead(selectedBotId)
      .then(() => void loadRoster())
      .catch(() => {});
  }, [
    active,
    loadRoster,
    selectedBotId,
    selectedRosterItem?.hasUnread,
    selectedRosterItem?.lastReadAt,
    selectedRosterItem?.latestActivityAt,
  ]);

  const sharingBotName = useMemo(
    () => roster.find((item) => item.agent.id === sharingBotId)?.agent.name,
    [roster, sharingBotId],
  );

  const agentLinksById = useMemo(
    () =>
      indexAgentCapabilityLinks({
        agents: allAgents,
        templates: workflowTemplates,
        graphsByWorkflowId: workflowGraphsByWorkflowId,
        automations: [],
      }),
    [allAgents, workflowGraphsByWorkflowId, workflowTemplates],
  );

  const selectedLinkedWorkflows = useMemo(
    () => (selectedBotId ? agentLinksById[selectedBotId]?.workflows ?? [] : []),
    [agentLinksById, selectedBotId],
  );

  const selectedTeam = useMemo(
    () =>
      selectedTeamId
        ? teams.find((t) => !t.archivedAt && t.id === selectedTeamId) ?? null
        : null,
    [selectedTeamId, teams],
  );

  return (
    <div className="bot-workbench" aria-label="Bot 搭档工作台">
      {rosterOpen && (
        <BotRosterSidebar
          roster={roster}
          teams={teams}
          selectedBotId={selectedBotId}
          selectedTeamId={selectedTeamId}
          repositories={repositories}
          loading={loading}
          onSelectBot={handleSelectBot}
          onSelectTeam={handleSelectTeam}
          onStartNewChat={(id) => {
            handleSelectBot(id);
            actionNonceRef.current += 1;
            setRequestedAction({ kind: "new-chat", nonce: actionNonceRef.current });
          }}
          onCreateNew={() => setCreating(true)}
          onCreateTeam={(initialAgentIds) =>
            setCreatingTeam({ open: true, initialAgentIds })
          }
          onOpenTemplates={() => setTemplatesOpen(true)}
          onImportBlueprint={() => setImporting(true)}
          onConfigureBot={(id) => setEditingBotId(id)}
          onShareBot={(id) => setSharingBotId(id)}
          onRefresh={() => void loadRoster()}
          onOpenScheduledTasks={onOpenScheduledTasks}
          onOpenChannels={onOpenChannels}
        />
      )}

      <div className="bot-workbench__stage-wrap">
        {selectedTeam ? (
          <BotTeamStage
            key={selectedTeam.id}
            group={selectedTeam}
            roster={roster}
            allAgents={allAgents}
            repositories={repositories}
            rosterOpen={rosterOpen}
            onToggleRoster={() => setRosterOpen((v) => !v)}
            onOpenBot={handleSelectBot}
            onConfigureBot={(id) => setEditingBotId(id)}
            onTeamsChanged={() => void loadRoster()}
            onTeamArchived={(archivedId) => {
              if (selectedTeamId === archivedId) {
                setSelection(roster[0] ? { kind: "bot", agentId: roster[0].agent.id } : null);
              }
              void loadRoster();
            }}
          />
        ) : selectedBotId ? (
          <BotActiveStage
            key={selectedBotId}
            agentId={selectedBotId}
            dark={dark}
            rosterItem={selectedRosterItem}
            repositories={repositories}
            partnerAgents={allAgents}
            linkedWorkflows={selectedLinkedWorkflows}
            workbenchActive={active}
            browser={browser}
            requestedInspectorTab={requestedInspectorTab}
            requestedAction={requestedAction}
            rosterOpen={rosterOpen}
            onToggleRoster={() => setRosterOpen((v) => !v)}
            onRosterChanged={() => void loadRoster()}
            onOpenSettings={(id) => setEditingBotId(id)}
            onOpenShare={(id) => setSharingBotId(id)}
            onSelectBot={handleSelectBot}
            onOpenChannels={onOpenChannels}
          />
        ) : (
          <>
            <WindowChromeDragUnderlay className="bot-workbench-onboarding__drag" />
            <div className="bot-workbench-onboarding">
            <div className="bot-workbench-onboarding__inner">
              <div className="bot-workbench-onboarding__hero">
                <div className="bot-workbench-onboarding__avatars" aria-hidden="true">
                  <span
                    className="bot-workbench-onboarding__avatar-badge bot-workbench-onboarding__avatar-badge--left"
                    style={{ "--bot-accent": "#f59e0b" } as CSSProperties}
                  >
                    <BotAvatar style="pixel" color="#f59e0b" size={28} />
                  </span>
                  <span
                    className="bot-workbench-onboarding__avatar-badge bot-workbench-onboarding__avatar-badge--center"
                    style={{ "--bot-accent": "#6366f1" } as CSSProperties}
                  >
                    <BotAvatar style="blob" color="#6366f1" size={34} />
                  </span>
                  <span
                    className="bot-workbench-onboarding__avatar-badge bot-workbench-onboarding__avatar-badge--right"
                    style={{ "--bot-accent": "#ec4899" } as CSSProperties}
                  >
                    <BotAvatar style="mascot" color="#ec4899" size={28} />
                  </span>
                </div>
                <h2 className="bot-workbench-onboarding__title">
                  组建你的 <span className="bot-workbench-onboarding__title-num">24×7</span> AI Bot 搭档团队
                </h2>
                <p className="bot-workbench-onboarding__subtitle">
                  支持以「单个 Bot」或「团队 Bot」灵活组织：团队共享对话 @ 协作，每位成员同时保有独立工作区、长期记忆、技能沉淀与{" "}
                  <span className="bot-workbench-onboarding__nowrap">定时 / Webhook</span> 自动触发。
                </p>
                <div className="bot-workbench-onboarding__actions">
                  <div className="bot-workbench-onboarding__team-split">
                    <Tooltip title={DEV_TEAM_PRESET.description}>
                      <Button
                        type="primary"
                        className="bot-workbench-onboarding__primary-btn bot-workbench-onboarding__primary-btn--main"
                        icon={<TeamOutlined />}
                        loading={provisioningTeamPresetId != null}
                        onClick={() => void handleProvisionTeamPreset("dev-full-lifecycle")}
                      >
                        一键组建研发团队
                      </Button>
                    </Tooltip>
                    <Dropdown
                      trigger={["click"]}
                      menu={{ items: teamPresetMenuItems }}
                      disabled={provisioningTeamPresetId != null}
                    >
                      <Button
                        type="primary"
                        className="bot-workbench-onboarding__primary-btn bot-workbench-onboarding__primary-btn--menu"
                        icon={<DownOutlined />}
                        aria-label="选择团队预设套件"
                      />
                    </Dropdown>
                  </div>
                  <Button
                    className="bot-workbench-onboarding__secondary-btn"
                    icon={<TeamOutlined />}
                    onClick={() => setCreatingTeam({ open: true })}
                  >
                    自定义组建团队
                  </Button>
                  <Button
                    className="bot-workbench-onboarding__secondary-btn"
                    icon={<PlusOutlined />}
                    onClick={() => setCreating(true)}
                  >
                    新建单个 Bot
                  </Button>
                  <Button
                    className="bot-workbench-onboarding__secondary-btn"
                    icon={<UploadOutlined />}
                    onClick={() => setImporting(true)}
                  >
                    导入蓝图
                  </Button>
                </div>
              </div>

              <section className="bot-workbench-onboarding__section" aria-label="预设搭档模板">
                <div className="bot-workbench-onboarding__section-head">
                  <div className="bot-workbench-onboarding__section-title">
                    <span>预设搭档模板</span>
                    <span className="bot-workbench-onboarding__section-count">
                      {visibleOnboardingTemplates.length}
                    </span>
                  </div>
                  <div className="bot-preset-filters" role="tablist" aria-label="按场景筛选模板">
                    {BOT_TEMPLATE_CATEGORIES.map((cat) => {
                      const activeCat = templateCategory === cat.id;
                      const count = filterGlobalBotTemplates(cat.id).length;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          role="tab"
                          aria-selected={activeCat}
                          className={`bot-preset-filter-btn${activeCat ? " is-active" : ""}`}
                          onClick={() => setTemplateCategory(cat.id)}
                        >
                          <span>{cat.label}</span>
                          <span className="bot-preset-filter-btn__count">{count}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="bot-preset-grid">
                  {visibleOnboardingTemplates.map((tpl) => {
                    const packBadge = getTemplatePackBadge(tpl.id);
                    const chips = getTemplateCapabilityChips(tpl);
                    return (
                      <article
                        key={tpl.id}
                        className="bot-preset-card bot-preset-card--compact"
                        style={{ "--bot-accent": tpl.avatarColor } as CSSProperties}
                      >
                        <div className="bot-preset-card__head">
                          <div className="bot-preset-card__avatar">
                            <BotAvatar
                              style={tpl.avatarStyle ?? "mascot"}
                              color={tpl.avatarColor}
                              size={24}
                            />
                          </div>
                          <div className="bot-preset-card__identity">
                            <div className="bot-preset-card__title-row">
                              <span className="bot-preset-card__title">{tpl.label}</span>
                              {packBadge && (
                                <span
                                  className={`bot-preset-card__starter-tag bot-preset-card__starter-tag--${packBadge.tone}`}
                                  title={packBadge.title}
                                >
                                  {packBadge.label}
                                </span>
                              )}
                            </div>
                            <div className="bot-preset-card__badge" title={tpl.badge}>
                              <span className="bot-preset-card__badge-dot" aria-hidden="true" />
                              <span>{tpl.badge}</span>
                            </div>
                          </div>
                          <Button
                            size="small"
                            className="bot-preset-card__action-btn"
                            loading={provisioningTemplateId === tpl.id}
                            disabled={provisioningTemplateId != null && provisioningTemplateId !== tpl.id}
                            onClick={() => void handleQuickCreateFromTemplate(tpl)}
                          >
                            创建并启用
                          </Button>
                        </div>
                        <p className="bot-preset-card__desc" title={tpl.description}>
                          {tpl.description}
                        </p>
                        <div className="bot-preset-card__chips">
                          {chips.map((chip) => (
                            <span
                              key={chip.key}
                              title={chip.title}
                              className={`bot-preset-card__chip bot-preset-card__chip--${chip.tone}`}
                            >
                              {renderTemplateCapabilityIcon(chip.tone)}
                              <span>{chip.label}</span>
                            </span>
                          ))}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            </div>
            </div>
          </>
        )}
      </div>

      <Modal
        width={860}
        open={templatesOpen}
        onCancel={() => setTemplatesOpen(false)}
        footer={null}
        title="从预设角色模板快速创建 Bot 搭档"
      >
        <div className="bot-preset-modal__toolbar">
          <div className="bot-preset-filters" role="tablist" aria-label="按场景筛选预设模板">
            {BOT_TEMPLATE_CATEGORIES.map((cat) => {
              const activeCat = modalTemplateCategory === cat.id;
              const count = filterGlobalBotTemplates(cat.id).length;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={activeCat}
                  className={`bot-preset-filter-btn${activeCat ? " is-active" : ""}`}
                  onClick={() => setModalTemplateCategory(cat.id)}
                >
                  <span>{cat.label}</span>
                  <span className="bot-preset-filter-btn__count">{count}</span>
                </button>
              );
            })}
          </div>
          <Dropdown
            trigger={["click"]}
            menu={{ items: teamPresetMenuItems }}
            disabled={provisioningTeamPresetId != null}
          >
            <Button
              size="small"
              type="primary"
              ghost
              icon={<TeamOutlined />}
              loading={provisioningTeamPresetId != null}
            >
              一键组建团队套件 <DownOutlined />
            </Button>
          </Dropdown>
        </div>
        <div className="bot-preset-grid bot-preset-grid--modal">
          {visibleModalTemplates.map((tpl) => {
            const packBadge = getTemplatePackBadge(tpl.id);
            const chips = getTemplateCapabilityChips(tpl);
            return (
              <article
                key={tpl.id}
                className="bot-preset-card"
                style={{ "--bot-accent": tpl.avatarColor } as CSSProperties}
              >
                <div className="bot-preset-card__head">
                  <div className="bot-preset-card__avatar">
                    <BotAvatar
                      style={tpl.avatarStyle ?? "mascot"}
                      color={tpl.avatarColor}
                      size={26}
                    />
                  </div>
                  <div className="bot-preset-card__identity">
                    <div className="bot-preset-card__title-row">
                      <span className="bot-preset-card__title">{tpl.label}</span>
                      {packBadge && (
                        <span
                          className={`bot-preset-card__starter-tag bot-preset-card__starter-tag--${packBadge.tone}`}
                          title={packBadge.title}
                        >
                          {packBadge.label}
                        </span>
                      )}
                    </div>
                    <div className="bot-preset-card__badge">
                      <span className="bot-preset-card__badge-dot" aria-hidden="true" />
                      <span>{tpl.badge}</span>
                    </div>
                  </div>
                </div>
                <p className="bot-preset-card__desc">{tpl.description}</p>
                <div className="bot-preset-card__footer">
                  <div className="bot-preset-card__chips">
                    {chips.map((chip) => (
                      <span
                        key={chip.key}
                        title={chip.title}
                        className={`bot-preset-card__chip bot-preset-card__chip--${chip.tone}`}
                      >
                        {renderTemplateCapabilityIcon(chip.tone)}
                        <span>{chip.label}</span>
                      </span>
                    ))}
                  </div>
                  <Button
                    size="small"
                    className="bot-preset-card__action-btn"
                    loading={provisioningTemplateId === tpl.id}
                    disabled={provisioningTemplateId != null && provisioningTemplateId !== tpl.id}
                    onClick={() => void handleQuickCreateFromTemplate(tpl)}
                  >
                    立即创建
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      </Modal>

      <BotTeamCreateModal
        open={creatingTeam.open}
        roster={roster}
        allAgents={allAgents}
        repositories={repositories}
        initialAgentIds={creatingTeam.initialAgentIds}
        onClose={() => setCreatingTeam({ open: false })}
        onCreated={(group) => {
          setCreatingTeam({ open: false });
          setSelection({ kind: "team", groupId: group.id });
          void loadRoster();
        }}
        onProvisionTeamPreset={handleProvisionTeamPreset}
      />

      <CollabAgentCreateModal
        open={creating}
        defaultScope="global"
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          setSelection({ kind: "bot", agentId: id });
          void loadRoster();
        }}
      />

      <BotBlueprintImportModal
        open={importing}
        onClose={() => setImporting(false)}
        onImported={(id) => {
          setImporting(false);
          setSelection({ kind: "bot", agentId: id });
          void loadRoster();
        }}
      />

      {sharingBotId && (
        <BotBlueprintExportModal
          open
          agentId={sharingBotId}
          agentName={sharingBotName}
          onClose={() => setSharingBotId(null)}
        />
      )}

      {editingBotId && (
        <Suspense fallback={null}>
          <LazyAgentEditor
            open
            agentId={editingBotId}
            onClose={() => {
              setEditingBotId(null);
              void loadRoster();
            }}
            onDuplicated={(id) => {
              setEditingBotId(id);
              setSelection({ kind: "bot", agentId: id });
              void loadRoster();
            }}
          />
        </Suspense>
      )}
    </div>
  );
});
