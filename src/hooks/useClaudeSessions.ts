import { parseDiskTranscript } from "../services/transcriptParser";
import { confirmCodexStreamStall } from "../services/codexStreamStall";
import { withSessionTurnTiming } from "../utils/sessionTurnTiming";
import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  startTransition,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import { message } from "antd";
import { subscribeRepositorySessionPrefetch } from "../services/repositorySessionPrefetch";
import { pruneComposerImageDrafts } from "../stores/composerImageDraftStore";
import { pruneStagehandBrowseRuntimeSessions } from "../stores/stagehandBrowseRuntimeStore";
import { prunePageMonitorRuntimeSessions } from "../stores/chromeDevtoolsMonitorRuntimeStore";
import {
  collectDisplayedWorkspaceSessionIds,
  pickFirstRepositoryOwnedSidebarHistorySession,
} from "../utils/repositoryWorkspaceTree";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCachedDefaultExecutionEngine } from "../services/wiseDefaultConfigStore";
import {
  executionEngineModelDefaultsLoaded,
  getCachedExecutionEngineDefaultModel,
  loadExecutionEngineModelDefaults,
  saveExecutionEngineDefaultModel,
} from "../services/executionEngineModelDefaults";
import {
  executionEngineReasoningDefaultsLoaded,
  loadExecutionEngineReasoningDefaults,
  saveExecutionEngineDefaultReasoning,
} from "../services/executionEngineReasoningDefaults";
import type {
  ClaudeSession,
  NativeCliDiskSessionItem,
  QuestionRequest,
  SessionConversationTaskItem,
  SessionExecutionEngine,
} from "../types";
import {
  sendStreamingUserMessage,
  closeStreamingSession,
  cancelClaudeExecution,
  cancelClaudeInvocation,
  getClaudeConfigModel,
  submitClaudeStdinLine,
  listRunningClaudeSessions,
} from "../services/claude";
import {
  type CursorSdkAttachment,
} from "../services/cursorComposerPrompt";
import { resolveClaudeExecModelId } from "../utils/claudeModel";
import { resolveCodexProfileModelFromStore } from "../utils/codexModel";
import { resolveCodexResumeSessionId } from "../utils/codexSessionId";
import { resolveOpencodeResumeSessionId } from "../utils/opencodeSessionId";
import { resolveQoderResumeSessionId } from "../utils/qoderSessionId";
import { resolveAntigravityResumeSessionId } from "../utils/antigravitySessionId";
import { resolveDeepseekResumeSessionId } from "../utils/deepseekSessionId";
import { resolveCodebuddyResumeSessionId } from "../utils/codebuddySessionId";
import { getCachedModelProfileStore } from "../stores/modelProfileStoreCache";
import {
  setCodexRpcReasoningEffort,
} from "../stores/codexRpcReasoningEffortStore";
import { normalizeCodexReasoningEffort } from "../constants/codexReasoningEffort";
import { normalizeClaudeReasoningEffort } from "../constants/claudeReasoningEffort";
import {
  WISE_CLAUDE_USER_SETTINGS_CHANGED,
  type ClaudeUserSettingsChangedDetail,
} from "../services/claudeModelProfiles";
import { buildClaudeModelSwitchReconnectPlan } from "../utils/claudeModelProfileReconnect";
import { resolveCursorResumeAgentId } from "../utils/cursorAgentId";
import {
  engineModelDomain,
  resolveEngineSwitchComposerModel,
  resolveNewSessionComposerModel,
  resolveNewSessionComposerReasoning,
  resolveVisibleNewSessionEngine,
} from "../utils/newSessionComposerDefaults";
import {
  loadDefaultClaudeConnectionKind,
  applyTabConnectionKindOverride,
  applyTabUltracodeOverride,
  normalizeClaudeConnectionKind,
  resolveSessionConnectionKind,
  sessionUsesStreamingConnection,
  WISE_CLAUDE_CONNECTION_KIND_CHANGED,
  type ClaudeSessionConnectionKind,
} from "../constants/claudeConnection";
import type { ClaudeSpawnCliExtras } from "../services/claudeSpawnExtras";
import { mergeEvolvingHarnessIntoClaudeExtras } from "../services/evolvingContextExtras";
import { useHarnessEvolutionSessionObserver } from "./useHarnessEvolutionSessionObserver";
import { claudeSpawnExtrasForNativeSlashCommand } from "../services/claudeSpawnExtras";
import { deleteClaudeDiskSession, loadClaudeSessionJsonl, loadCodexRpcSessionJsonl } from "../services/claudeDisk";
import { getDiskTranscriptRevisions, loadNativeCliSessionTranscript } from "../services/nativeCliSessions";
import { loadCursorSessionJsonl } from "../services/cursorDisk";
import {
  collectInvocationSnapshotMemoryKeys,
  pruneInvocationSnapshotMemory,
} from "../services/backgroundInvocationSnapshot";
import { normalizeRepositoryPathKey, repositoryPathsMatch } from "../utils/repositoryMainSessionBinding";
import { isClaudeNativeSlashCommandText } from "../utils/composerLocalSlashCommand";
import { pathIsAccessibleDirectoryCached } from "../utils/pathAccessibilityCache";
import { runSharedDiskSessionIndexRefresh, markDiskSessionIndexListed, wasDiskSessionIndexListedRecently } from "../services/diskSessionIndexSchedule";
import {
  listClaudeDiskSessionsForRepositoryScope,
  normalizeSessionRepositoryPath,
} from "../utils/sessionHistoryScope";
import {
  NATIVE_CLI_ENGINE_EXECUTION_ENGINE,
  NATIVE_CLI_ENGINES,
  listNativeCliDiskSessionsForRepositoryScope,
  mergeNativeCliDiskSessions,
} from "../utils/nativeCliDiskSessions";
import { dedupeNativeCliSessionTabs } from "../utils/nativeCliSessionIdentity";
import {
  listCodexRpcDiskSessionsForRepositoryScope,
  mergeCodexRpcDiskSessions,
} from "../utils/codexRpcDiskSessions";
import {
  listCursorDiskSessionsForRepositoryScope,
  mergeCursorDiskSessions,
} from "../utils/cursorDiskSessions";
import { loadSessionTabsState, saveSessionTabsState, buildPersistedTabsState, takeLocalTabsBackupRaw, writeLocalTabsBackupRaw } from "../services/tabsStore";
import { getAppSetting, setAppSetting } from "../services/appSettingsStore";
import {
  CLAUDE_DISK_JSONL_TAIL_LINES_LAZY,
  CLAUDE_DISK_JSONL_TAIL_LINES_RELOAD,
  IN_MEMORY_DISPLAYED_SESSION_MESSAGES_MAX,
  IN_MEMORY_RECENT_SESSION_MESSAGES_MAX,
  IN_MEMORY_SESSION_MESSAGES_MAX,
  PERSIST_SESSION_MESSAGES_MAX,
} from "../constants/claudeMessageListWindow";
import { claudeStreamEvent } from "../constants/claudeStreamEvents";
import {
  getActiveSessionTurnIdsSnapshot,
  hasActiveSessionTurn,
  observeSessionTurnStatus,
  pruneSessionTurns,
} from "../stores/sessionTurnStore";
import { runAfterWorkspaceSwitch, runWhenIdle } from "../utils/deferIdle";
import { readVisiblePollIntervalMs, startAdaptiveInterval } from "../utils/adaptivePoll";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";
import { subscribeWindowMemoryReclaim, type MemoryReclaimLevel } from "../services/windowMemoryReclaimer";
import { wiseNotificationIngestWithPet } from "../services/wiseMascot";
import {
  buildQuestionFallbackUserPrompt,
  buildQuestionResumeUserPrompt,
  hasLiveStreamingClaudeProcess,
  isOneshotBootstrapPendingError,
  isQuestionStdinUnavailableError,
  isToolUseQuestionRequestId,
  QUESTION_BOOTSTRAP_PENDING_SENTINEL,
  shouldDeliverQuestionViaResume,
  shouldUseProxyQuestionResumeDelivery,
} from "../utils/questionControlDelivery";
import {
  buildPermissionStdinLine,
  buildQuestionStdinLine,
  ingestAskUserQuestionFromMessageParts,
  extractLatestTodoWriteFromMessages,
  ingestPendingPermissionsFromSessionMessages,
  notificationHub,
} from "../notifications";
import {
  applySessionsMemoryCap,
  capSessionMessagesForMemory,
  downgradeUnlimitedTranscriptSession,
  downgradeUnlimitedTranscriptsOutside,
} from "../utils/sessionMessagesMemory";
import {
  collectLiveSessionSidecarKeys,
  pruneOrphanClaudeSessionSidecarMaps,
} from "../utils/claudeSessionSidecarMaps";
import { pruneBackgroundContextCompactSessions } from "../stores/backgroundContextCompactStore";
import { pruneCodexGoalIntentSessions } from "../stores/codexGoalIntentStore";
import { pruneCodexRpcReasoningEffortSessions } from "../stores/codexRpcReasoningEffortStore";
import { pruneCodexThreadGoalSessions } from "../stores/codexThreadGoalStore";
import { pruneSessionFeedbackLoopDispatches } from "../stores/sessionFeedbackLoopDispatchStore";
import { pruneExecutionEnvironmentDispatches } from "../stores/executionEnvironmentDispatchStore";
import { pruneCollabComposerSessions } from "../stores/collabComposerStore";
import { pruneCollabSessionSpawnStore } from "../stores/collabSessionSpawnStore";
import { pruneCodexApprovalSessions } from "../stores/codexApprovalStore";
import { pruneCodexPersistentSessions } from "../stores/codexPersistentSessionStore";
import { pruneExecutionEngineMetricsSessions } from "../stores/executionEngineMetricsStore";
import { pruneRuntimeAutoFixDispatchSessions } from "../services/runtimeAutoFixDispatch";
import { pruneHarnessEvolutionSchedulerSessions } from "../services/harnessEvolutionScheduler";
import { prunePendingSelections } from "../services/messageSelectionActions";
import {
  resolveCompanionSessionMessagesMax,
  resolveCompanionDiskTranscriptTailLines,
  resolveCompanionDiskLoadStaggerMs,
  resolveWindowGlobalMessagesBudget,
  resolveWindowRecentSessionKeep,
} from "../utils/multiPanePerformance";
import { resolveClaudeCompleteSuccess } from "../utils/resolveClaudeCompleteSuccess";
import { extractRecentTurnFailureError } from "../utils/claudeSessionTurnFailure";
import { createClaudeTurnCompleteWaiter } from "../utils/claudeTurnCompleteWaiter";
import { startClaudeTurnPreparation } from "../services/claudeTurnPreparation";
import { notificationBodyPrefixInRepositoryContext } from "../utils/sessionRepositoryDisplay";
import {
  buildClaudeTurnCompleteNotificationBody,
  shouldIngestWiseNotificationForClaudeTurnComplete,
} from "../utils/claudeTurnNotificationBody";
import { getWorkflowFacade } from "../services/workflow";
import {
  getApprovedCommandPrefixes,
  resolveEffectiveAutoApproveMode,
  subscribeAutoApproveSettings,
} from "../services/autoApproveSettings";
import {
  decidePermissionAutoApprove,
  decideQuestionAutoApprove,
} from "../utils/autoApproveDecide";
import {
  appendSystemMessageBySessionId,
  applyClaudeExecuteFailureNotice,
  appendUserMessageBySessionOrClaudeId,
  reconcileSessionStatusesWithRunningRegistry,
  setSessionRunningWithUserPrompt,
} from "../services/claudeSessionState";
import { markSessionToolUseStopped } from "../utils/sessionConversationTasks";
import { isTerminalWorkerWiseTab, sanitizeTerminalWorkerTranscriptMessages, waitForTerminalWorkerTurnStarted } from "../services/terminalDispatch";
import { isExecutionEnvironmentWorkerRepositoryName } from "../utils/executionEnvironmentDispatch";
import { isFeedbackLoopWorkerRepositoryName } from "../utils/sessionFeedbackLoopDispatch";
import { sessionShouldRetainMessagesWhenInactive } from "../utils/sessionMessagesRetainPolicy";
import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import {
  resolveDiskTranscriptSessionKey,
  resolveDiskTranscriptSource,
  sessionMessagesSafeToDropForDiskReload,
  type DiskTranscriptSource,
} from "../utils/sessionExecutionEngine";
import { findSessionByTabOrClaudeId } from "../utils/claudeSessionSelection";
import { bumpSessionCreatedAtForSortActivity, getSessionUpdatedAt } from "../components/ClaudeSessions/sessionGrouping";
import { retainSessionListPreviewOnMessageDrop } from "../utils/sessionListPreview";
import {
  findSessionForMonitorDrawerResume,
  materializeWorkerTabSession,
} from "../utils/sessionExecuteResolve";
import { createClaudeStreamRuntime } from "../services/claudeStreamRuntime";
import { setBackgroundContextCompactInFlight } from "../stores/backgroundContextCompactStore";
import {
  migrateComposerRefocus,
  requestComposerRefocus,
} from "../stores/composerRefocusStore";
import { stopClaudeMainSession } from "../services/stopClaudeMainSession";
import { publishRunningClaudeSessionIds } from "../stores/claudeRunningSessionsRegistryStore";
import {
  getSystemResourceClaudeProcesses,
  refreshSystemResourceSnapshotStore,
  subscribeSystemResourceSnapshot,
} from "../stores/systemResourceSnapshotStore";
import {
  buildContextOverflowFailureHint,
  buildContextOverflowRetrySystemMessage,
  CLAUDE_COMPACT_SLASH_PROMPT,
  canStartBackgroundCompactAfterEstimate,
  COMPRESS_NOTICE_DEBOUNCE_MS,
  composeCompactNoticeTokens,
  CONTEXT_BACKGROUND_COMPACT_COOLDOWN_MS,
  getSessionContextMetrics,
  isCompactSlashPrompt,
  looksLikeContextOverflowError,
  planAutoCompactBeforeSend,
  planBackgroundAutoCompact,
  resolveSessionContextMetricsForSend,
} from "../services/claudeSessionContext";
import {
  applyModelProfileFailover,
  resolveModelProfileEngineForExecution,
} from "../services/modelProfileFailover";
import { isRetryableModelApiError } from "../utils/retryableModelApiError";
import {
  applyDiskTranscriptTail as applyDiskTranscriptTailHelper,
  loadMoreTranscriptByKey,
  reloadFullDiskTranscriptByKey,
  resolveTerminalWorkerMessagesAfterDiskLoad,
  latestTerminalTurnHasAssistant,
  latestTurnHasVisibleAssistantContent,
  shouldPreserveMemoryTranscriptOverDisk,
  diskTranscriptHydrationFingerprint,
  shouldRequestDiskTranscriptHydration,
  shouldUpgradeDiskTailToFullTranscript,
  terminalDiskTranscriptRecoveredStatus,
  type DiskTranscriptReloadCache,
} from "./useClaudeSessions.transcript";
import { CLAUDE_NO_VISIBLE_REPLY_FAILURE_HINT } from "../utils/claudeTurnCompleteGate";
import { restoreRevertById, sendFollowupById } from "./useClaudeSessions.dock";
import {
  dismissQuestionBySession,
  restorePendingPermissionFromTranscriptBySession,
  restoreTodosFromTranscriptBySession,
} from "./useClaudeSessions.control";
import {
  consumeNextTurnNonce,
  handleProxyStreamingQuestionBranch,
  resolveControlSessionContext,
  submitQuestionViaStdin,
  shouldPreferQuestionStdinControl,
} from "./useClaudeSessions.qa";
import { createClaudeEngineHandlers } from "./useClaudeSessions.engines";
import { createSessionActionHandlers } from "./useClaudeSessions.sessionActions";
import {
  applyStreamingProcessReclaim,
  deleteStreamingProcessEntry,
  setStreamingProcessEntry,
  touchStreamingProcessActivity,
  type StreamingProcessActivityEntry,
} from "./useClaudeSessions.streamingReclaim";
import {
  loadStreamingProcessReclaimConfig,
  DEFAULT_STREAMING_PROCESS_RECLAIM_SCAN_INTERVAL_MS,
} from "../services/streamingProcessReclaimConfig";
import {
  CLAUDE_STREAM_STALL_HOOK_EXTEND_MS,
  CLAUDE_STREAM_STALL_MS,
  CODEX_STREAM_STALL_MS,
  CONTROL_REQUEST_EXPIRE_MS,
  CURSOR_STREAM_STALL_MS,
  WORKFLOW_BINDING_STORAGE_KEY,
  attachClaudeSessionStreamForTurn,
  shouldKeepClaudeInvocationStreamAfterTurnComplete,
  collectClaudeSessionSidecarIds,
  generateId,
  hydrateStreamingProcessRegistryFromHost,
  markClaudeRegistryBootstrapWarmup,
  mergeRepositoryDiskSessions,
  collectDiskMergeTabIdMigrations,
  mergePersistedTabsWithLocalBackup,
  dedupeEmptyHydratedSessions,
  modelsForRepositoryPaths,
  persistWorkflowBindings,
  pruneClaudeRegistryBootstrapWarmup,
  pruneGhostRepositorySessions,
  pruneRepoDiskIndexSessions,
  purgeClaudeSessionStreamSidecarRefs,
  resolveHydratedSessionModel,
  resolveTabIdForClaudeStream,
  resolveTabIdFromCompletePayload,
  sessionHasHookSystemActivity,
  sessionHasVisibleStreamProgress,
  type ClaudeStreamRuntimeHandlers,
} from "./useClaudeSessions.helpers";
import {
  publishClaudeSessions,
  pruneExecutedSessionIds,
  subscribeClaudeSessionsLive,
  subscribeClaudeSessionsStructure,
  getClaudeSessionsSnapshot,
  getClaudeSessionSnapshot,
  getClaudeSessionsStructureKey,
} from "../stores/claudeSessionsLiveStore";
import { setSessionTranscriptHydrating } from "../stores/claudeTranscriptHydrationStore";
import type {
  PendingTurnFailoverContext,
  UseClaudeSessionsOptions,
  UseClaudeSessionsReturn,
} from "./useClaudeSessions.types";

export {
  collectClaudeSessionSidecarIds,
  mergeRepositoryDiskSessions,
  pruneGhostRepositorySessions,
  pruneRepoDiskIndexSessions,
  purgeClaudeSessionStreamSidecarRefs,
};
export type { ClaudeTurnCompletePayload } from "./useClaudeSessions.types";

export function useClaudeSessions(options?: UseClaudeSessionsOptions): UseClaudeSessionsReturn {
  const companionSessionIdsJoinKey = options?.companionSessionIds?.join("\0") ?? "";
  const companionSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (options?.companionSessionIds) {
      for (const id of options.companionSessionIds) {
        if (id) ids.add(id);
      }
    }
    if (options?.companionSessionId) ids.add(options.companionSessionId);
    return Array.from(ids);
  }, [companionSessionIdsJoinKey, options?.companionSessionId]);

  // 同步 ref：disk merge 等异步回调需读最新 companion 集合，避免闭包滞后或重建 callback。
  const companionSessionIdsRef = useRef<ReadonlySet<string>>(new Set());
  companionSessionIdsRef.current = new Set(companionSessionIds);

  const isAuxWindow = !isCurrentPrimaryMainWorkspaceWindowSync();
  const windowRecentKeep = resolveWindowRecentSessionKeep(isAuxWindow);
  const companionMemoryLimits = useMemo(
    () => ({
      companionMax: resolveCompanionSessionMessagesMax(companionSessionIds.length),
      globalBudget: resolveWindowGlobalMessagesBudget(companionSessionIds.length, isAuxWindow),
    }),
    [companionSessionIds.length, companionSessionIdsJoinKey, isAuxWindow],
  );

  const subscribeLive = options?.subscribeLive !== false;
  const subscribeSessions = subscribeLive
    ? subscribeClaudeSessionsLive
    : subscribeClaudeSessionsStructure;

  const sessions = useSyncExternalStore(
    subscribeSessions,
    getClaudeSessionsSnapshot,
    getClaudeSessionsSnapshot,
  );
  const sessionsStructureKey = useSyncExternalStore(
    subscribeClaudeSessionsStructure,
    getClaudeSessionsStructureKey,
    getClaudeSessionsStructureKey,
  );
  const sessionsRef = useRef(sessions);
  // commitSessions / createSession 会同步写入 ref；仅在结构订阅推进时从 store 对齐，避免 subscribeLive:false 下每帧用陈旧 sessions 覆盖派发中的 worker 状态。
  useEffect(() => {
    sessionsRef.current = getClaudeSessionsSnapshot();
  }, [sessionsStructureKey]);
  const memoryKeepSessionIdsRef = useRef<Set<string>>(new Set());

  const buildMemoryKeepSessionIds = useCallback((list: ClaudeSession[]) => {
    const keep = new Set(memoryKeepSessionIdsRef.current);
    for (const id of recentActiveSessionIdsRef.current) keep.add(id);
    for (const session of list) {
      if (session.status === "running" || session.status === "connecting") {
        keep.add(session.id);
      }
      if (isTerminalWorkerWiseTab(session)) {
        keep.add(session.id);
      }
      // 全局预算：仅永久保留旧式 `/执行环境:` / 神经网 worker。
      // `@引擎` 普通会话靠切标签不清空（sessionShouldRetainMessagesWhenInactive），
      // 但完成后仍可被全局预算回收，避免多路派发后 keep 集膨胀拖垮流式。
      if (
        isExecutionEnvironmentWorkerRepositoryName(session.repositoryName ?? "") ||
        isFeedbackLoopWorkerRepositoryName(session.repositoryName ?? "")
      ) {
        keep.add(session.id);
      }
    }
    // 侧栏正在展示的会话：回收时不能把正文清空，否则标题会掉成「新会话」。
    for (const id of collectDisplayedWorkspaceSessionIds(list)) keep.add(id);
    return keep;
  }, []);

  const setSessions = useCallback((action: SetStateAction<ClaudeSession[]>) => {
    const prev = sessionsRef.current;
    const next = typeof action === "function" ? action(prev) : action;
    if (next === prev) return;
    let capped = applySessionsMemoryCap(next, {
      getKeepSessionIds: () => buildMemoryKeepSessionIds(next),
      globalMessagesBudget: companionMemoryLimits.globalBudget,
    });
    if (capped === prev) return;
    // 被全局预算裁剪清零的 session 需清其 diskLoadDone 标记。原实现逐 row 在 prev 里 find 为 O(n²)，
    // 流式期间 commitSessions 每帧高频触发、sessions 多时（多 tab/worker/派发）平方膨胀致卡顿。
    // capped 仅对被裁剪的 session 产生新对象，其余引用与 prev 相同；先用 messages.length!==0 跳过绝大多数 row，
    // 再用 id→session 索引 O(1) 查 prev，整体降到 O(n)，行为与原逻辑等价。
    const prevById = new Map<string, ClaudeSession>();
    for (const prevRow of prev) prevById.set(prevRow.id, prevRow);
    // 状态提交是所有会话状态变化的唯一漏斗，因此也是推进轮次生命周期的唯一观察点：
    // 无需渲染、无需轮询。只在存在活跃轮次时做这次遍历。
    const activeTurnIds = getActiveSessionTurnIdsSnapshot();
    const timingNow = Date.now();
    let copiedForTiming = false;
    for (let index = 0; index < capped.length; index++) {
      const row = capped[index]!;
      const timedRow = withSessionTurnTiming(prevById.get(row.id), row, timingNow);
      if (timedRow !== row) {
        if (!copiedForTiming) {
          capped = [...capped];
          copiedForTiming = true;
        }
        capped[index] = timedRow;
      }
      if (activeTurnIds.has(row.id)) {
        observeSessionTurnStatus(row.id, row.status === "running" || row.status === "connecting");
      }
      if (row.messages.length !== 0) continue;
      const prevRow = prevById.get(row.id);
      if (prevRow && prevRow.messages.length > 0) {
        diskLoadDoneRef.current.delete(row.id);
      }
    }
    sessionsRef.current = capped;
    publishClaudeSessions(capped);
  }, [buildMemoryKeepSessionIds, companionMemoryLimits.globalBudget]);
  /** 流式事件可能在同一帧连发多行；须在 `setSessions` updater 内同步 ref，避免 init 后 assistant 行因 ref 过期被丢弃。 */
  const commitSessions = useCallback((updater: (prev: ClaudeSession[]) => ClaudeSession[]) => {
    setSessions(updater);
  }, [setSessions]);
  const onClaudeTurnCompleteRef = useRef(options?.onClaudeTurnComplete);
  onClaudeTurnCompleteRef.current = options?.onClaudeTurnComplete;
  const onSessionTabIdMigratedRef = useRef(options?.onSessionTabIdMigrated);
  onSessionTabIdMigratedRef.current = options?.onSessionTabIdMigrated;
  const claudeSessionsOptionsRef = useRef(options);
  claudeSessionsOptionsRef.current = options;
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  /** 最近切过的会话（含当前）：切走保留正文，避免 Cursor 式切 tab 时闪空白再 hydrate。 */
  const recentActiveSessionIdsRef = useRef<string[]>([]);
  const modelSwitchReconnectInFlightRef = useRef(false);
  const lastModelSwitchReconnectKeyRef = useRef<string | null>(null);
  const lastModelSwitchReconnectAtRef = useRef(0);

  useEffect(() => {
    if (!activeSessionId) return;
    const prev = recentActiveSessionIdsRef.current.filter((id) => id !== activeSessionId);
    recentActiveSessionIdsRef.current = [activeSessionId, ...prev].slice(
      0,
      windowRecentKeep,
    );
  }, [activeSessionId, windowRecentKeep]);

  useEffect(() => {
    const keep = new Set<string>();
    if (activeSessionId) keep.add(activeSessionId);
    for (const id of companionSessionIds) keep.add(id);
    for (const id of recentActiveSessionIdsRef.current) keep.add(id);
    memoryKeepSessionIdsRef.current = keep;
  }, [activeSessionId, companionSessionIds, companionSessionIdsJoinKey]);

  const [tabsHydrated, setTabsHydrated] = useState(false);
  const tabsHydratedRef = useRef(tabsHydrated);
  tabsHydratedRef.current = tabsHydrated;
  const workflowRunBySessionRef = useRef<Map<string, string>>(new Map());
  const sessionIdMapRef = useRef<Map<string, string>>(new Map());
  const dispatchAbortByTabRef = useRef<Map<string, AbortController>>(new Map());
  const executionTeardownByTabRef = useRef<Map<string, Promise<void>>>(new Map());
  const executeSessionRetryCountRef = useRef<Map<string, number>>(new Map());
  /** 防止同一会话在极短时间内重复追加相同用户气泡（双触发发送兜底）。 */
  const recentExecutePromptBySessionRef = useRef<Map<string, { prompt: string; at: number }>>(
    new Map(),
  );
  const pendingTurnFailoverRef = useRef<PendingTurnFailoverContext | null>(null);
  const turnCompleteWaiterRef = useRef(createClaudeTurnCompleteWaiter());
  const contextOverflowCompactRetriedNonceRef = useRef<Map<string, number>>(new Map());
  /** `/compact` 中间回合成功时勿清空 pendingTurnFailoverRef（用户正文尚未重发）。 */
  const compactTurnInFlightRef = useRef<{ tabId: string; nonce: number } | null>(null);
  interface BackgroundCompactState {
    inFlight?: Promise<void>;
    lastAttemptAtMs?: number;
    lastSuccessAtMs?: number;
  }
  const backgroundCompactStateRef = useRef<Map<string, BackgroundCompactState>>(new Map());
  /** 发送前判定需要压缩时，登记于此，等当前 user turn 收尾后再 fire background。 */
  const deferredBackgroundCompactRef = useRef<Map<string, { turnNonce: number; scheduledAtMs: number }>>(
    new Map(),
  );
  const scheduleBackgroundContextCompactRef = useRef<
    (sessionId: string, opts?: { delayMs?: number }) => void
  >(() => {});
  const attemptTurnFailoverAndRetryRef = useRef<
    (ctx: PendingTurnFailoverContext, errorPreview: string) => Promise<boolean>
  >(async () => false);
  const attemptContextOverflowCompactAndRetryRef = useRef<
    (ctx: PendingTurnFailoverContext) => Promise<boolean>
  >(async () => false);
  /** Which session tab receives stdout until `claude-complete` / `claude-error`. */
  const streamingTargetIdRef = useRef<string | null>(null);
  /** 多屏模式标记：companionSessionIds 非空时为 true，供 stream runtime 全局通道回调禁用 refTid 兜底路由，防多屏串屏。 */
  const isMultiPaneRef = useRef(false);
  isMultiPaneRef.current = companionSessionIds.length > 0;
  /** 长驻 streaming 子进程：tab id → 已知 Claude session_id（init 前可为 null）。 */
  const streamingProcessByTabRef = useRef<Map<string, { claudeSessionId: string | null }>>(new Map());
  /** 长驻进程活动时间戳（空闲 TTL / LRU 容量回收用）。 */
  const streamingProcessActivityByTabRef = useRef<Map<string, StreamingProcessActivityEntry>>(new Map());
  /** 供 `attachClaudeInvocationStream` 使用；挂载后由 stream effect 赋值。 */
  const streamRuntimeRef = useRef<ClaudeStreamRuntimeHandlers | null>(null);
  /** invocation 监听仍占位时登记于此；关标签 / 卸载时反注册，避免泄漏与关页后仍改状态 */
  const claudeInvocationInflightRef = useRef(
    new Map<string, { tabId: string; detach: () => void }>(),
  );
  /** 长驻 streaming：单轮 complete 后仍可能继续收 stdout（AskUserQuestion 续答），按 session_id 重挂监听。 */
  const streamingSessionStreamDetachByTabRef = useRef<Map<string, () => void>>(new Map());
  /** 与每轮 execute / send 对齐，供 claude-complete 与 invocation 路径取 notify nonce。 */
  const streamTurnSeqRef = useRef(0);
  const expectedTurnNonceByTabIdRef = useRef<Map<string, number>>(new Map());
  const defaultConnectionKindRef = useRef<ClaudeSessionConnectionKind>("oneshot");
  const streamStallTimerByTabRef = useRef<Map<string, number>>(new Map());
  /** 已对「Hook 进行中」放过一次 45s 宽限的标签 */
  const streamStallHookExtendedByTabRef = useRef<Set<string>>(new Set());
  const recentHookActivityByTabRef = useRef<Map<string, number>>(new Map());
  /** 与本轮用户发送绑定，用于 `serverMsgId` 去重（单调递增，避免多会话同时发送撞号）。 */
  const lastUserSendNonceRef = useRef(0);
  /** 按标签会话 id 累积流式助手可见文本（完成时写入通知库），支持多会话并行。 */
  const assistantStreamTextByTabRef = useRef<Map<string, string>>(new Map());
  /** 防重：同一会话短时间内收到完全相同行时直接丢弃（监听重复注册/重复派发兜底）。 */
  const lastStreamLineBySessionRef = useRef<Map<string, { line: string; at: number }>>(new Map());
  /** 防重：同一会话短时间内收到相同长文本片段时丢弃（应对不同事件形态的重复内容）。 */
  const lastStreamTextBySessionRef = useRef<Map<string, { text: string; at: number }>>(new Map());
  /** Claude `session_id` → 在此之前不因「宿主 registry 暂无该 sid」将 running 降级为 idle */
  const registryBootstrapDeadlineByClaudeSidRef = useRef<Map<string, number>>(new Map());
  const diskLoadDoneRef = useRef<Set<string>>(new Set());
  const diskHydrateInFlightRef = useRef<Set<string>>(new Set());
  const emptyDiskHydrateFingerprintRef = useRef<Map<string, string>>(new Map());
  const diskTailLinesBySessionRef = useRef(new Map<string, number>());
  const claudeConfigModelByRepoPathRef = useRef<Map<string, string | null>>(new Map());
  const pruneLiveSessionSidecarsRef = useRef<(liveSessions: readonly ClaudeSession[]) => boolean>(() => false);
  /** Tauri 主窗口是否在前台（与 `document.hidden` 组合判断 Phase 4 桌面摘要）。 */
  const mainWinFocusedRef = useRef(true);
  /** 供 stream runtime `notifyCompletion` 在 AskUserQuestion 等待续答时挂载 session 通道监听。 */
  const prepareStreamingControlResponseListenerRef = useRef<
    (tabSessionId: string, claudeSessionId: string, turnNonce?: number) => Promise<void>
  >(() => Promise.resolve());

  /** 追踪最新会话 tabs 状态，供 beforeunload 同步刷写时取最新快照 */
  const latestTabsForSaveRef = useRef({ sessions, activeSessionId, tabsHydrated });
  latestTabsForSaveRef.current = { sessions, activeSessionId, tabsHydrated };
  const clearStreamStallTimer = useCallback((tabId: string) => {
    const key = tabId.trim();
    if (!key) return;
    streamStallHookExtendedByTabRef.current.delete(key);
    const existing = streamStallTimerByTabRef.current.get(key);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      streamStallTimerByTabRef.current.delete(key);
    }
    for (const [temp, real] of sessionIdMapRef.current.entries()) {
      if (temp === key || real === key) {
        streamStallHookExtendedByTabRef.current.delete(temp);
        streamStallHookExtendedByTabRef.current.delete(real);
        const t = streamStallTimerByTabRef.current.get(temp) ?? streamStallTimerByTabRef.current.get(real);
        if (t !== undefined) {
          window.clearTimeout(t);
          streamStallTimerByTabRef.current.delete(temp);
          streamStallTimerByTabRef.current.delete(real);
        }
      }
    }
  }, []);

  const cancelHostExecutionForTabRef = useRef<
    (tabSessionId: string, realSessionId: string | null) => Promise<void>
  >(async () => {});

  const scheduleStreamStallTimer = useCallback(
    (tabId: string) => {
      clearStreamStallTimer(tabId);
      const key = tabId.trim();
      if (!key) return;
      const fireStallCheck = async () => {
        streamStallTimerByTabRef.current.delete(key);
        const mapped = sessionIdMapRef.current.get(key) ?? key;
        const session = sessionsRef.current.find(
          (s) => s.id === key || s.id === mapped || s.claudeSessionId === mapped,
        );
        if (!session || session.status !== "running") return;
        if (sessionHasVisibleStreamProgress(session)) return;
        const engineResolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
        const engine: SessionExecutionEngine =
          engineResolver?.(session) ?? getCachedDefaultExecutionEngine();
        if (engine === "codex" || engine === "codex-rpc") {
          const nonce = expectedTurnNonceByTabIdRef.current.get(session.id);
          const verdict = await confirmCodexStreamStall(session.id, () => {
            const latest = sessionsRef.current.find((s) => s.id === session.id);
            return !streamStallTimerByTabRef.current.has(key) &&
              expectedTurnNonceByTabIdRef.current.get(session.id) === nonce &&
              latest?.status === "running" && !sessionHasVisibleStreamProgress(latest);
          });
          if (verdict === "stale") return;
          if (verdict === "retry") {
            streamStallTimerByTabRef.current.set(key, window.setTimeout(fireStallCheck, CODEX_STREAM_STALL_MS));
            return;
          }
        }
        if (
          sessionHasHookSystemActivity(session, recentHookActivityByTabRef.current) &&
          !streamStallHookExtendedByTabRef.current.has(key)
        ) {
          streamStallHookExtendedByTabRef.current.add(key);
          const extendTimer = window.setTimeout(fireStallCheck, CLAUDE_STREAM_STALL_HOOK_EXTEND_MS);
          streamStallTimerByTabRef.current.set(key, extendTimer);
          return;
        }
        const stallMessage =
          engine === "cursor"
            ? "Cursor 长时间无可见输出，已自动中止本轮。请直接重试，或检查 API Key / agent login 与网络连接。"
            : engine === "codex" || engine === "codex-rpc"
              ? "Codex 子进程长时间无可见输出，已自动中止本轮。请直接重试。"
              : engine === "codebuddy"
                ? "CodeBuddy 长时间无可见输出，已自动中止本轮。请直接重试，或检查登录状态与积分余额。"
                : engine === "opencode"
                  ? "OpenCode 长时间无可见输出，已自动中止本轮。请直接重试，或检查 provider 凭据与模型配置。"
                  : engine === "deepseek"
                    ? "DeepSeek Harness 长时间无可见输出，已自动中止本轮。请直接重试，或检查 DeepSeek API Key 与网络。"
                    : engine === "qoder"
                      ? "Qoder CLI 长时间无可见输出，已自动中止本轮。请直接重试。"
                      : engine === "antigravity"
                        ? "Antigravity CLI 长时间无可见输出，已自动中止本轮。请直接重试。"
                        : "Claude 子进程长时间无可见输出，已自动中止本轮。请直接重试；若反复出现，可暂时关闭 Cockpit 助手 MCP 或在终端用 stream-json 自检。";
        // 清理期待 nonce 并主动中止宿主侧执行，释放后端 busy 锁，避免用户直接重试时撞上「该会话已有进行中的回合」。
        expectedTurnNonceByTabIdRef.current.delete(session.id);
        const realSid =
          session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(session.id)?.trim() ?? null;
        if (realSid) {
          expectedTurnNonceByTabIdRef.current.delete(realSid);
        }
        void cancelHostExecutionForTabRef.current(session.id, realSid);
        commitSessions((prev) =>
          appendSystemMessageBySessionId(
            prev.map((s) =>
              s.id === session.id ? { ...s, status: "error" as const } : s,
            ),
            session.id,
            stallMessage,
          ),
        );
      };
      const mapped = sessionIdMapRef.current.get(key) ?? key;
      const session = sessionsRef.current.find(
        (s) => s.id === key || s.id === mapped || s.claudeSessionId === mapped,
      );
      const engineResolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      const engine: SessionExecutionEngine =
        session && engineResolver ? engineResolver(session) : "claude";
      const stallMs =
        engine === "cursor" ||
        engine === "codebuddy" ||
        engine === "opencode" ||
        engine === "deepseek" ||
        engine === "qoder" ||
        engine === "antigravity"
          ? CURSOR_STREAM_STALL_MS
          : engine === "codex" || engine === "codex-rpc"
            ? CODEX_STREAM_STALL_MS
            : CLAUDE_STREAM_STALL_MS;
      const timer = window.setTimeout(fireStallCheck, stallMs);
      streamStallTimerByTabRef.current.set(key, timer);
    },
    [clearStreamStallTimer, commitSessions],
  );

  const detachClaudeInvocationStreamsForTab = useCallback((tabSessionId: string) => {
    for (const [inv, meta] of [...claudeInvocationInflightRef.current.entries()]) {
      if (meta.tabId === tabSessionId) {
        meta.detach();
        claudeInvocationInflightRef.current.delete(inv);
      }
    }
  }, []);

  const keepInvocationStreamAfterTurnComplete = useCallback((tabId: string) => {
    return shouldKeepClaudeInvocationStreamAfterTurnComplete({
      tabId,
      sessions: sessionsRef.current,
      streamingProcessByTab: streamingProcessByTabRef.current,
      claudeInvocationInflight: claudeInvocationInflightRef.current,
      defaultConnectionKind: defaultConnectionKindRef.current,
    });
  }, []);

  const cancelHostExecutionForTab = useCallback(async (tabSessionId: string, realSessionId: string | null) => {
    const cancelIds = new Set<string>([tabSessionId]);
    if (realSessionId?.trim()) {
      cancelIds.add(realSessionId.trim());
    }
    for (const [inv, meta] of [...claudeInvocationInflightRef.current.entries()]) {
      if (meta.tabId !== tabSessionId) continue;
      try {
        await cancelClaudeInvocation(inv);
      } catch (err) {
        console.error("Failed to cancel invocation:", err);
      }
      meta.detach();
      claudeInvocationInflightRef.current.delete(inv);
    }
    // Cursor ACP: session/cancel on the persistent process (kill-child alone is insufficient).
    try {
      const { interruptCursorAcp } = await import("../services/cursorAcp");
      await interruptCursorAcp(tabSessionId);
    } catch {
      /* no active ACP session for this tab */
    }
    // OpenCode ACP: same persistent-process cancel semantics.
    try {
      const { interruptOpencodeAcp } = await import("../services/opencodeAcp");
      await interruptOpencodeAcp(tabSessionId);
    } catch {
      /* no active opencode ACP session for this tab */
    }
    // DeepSeek Harness ACP: same persistent-process cancel semantics.
    try {
      const { interruptDeepseekAcp } = await import("../services/deepseekAcp");
      await interruptDeepseekAcp(tabSessionId);
    } catch {
      /* no active deepseek ACP session for this tab */
    }
    // CodeBuddy ACP: same persistent-process cancel semantics.
    try {
      const { interruptCodebuddyAcp } = await import("../services/codebuddyAcp");
      await interruptCodebuddyAcp(tabSessionId);
    } catch {
      /* no active codebuddy ACP session for this tab */
    }
    // Codex：app-server 子进程在 CodexRpcSessionStore（key 为 tab id）中，
    // 不在 Claude 进程槽位里；先发 `turn/interrupt` 再硬关子进程，确保点「结束」后
    // turn 不再继续输出。非 Codex 会话（store 无匹配）静默跳过。
    try {
      const { interruptCodexRpc, shutdownCodexRpc } = await import("../services/codexRpc");
      const { promiseWithTimeout } = await import("../utils/promiseWithTimeout");
      await promiseWithTimeout(
        interruptCodexRpc(tabSessionId),
        2000,
        "中断 Codex 执行",
      ).catch(() => undefined);
      await shutdownCodexRpc(tabSessionId).catch(() => undefined);
    } catch {
      /* no active codex RPC session for this tab */
    }
    for (const sid of cancelIds) {
      try {
        await cancelClaudeExecution(sid);
      } catch (err) {
        console.error("Failed to cancel session host:", err);
      }
    }
  }, []);
  cancelHostExecutionForTabRef.current = cancelHostExecutionForTab;

  const detachClaudeInvocationsForSessionKey = useCallback((closedId: string) => {
    const victim = sessionsRef.current.find((s) => s.id === closedId);
    const ids = collectClaudeSessionSidecarIds(
      closedId,
      sessionIdMapRef.current,
      victim?.claudeSessionId,
    );
    for (const [inv, meta] of [...claudeInvocationInflightRef.current.entries()]) {
      if (ids.has(meta.tabId)) {
        meta.detach();
        claudeInvocationInflightRef.current.delete(inv);
      }
    }
  }, []);

  const migrateClaudeInvocationTabId = useCallback((fromTabId: string, toClaudeSessionId: string) => {
    for (const meta of claudeInvocationInflightRef.current.values()) {
      if (meta.tabId === fromTabId) {
        meta.tabId = toClaudeSessionId;
      }
    }
  }, []);

  const applySessionTabIdMigration = useCallback(
    (fromTabId: string, toClaudeSessionId: string) => {
      const from = fromTabId.trim();
      const to = toClaudeSessionId.trim();
      if (!from || !to || from === to) return;
      markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, to);
      const nonceMap = expectedTurnNonceByTabIdRef.current;
      const pendingNonce = nonceMap.get(from);
      if (pendingNonce !== undefined) {
        nonceMap.delete(from);
        nonceMap.set(to, pendingNonce);
      }
      migrateClaudeInvocationTabId(from, to);
      const streamingEntry = streamingProcessByTabRef.current.get(from);
      if (streamingEntry) {
        setStreamingProcessEntry(
          streamingProcessByTabRef.current,
          streamingProcessActivityByTabRef.current,
          from,
          to,
        );
      }
      if (activeSessionIdRef.current === from) {
        setActiveSessionId(to);
      }
      onSessionTabIdMigratedRef.current?.(from, to);
    },
    [migrateClaudeInvocationTabId],
  );

  /** 整页刷新 / 离开前释放 invocation 监听（关标签仍走 `closeSession`）。 */
  const detachAllClaudeInvocationStreams = useCallback(() => {
    for (const [, meta] of [...claudeInvocationInflightRef.current.entries()]) {
      meta.detach();
    }
    claudeInvocationInflightRef.current.clear();
  }, []);

  const resolveSessionExecutionEngine = useCallback(
    (session: ClaudeSession): SessionExecutionEngine => {
      const resolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      return session && resolver ? resolver(session) : getCachedDefaultExecutionEngine();
    },
    [],
  );

  const loadSessionTranscriptLines = useCallback(
    async (
      session: ClaudeSession,
      diskKey: string,
      tailLines?: number | null,
      source?: DiskTranscriptSource,
    ): Promise<string[]> => {
      const rp = session.repositoryPath?.trim();
      if (!rp || !diskKey.trim()) return [];
      const target =
        source ?? resolveDiskTranscriptSource(resolveSessionExecutionEngine(session));
      if (target === "native_codex" || target === "native_deepseek" || target === "native_cursor") {
        return loadNativeCliSessionTranscript(
          target === "native_codex" ? "codex" : target === "native_deepseek" ? "deepseek" : "cursor",
          rp,
          diskKey,
          { tailLines: tailLines ?? null },
        );
      }
      if (target === "cursor") {
        return loadCursorSessionJsonl(rp, diskKey, {
          tailLines: tailLines ?? null,
        });
      }
      if (target === "codex_rpc") {
        return loadCodexRpcSessionJsonl(rp, diskKey, {
          tailLines: tailLines ?? null,
        });
      }
      return loadClaudeSessionJsonl(rp, diskKey, {
        tailLines: tailLines ?? null,
      });
    },
    [resolveSessionExecutionEngine],
  );

  const getCachedClaudeConfigModel = useCallback(async (repositoryPath: string): Promise<string | null> => {
    const path = repositoryPath.trim();
    if (!path) return null;
    const cache = claudeConfigModelByRepoPathRef.current;
    if (cache.has(path)) {
      const hit = cache.get(path) ?? null;
      cache.delete(path);
      cache.set(path, hit);
      return hit;
    }
    const remember = (value: string | null) => {
      cache.delete(path);
      cache.set(path, value);
      while (cache.size > 64) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return value;
    };
    try {
      const model = (await getClaudeConfigModel(path))?.trim() ?? null;
      return remember(model);
    } catch {
      return remember(null);
    }
  }, []);

  const resolveSpawnExtrasForTab = useCallback(
    async (tabSessionId: string, nativeSlashCommand: boolean): Promise<ClaudeSpawnCliExtras | null> => {
      const session = sessionsRef.current.find((s) => s.id === tabSessionId);
      if (!session) return null;
      const resolver = claudeSessionsOptionsRef.current?.claudeSpawnExtrasContextRef?.current;
      if (!resolver) return null;
      return resolver(session, nativeSlashCommand);
    },
    [],
  );

  const resolveSpawnExtrasForClaudePrompt = useCallback(
    async (tabSessionId: string, prompt: string): Promise<ClaudeSpawnCliExtras | null> => {
      const nativeSlashCommand = isClaudeNativeSlashCommandText(prompt);
      const extras = await resolveSpawnExtrasForTab(tabSessionId, nativeSlashCommand);
      if (nativeSlashCommand) {
        return claudeSpawnExtrasForNativeSlashCommand(extras);
      }
      const session = sessionsRef.current.find((s) => s.id === tabSessionId);
      if (!session) return extras;
      return mergeEvolvingHarnessIntoClaudeExtras(extras, session, prompt).catch(() => extras);
    },
    [resolveSpawnExtrasForTab],
  );

  const {
    runCodexRpcOneshotWithInvocation,
    runOpencodeOneshotWithInvocation,
    runQoderOneshotWithInvocation,
    runAntigravityOneshotWithInvocation,
    runDeepseekOneshotWithInvocation,
    runCodebuddyOneshotWithInvocation,
    runCursorOneshotWithInvocation,
    invokeClaudeTurn,
  } = useMemo(
    () =>
      createClaudeEngineHandlers({
        dispatchAbortByTabRef,
        streamRuntimeRef,
        sessionIdMapRef,
        sessionsRef,
        claudeInvocationInflightRef,
        expectedTurnNonceByTabIdRef,
        streamingProcessByTabRef,
        streamingProcessActivityByTabRef,
        streamingSessionStreamDetachByTabRef,
        streamingTargetIdRef,
        defaultConnectionKindRef,
        claudeSessionsOptionsRef,
        detachClaudeInvocationStreamsForTab,
        keepInvocationStreamAfterTurnComplete,
        resolveSpawnExtrasForClaudePrompt,
        commitSessions,
        scheduleStreamStallTimer,
      }),
    [
      detachClaudeInvocationStreamsForTab,
      keepInvocationStreamAfterTurnComplete,
      resolveSpawnExtrasForClaudePrompt,
      commitSessions,
      scheduleStreamStallTimer,
    ],
  );

  const pruneLiveSessionSidecars = useCallback((liveSessions: readonly ClaudeSession[]) => {
    const liveKeys = collectLiveSessionSidecarKeys(liveSessions);
    let sidecarChanged = pruneOrphanClaudeSessionSidecarMaps(
      {
        sessionIdMap: sessionIdMapRef.current,
        expectedTurnNonceByTabId: expectedTurnNonceByTabIdRef.current,
        assistantStreamTextByTab: assistantStreamTextByTabRef.current,
        lastStreamLineBySession: lastStreamLineBySessionRef.current,
        lastStreamTextBySession: lastStreamTextBySessionRef.current,
        registryBootstrapDeadlineByClaudeSid: registryBootstrapDeadlineByClaudeSidRef.current,
        streamingProcessByTab: streamingProcessByTabRef.current,
        streamingSessionStreamDetachByTab: streamingSessionStreamDetachByTabRef.current,
        diskLoadDone: diskLoadDoneRef.current,
        diskTailLinesBySession: diskTailLinesBySessionRef.current,
        executeSessionRetryCount: executeSessionRetryCountRef.current,
        workflowRunBySession: workflowRunBySessionRef.current,
        streamStallHookExtendedByTab: streamStallHookExtendedByTabRef.current,
        recentExecutePromptBySession: recentExecutePromptBySessionRef.current,
      },
      liveKeys,
    );
    for (const [inv, meta] of [...claudeInvocationInflightRef.current.entries()]) {
      if (!liveKeys.has(meta.tabId)) {
        meta.detach();
        claudeInvocationInflightRef.current.delete(inv);
        sidecarChanged = true;
      }
    }
    for (const key of [...streamStallTimerByTabRef.current.keys()]) {
      if (!liveKeys.has(key)) {
        clearStreamStallTimer(key);
        sidecarChanged = true;
      }
    }
    const liveTabIds = new Set(liveSessions.map((session) => session.id));
    if (pruneSessionTurns(liveTabIds)) {
      sidecarChanged = true;
    }
    if (pruneBackgroundContextCompactSessions(liveTabIds)) {
      sidecarChanged = true;
    }
    if (pruneCodexRpcReasoningEffortSessions(liveTabIds)) {
      sidecarChanged = true;
    }
    if (pruneCodexThreadGoalSessions(liveTabIds)) {
      sidecarChanged = true;
    }
    if (pruneCodexGoalIntentSessions(liveTabIds)) {
      sidecarChanged = true;
    }
    if (pruneExecutedSessionIds(liveTabIds)) {
      sidecarChanged = true;
    }
    for (const key of [...deferredBackgroundCompactRef.current.keys()]) {
      if (liveKeys.has(key)) continue;
      deferredBackgroundCompactRef.current.delete(key);
      sidecarChanged = true;
    }
    for (const key of [...contextOverflowCompactRetriedNonceRef.current.keys()]) {
      if (liveKeys.has(key)) continue;
      contextOverflowCompactRetriedNonceRef.current.delete(key);
      sidecarChanged = true;
    }
    for (const key of [...backgroundCompactStateRef.current.keys()]) {
      if (liveKeys.has(key) || backgroundCompactStateRef.current.get(key)?.inFlight) continue;
      backgroundCompactStateRef.current.delete(key);
      sidecarChanged = true;
    }
    for (const key of [...recentHookActivityByTabRef.current.keys()]) {
      if (liveKeys.has(key)) continue;
      recentHookActivityByTabRef.current.delete(key);
      sidecarChanged = true;
    }
    pruneComposerImageDrafts(liveTabIds);
    pruneStagehandBrowseRuntimeSessions(liveTabIds);
    prunePageMonitorRuntimeSessions(liveTabIds);
    if (pruneSessionFeedbackLoopDispatches(liveKeys)) sidecarChanged = true;
    if (pruneExecutionEnvironmentDispatches(liveKeys)) sidecarChanged = true;
    if (pruneCollabComposerSessions(liveKeys)) sidecarChanged = true;
    if (pruneCollabSessionSpawnStore(liveKeys)) sidecarChanged = true;
    if (pruneCodexApprovalSessions(liveKeys)) sidecarChanged = true;
    if (pruneCodexPersistentSessions(liveKeys)) sidecarChanged = true;
    if (pruneExecutionEngineMetricsSessions(liveKeys)) sidecarChanged = true;
    if (pruneRuntimeAutoFixDispatchSessions(liveKeys)) sidecarChanged = true;
    if (pruneHarnessEvolutionSchedulerSessions(liveKeys)) sidecarChanged = true;
    prunePendingSelections(liveTabIds);
    notificationHub.pruneOrphanSessions(liveTabIds);
    pruneInvocationSnapshotMemory(collectInvocationSnapshotMemoryKeys(liveSessions));
    for (const key of [...streamingProcessActivityByTabRef.current.keys()]) {
      if (!streamingProcessByTabRef.current.has(key) && !liveKeys.has(key)) {
        streamingProcessActivityByTabRef.current.delete(key);
        sidecarChanged = true;
      }
    }
    return sidecarChanged;
  }, [clearStreamStallTimer]);
  pruneLiveSessionSidecarsRef.current = pruneLiveSessionSidecars;

  const purgeSessionsMemoryWhenHidden = useCallback((level: MemoryReclaimLevel = "hidden") => {
    if (level === "hidden" && typeof document !== "undefined" && document.visibilityState !== "visible") {
      /* 隐藏态允许深度裁剪 */
    } else if (level === "hidden") {
      return;
    }
    lastStreamLineBySessionRef.current.clear();
    lastStreamTextBySessionRef.current.clear();
    const liveRunningKeys = new Set<string>();
    for (const session of sessionsRef.current) {
      if (session.status !== "running" && session.status !== "connecting") continue;
      liveRunningKeys.add(session.id);
      const cc = session.claudeSessionId?.trim();
      if (cc) liveRunningKeys.add(cc);
    }
    for (const key of [...assistantStreamTextByTabRef.current.keys()]) {
      if (!liveRunningKeys.has(key)) {
        assistantStreamTextByTabRef.current.delete(key);
      }
    }
    notificationHub.expireStaleRequests(60 * 60 * 1000);
    pruneLiveSessionSidecarsRef.current(sessionsRef.current);
    setSessions((prev) => {
      const keepSessionIds = new Set<string>();
      if (activeSessionIdRef.current) keepSessionIds.add(activeSessionIdRef.current);
      for (const cid of companionSessionIdsRef.current) keepSessionIds.add(cid);
      for (const key of liveRunningKeys) keepSessionIds.add(key);
      if (level === "background") {
        for (const rid of recentActiveSessionIdsRef.current.slice(0, 2)) {
          keepSessionIds.add(rid);
        }
      }
      const nextBudget =
        level === "hidden"
          ? 48
          : isAuxWindow
            ? 72
            : 120;
      const capped = applySessionsMemoryCap(prev, {
        keepSessionIds,
        globalMessagesBudget: nextBudget,
        perSessionMax: 32,
      });
      return capped === prev ? prev : capped;
    });
  }, [isAuxWindow, setSessions]);

  const purgeStreamSidecarsForSession = useCallback((sessionId: string, claudeSessionId?: string | null) => {
    turnCompleteWaiterRef.current.clear(sessionId);
    contextOverflowCompactRetriedNonceRef.current.delete(sessionId);
    if (claudeSessionId?.trim()) {
      turnCompleteWaiterRef.current.clear(claudeSessionId.trim());
      contextOverflowCompactRetriedNonceRef.current.delete(claudeSessionId.trim());
    }
    if (compactTurnInFlightRef.current?.tabId === sessionId) {
      compactTurnInFlightRef.current = null;
    }
    return purgeClaudeSessionStreamSidecarRefs(
      sessionId,
      {
        sessionIdMap: sessionIdMapRef.current,
        expectedTurnNonceByTabId: expectedTurnNonceByTabIdRef.current,
        assistantStreamTextByTab: assistantStreamTextByTabRef.current,
        lastStreamLineBySession: lastStreamLineBySessionRef.current,
        lastStreamTextBySession: lastStreamTextBySessionRef.current,
        registryBootstrapDeadlineByClaudeSid: registryBootstrapDeadlineByClaudeSidRef.current,
      },
      streamingTargetIdRef,
      claudeSessionId,
    );
  }, []);

  const appendContextOverflowFailureHint = useCallback(
    (tabSessionId: string) => {
      commitSessions((prev) =>
        appendSystemMessageBySessionId(
          prev.map((s) => (s.id === tabSessionId ? { ...s, status: "error" as const } : s)),
          tabSessionId,
          buildContextOverflowFailureHint(),
        ),
      );
    },
    [commitSessions],
  );

  /**
   * 写入「压缩进行中」sysmsg：同会话相邻 COMPRESS_NOTICE_DEBOUNCE_MS 内同文本直接跳过。
   * 避免 auto-compact / context-overflow / 手动 /compact / composer 本地斜杠派发同时
   * 写多条「正在压缩…」同语义消息。
   */
  const appendCompactNotice = useCallback(
    (tabSessionId: string, sysmsg: string, nowMs: number = Date.now()) => {
      const trimmed = sysmsg.trim();
      if (!trimmed) return;
      const last = sessionsRef.current
        .find((s) => s.id === tabSessionId)
        ?.messages.filter((m) => m.role === "system")
        .pop();
      if (last && last.content.trim() === trimmed) {
        const age = nowMs - last.timestamp;
        if (age >= 0 && age <= COMPRESS_NOTICE_DEBOUNCE_MS) {
          return;
        }
      }
      commitSessions((prev) =>
        appendSystemMessageBySessionId(prev, tabSessionId, sysmsg),
      );
    },
    [commitSessions],
  );

  const runCompactTurnAndWait = useCallback(
    async (params: {
      tabSessionId: string;
      turnNonce: number;
      runOnce: (outbound: string) => Promise<void>;
      reloadAfterCompact?: () => Promise<void>;
      systemMessage?: string;
    }) => {
      const { tabSessionId, turnNonce, runOnce, reloadAfterCompact, systemMessage } = params;
      if (systemMessage) {
        appendCompactNotice(tabSessionId, systemMessage);
      }
      compactTurnInFlightRef.current = { tabId: tabSessionId, nonce: turnNonce };
      await runOnce(CLAUDE_COMPACT_SLASH_PROMPT);
      await turnCompleteWaiterRef.current.wait(tabSessionId, turnNonce);
      if (reloadAfterCompact) {
        await reloadAfterCompact();
      }
    },
    [appendCompactNotice],
  );

  const flushBlockingDesktopIfHidden = useCallback(() => {
    if (typeof document === "undefined") return;
    if (!document.hidden && mainWinFocusedRef.current) return;
    for (const s of sessionsRef.current) {
      const slice = notificationHub.getDockSlice(s.id);
      const conv = s.claudeSessionId ?? s.id;
      const prefix = notificationBodyPrefixInRepositoryContext(s.repositoryName ?? "");
      if (slice.permissionRequest) {
        const pr = slice.permissionRequest;
        void wiseNotificationIngestWithPet({
          conversationId: conv,
          body: `${prefix}权限待确认: ${pr.tool}`,
          serverMsgId: `hub-pending-perm:${s.id}:${pr.id}`,
          source: "permission",
          title: pr.tool,
        }).catch(() => {
          /* 通知失败不影响 Hub */
        });
      }
      // AskUserQuestion（「下一步怎么做」等）仅驻留 notificationHub，不入库 wise_notification，避免题干/选项落盘。
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlistenHub: (() => void) | undefined;
    let unlistenFocus: (() => void) | undefined;

    unlistenHub = notificationHub.subscribe(() => {
      if (typeof document !== "undefined" && (document.hidden || !mainWinFocusedRef.current)) {
        flushBlockingDesktopIfHidden();
      }
    });

    const onVisibility = () => {
      if (typeof document !== "undefined" && document.hidden) {
        flushBlockingDesktopIfHidden();
      }
    };
    const unsubscribeReclaim = subscribeWindowMemoryReclaim((level) => {
      runWhenIdle(() => {
        purgeSessionsMemoryWhenHidden(level);
      }, { timeoutMs: level === "hidden" ? 600 : 1200 });
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    void (async () => {
      try {
        const win = getCurrentWindow();
        const focused = await win.isFocused();
        if (cancelled) return;
        mainWinFocusedRef.current = focused;
        const unlisten = await win.onFocusChanged(({ payload: nextFocused }) => {
          mainWinFocusedRef.current = nextFocused;
          if (typeof document !== "undefined" && (document.hidden || !nextFocused)) {
            flushBlockingDesktopIfHidden();
          }
        });
        if (cancelled) {
          safeUnlisten(unlisten);
          return;
        }
        unlistenFocus = unlisten;
        if (typeof document !== "undefined" && (document.hidden || !mainWinFocusedRef.current)) {
          flushBlockingDesktopIfHidden();
        }
      } catch {
        /* 非 Tauri / 测试环境 */
      }
    })();

    return () => {
      cancelled = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      unlistenHub?.();
      unsubscribeReclaim();
      safeUnlisten(unlistenFocus);
    };
  }, [flushBlockingDesktopIfHidden, purgeSessionsMemoryWhenHidden]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () => {
      detachAllClaudeInvocationStreams();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [detachAllClaudeInvocationStreams]);

  const reloadTranscriptFromDisk = useCallback(
    async (input: { tabId: string; repositoryPath: string; claudeSessionId: string }) => {
      const rp = input.repositoryPath.trim();
      const tab = input.tabId.trim();
      const cc = input.claudeSessionId.trim();
      if (!rp || !tab) return;
      const s =
        findSessionByTabOrClaudeId(sessionsRef.current, tab) ??
        (cc ? findSessionByTabOrClaudeId(sessionsRef.current, cc) : undefined);
      if (!s) return;
      const targetTabId = s.id;
      const engine = resolveSessionExecutionEngine(s);
      const diskKey = resolveDiskTranscriptSessionKey(s, engine);
      if (!diskKey) return;
      try {
        let lines = await loadSessionTranscriptLines(s, diskKey, CLAUDE_DISK_JSONL_TAIL_LINES_RELOAD);
        let { messages, diskTranscriptPartial } = await parseDiskTranscript(lines, {
          afterTimestamp: s.historyClearedAt,
          tailRequestLines: CLAUDE_DISK_JSONL_TAIL_LINES_RELOAD,
        });
        // 旧版 Codex 逐 token 落盘时，320 行尾窗常丢掉用户回显或从助手中段切入；升级全量。
        if (
          shouldUpgradeDiskTailToFullTranscript({
            messages,
            diskTranscriptPartial,
            linesLength: lines.length,
            tailLines: CLAUDE_DISK_JSONL_TAIL_LINES_RELOAD,
          })
        ) {
          lines = await loadSessionTranscriptLines(s, diskKey, null);
          ({ messages, diskTranscriptPartial } = await parseDiskTranscript(lines, {
            afterTimestamp: s.historyClearedAt,
            tailRequestLines: Math.max(lines.length, 1),
            fullTranscript: true,
            unlimitedMessageCount: true,
          }));
        }
        if (messages.length === 0) return;
        setSessions((prev) =>
          prev.map((sess) => {
            if (sess.id !== targetTabId || sess.historyClearedAt !== s.historyClearedAt) return sess;
            const isTerminalWorker = isTerminalWorkerWiseTab(sess);
            const sanitizedDisk = isTerminalWorker
              ? sanitizeTerminalWorkerTranscriptMessages(messages)
              : messages;
            const nextMessages = isTerminalWorker
              ? resolveTerminalWorkerMessagesAfterDiskLoad(sess, sanitizedDisk)
              : sanitizedDisk;
            if (!nextMessages) return sess;
            if (shouldPreserveMemoryTranscriptOverDisk(sess, sanitizedDisk)) {
              return sess;
            }
            if (
              !isTerminalWorker &&
              (sess.status === "running" || sess.status === "connecting") &&
              latestTurnHasVisibleAssistantContent(sess.messages) &&
              !latestTurnHasVisibleAssistantContent(sanitizedDisk)
            ) {
              return sess;
            }
            diskTailLinesBySessionRef.current.set(
              sess.id,
              diskTranscriptPartial
                ? CLAUDE_DISK_JSONL_TAIL_LINES_RELOAD
                : Math.max(lines.length, 1),
            );
            const batch = extractLatestTodoWriteFromMessages(nextMessages);
            if (batch) {
              notificationHub.applyTodoWrite(sess.id, batch.items, batch.merge);
            }
            const hasAssistant = latestTerminalTurnHasAssistant(nextMessages);
            const recoveredMessages =
              isTerminalWorker && hasAssistant
                ? nextMessages.filter(
                    (message) =>
                      !(
                        message.role === "system" &&
                        (typeof message.content === "string"
                          ? message.content
                          : ""
                        ).includes(CLAUDE_NO_VISIBLE_REPLY_FAILURE_HINT)
                      ),
                  )
                : nextMessages;
            return {
              ...sess,
              messages: recoveredMessages,
              diskTranscriptPartial,
              // 全量升级后与 reloadFullDiskTranscript 对齐，避免立刻再被尾窗裁切。
              transcriptMemoryUnlimited: !diskTranscriptPartial,
              status: isTerminalWorker
                ? terminalDiskTranscriptRecoveredStatus(sess.status, hasAssistant, true)
                : sess.status,
            };
          }),
        );
      } catch {
        /* 落盘略晚或路径异常时不打断用户 */
      }
    },
    [setSessions],
  );

  const maybeRunBackgroundContextCompact = useCallback(
    async (sessionId: string): Promise<void> => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;

      const engineResolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      if (engineResolver?.(session) !== "claude") return;

      if (session.status === "running" || session.status === "connecting" || hasActiveSessionTurn(sessionId)) return;

      const claudeSessionId =
        session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(sessionId)?.trim();
      if (!claudeSessionId) return;

      if (compactTurnInFlightRef.current?.tabId === sessionId) return;

      const stateMap = backgroundCompactStateRef.current;
      const prevState = stateMap.get(sessionId);
      if (prevState?.inFlight) {
        await prevState.inFlight.catch(() => undefined);
        return;
      }

      const now = Date.now();
      if (
        prevState?.lastAttemptAtMs != null &&
        now - prevState.lastAttemptAtMs < CONTEXT_BACKGROUND_COMPACT_COOLDOWN_MS
      ) {
        return;
      }

      let metrics;
      try {
        metrics = await resolveSessionContextMetricsForSend(session, loadClaudeSessionJsonl);
      } catch {
        return;
      }

      const current = sessionsRef.current.find((s) => s.id === sessionId);
      const currentSid = current?.claudeSessionId?.trim() || sessionIdMapRef.current.get(sessionId)?.trim() || null;
      if (!canStartBackgroundCompactAfterEstimate({
        original: session,
        current,
        expectedClaudeSessionId: claudeSessionId,
        currentClaudeSessionId: currentSid,
        isClaudeEngine: Boolean(current && engineResolver?.(current) === "claude"),
        hasActiveTurn: hasActiveSessionTurn(sessionId),
        hasCompactInFlight: Boolean(stateMap.get(sessionId)?.inFlight || compactTurnInFlightRef.current?.tabId === sessionId),
      })) return;
      const currentSession = current!;

      const plan = planBackgroundAutoCompact(
        currentSession,
        metrics,
        stateMap.get(sessionId)?.lastSuccessAtMs ?? null,
      );
      if (!plan.needed) return;

      const run = async (): Promise<void> => {
        setBackgroundContextCompactInFlight(sessionId, true);
        const turnNonce = ++streamTurnSeqRef.current;
        lastUserSendNonceRef.current = turnNonce;
        expectedTurnNonceByTabIdRef.current.set(sessionId, turnNonce);
        markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, claudeSessionId);
        streamingTargetIdRef.current = sessionId;
        compactTurnInFlightRef.current = { tabId: sessionId, nonce: turnNonce };

        const invokeConc =
          claudeSessionsOptionsRef.current?.claudeConcurrencyInvokeContextRef?.current?.(currentSession) ??
          null;
        const modelArg = currentSession.model.trim().length > 0 ? currentSession.model : undefined;

        try {
          await invokeClaudeTurn({
            tabSessionId: sessionId,
            turnNonce,
            invokeConc,
            repositoryPath: currentSession.repositoryPath,
            prompt: CLAUDE_COMPACT_SLASH_PROMPT,
            modelArg,
            resumeClaudeSid: claudeSessionId,
          });
          const result = await turnCompleteWaiterRef.current.wait(sessionId, turnNonce);
          if (result.success) {
            await reloadTranscriptFromDisk({
              tabId: sessionId,
              repositoryPath: currentSession.repositoryPath,
              claudeSessionId,
            });
            const current = stateMap.get(sessionId) ?? {};
            current.lastSuccessAtMs = Date.now();
            stateMap.set(sessionId, current);
          }
        } catch {
          /* 后台压缩失败时不打扰用户；发送前仍会兜底 */
        } finally {
          setBackgroundContextCompactInFlight(sessionId, false);
          if (compactTurnInFlightRef.current?.tabId === sessionId) {
            compactTurnInFlightRef.current = null;
          }
        }
      };

      const state: BackgroundCompactState = {
        ...(prevState ?? {}),
        lastAttemptAtMs: now,
        inFlight: run(),
      };
      stateMap.set(sessionId, state);
      try {
        await state.inFlight;
      } finally {
        const current = stateMap.get(sessionId);
        if (current && current.inFlight === state.inFlight) {
          stateMap.set(sessionId, {
            lastAttemptAtMs: current.lastAttemptAtMs,
            lastSuccessAtMs: current.lastSuccessAtMs,
          });
        }
      }
    },
    [commitSessions, invokeClaudeTurn, reloadTranscriptFromDisk],
  );

  const scheduleBackgroundContextCompact = useCallback(
    (sessionId: string, opts?: { delayMs?: number }) => {
      runWhenIdle(() => {
        void maybeRunBackgroundContextCompact(sessionId);
      }, { timeoutMs: opts?.delayMs ?? 400 });
    },
    [maybeRunBackgroundContextCompact],
  );

  useEffect(() => {
    scheduleBackgroundContextCompactRef.current = scheduleBackgroundContextCompact;
  }, [scheduleBackgroundContextCompact]);

  const attemptTurnFailoverAndRetry = useCallback(
    async (ctx: PendingTurnFailoverContext, _errorPreview: string): Promise<boolean> => {
      if (!ctx.autoFailoverEnabled) {
        pendingTurnFailoverRef.current = null;
        return false;
      }
      const profileEngine = resolveModelProfileEngineForExecution(ctx.engine);
      if (!profileEngine) {
        pendingTurnFailoverRef.current = null;
        return false;
      }

      const failover = await applyModelProfileFailover(profileEngine, ctx.triedProfileIds);
      if (!failover) {
        pendingTurnFailoverRef.current = null;
        return false;
      }

      ctx.triedProfileIds.push(failover.result.appliedProfileId);
      const nextModel = failover.result.modelId.trim();

      commitSessions((prev) =>
        appendSystemMessageBySessionId(
          prev.map((s) =>
            s.id === ctx.tabSessionId
              ? {
                  ...s,
                  status: "running" as const,
                  ...(nextModel ? { model: nextModel } : {}),
                }
              : s,
          ),
          ctx.tabSessionId,
          failover.systemMessage,
        ),
      );

      scheduleStreamStallTimer(ctx.tabSessionId);
      streamingTargetIdRef.current = ctx.tabSessionId;

      try {
        await invokeClaudeTurn({
          tabSessionId: ctx.tabSessionId,
          turnNonce: ctx.turnNonce,
          invokeConc: ctx.invokeConc,
          repositoryPath: ctx.repositoryPath,
          prompt: ctx.prompt,
          modelArg: nextModel || ctx.modelArg,
          resumeClaudeSid: ctx.forceNewClaudeConversation ? null : ctx.resumeClaudeSid,
          cursorAttachments: ctx.cursorAttachments,
        });
        return true;
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        if (isRetryableModelApiError(errText)) {
          return attemptTurnFailoverAndRetryRef.current(ctx, errText);
        }
        pendingTurnFailoverRef.current = null;
        throw err;
      }
    },
    [commitSessions, invokeClaudeTurn, scheduleStreamStallTimer],
  );

  useEffect(() => {
    attemptTurnFailoverAndRetryRef.current = attemptTurnFailoverAndRetry;
  }, [attemptTurnFailoverAndRetry]);

  const attemptContextOverflowCompactAndRetry = useCallback(
    async (ctx: PendingTurnFailoverContext): Promise<boolean> => {
      const tabId = ctx.tabSessionId;
      const nonce = ctx.turnNonce;
      if (contextOverflowCompactRetriedNonceRef.current.get(tabId) === nonce) {
        pendingTurnFailoverRef.current = null;
        return false;
      }
      const claudeSid = ctx.forceNewClaudeConversation ? null : ctx.resumeClaudeSid?.trim();
      if (!claudeSid) {
        pendingTurnFailoverRef.current = null;
        return false;
      }

      contextOverflowCompactRetriedNonceRef.current.set(tabId, nonce);
      const waiter = turnCompleteWaiterRef.current;

      const overflowMetrics = getSessionContextMetrics(
        sessionsRef.current.find((s) => s.id === tabId) ??
          ({
            id: tabId,
            messages: [],
          } as unknown as ClaudeSession),
      );
      appendCompactNotice(
        tabId,
        buildContextOverflowRetrySystemMessage(overflowMetrics),
      );
      commitSessions((prev) =>
        prev.map((s) =>
          s.id === tabId ? { ...s, status: "running" as const } : s,
        ),
      );
      scheduleStreamStallTimer(tabId);
      streamingTargetIdRef.current = tabId;

      const invokeTurn = async (outbound: string, compactIntermediate = false) => {
        if (compactIntermediate) {
          compactTurnInFlightRef.current = { tabId, nonce };
        }
        await invokeClaudeTurn({
          tabSessionId: tabId,
          turnNonce: nonce,
          invokeConc: ctx.invokeConc,
          repositoryPath: ctx.repositoryPath,
          prompt: outbound,
          modelArg: ctx.modelArg,
          resumeClaudeSid: claudeSid,
          cursorAttachments: ctx.cursorAttachments,
          codexContextExecutionEngine: ctx.codexContextExecutionEngine,
          forceNewClaudeConversation: ctx.forceNewClaudeConversation,
        });
        return waiter.wait(tabId, nonce);
      };

      const reloadCompactTranscript = async () => {
        const rp = ctx.repositoryPath.trim();
        if (!rp) return;
        await reloadTranscriptFromDisk({ tabId, repositoryPath: rp, claudeSessionId: claudeSid });
      };

      try {
        const compactResult = await invokeTurn(CLAUDE_COMPACT_SLASH_PROMPT, true);
        await reloadCompactTranscript();
        if (!compactResult.success) {
          pendingTurnFailoverRef.current = null;
          appendContextOverflowFailureHint(tabId);
          return false;
        }
        const retryResult = await invokeTurn(ctx.prompt);
        if (!retryResult.success) {
          pendingTurnFailoverRef.current = null;
          appendContextOverflowFailureHint(tabId);
          return false;
        }
        pendingTurnFailoverRef.current = null;
        return true;
      } catch {
        pendingTurnFailoverRef.current = null;
        appendContextOverflowFailureHint(tabId);
        return false;
      }
    },
    [
      appendCompactNotice,
      appendContextOverflowFailureHint,
      commitSessions,
      invokeClaudeTurn,
      reloadTranscriptFromDisk,
      scheduleStreamStallTimer,
    ],
  );

  useEffect(() => {
    attemptContextOverflowCompactAndRetryRef.current = attemptContextOverflowCompactAndRetry;
  }, [attemptContextOverflowCompactAndRetry]);

  const runClaudeTurnWithContextGuard = useCallback(
    async (params: {
      signal: AbortSignal;
      tabSessionId: string;
      turnNonce: number;
      invokeConc:
        | { concurrencyScopeKey: string; concurrencyLimit: number }
        | null
        | undefined;
      repositoryPath: string;
      prompt: string;
      modelArg: string | undefined;
      resumeClaudeSid: string | null;
      /** 终端强制新回合等场景：不得用标签上残留的 `claudeSessionId` 覆盖显式 null。 */
      forceNewClaudeConversation?: boolean;
      cursorAttachments?: CursorSdkAttachment[];
      codexContextExecutionEngine?: SessionExecutionEngine;
    }) => {
      const { tabSessionId, prompt, signal, repositoryPath: repositoryPathInput, ...invokeRest } = params;
      const session = sessionsRef.current.find((s) => s.id === tabSessionId);
      const pathResolver = claudeSessionsOptionsRef.current?.resolveExecutionRepositoryPathRef?.current;
      const repositoryPath =
        session && pathResolver ? pathResolver(session) : repositoryPathInput;
      // 异步准备跨越取消/关闭时，禁止继续启动旧轮次。
      const isCurrentTurn = () =>
        sessionsRef.current.some((row) => row.id === tabSessionId) &&
        !signal.aborted;
      if (!session || !isCurrentTurn()) return;

      const resolveClaudeSid = (): string | null => {
        const live = sessionsRef.current.find((s) => s.id === tabSessionId);
        const sid =
          live?.claudeSessionId?.trim() ??
          sessionIdMapRef.current.get(tabSessionId)?.trim() ??
          params.resumeClaudeSid?.trim() ??
          null;
        return sid || null;
      };

      const reloadAfterCompact = async () => {
        const cc = resolveClaudeSid();
        const rp = repositoryPath.trim();
        if (!cc || !rp) return;
        await reloadTranscriptFromDisk({ tabId: tabSessionId, repositoryPath: rp, claudeSessionId: cc });
      };

      const resolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      const resolvedEngine = resolver?.(session);
      if (resolvedEngine === "codex" || resolvedEngine === "codex-rpc") {
        const contextExecutionEngine =
          params.codexContextExecutionEngine ?? resolvedEngine;
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const codexResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveCodexResumeSessionId(session, tabSessionId, sessionIdMapRef.current, {
              requireUuid: true,
            });
        // 主会话统一走可接收 turn/steer 的 App-Server；exec 后端仍供独立调用使用。
        await runCodexRpcOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          contextExecutionEngine,
          codexResumeSessionId,
        });
        return;
      }
      if (resolver?.(session) === "cursor") {
        const storedResume = session.claudeSessionId?.trim() ?? "";
        const cursorAgentId = resolveCursorResumeAgentId(
          session,
          tabSessionId,
          sessionIdMapRef.current,
        );
        if (storedResume && !cursorAgentId) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        await runCursorOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          cursorAgentId,
          cursorAttachments: params.cursorAttachments,
        });
        return;
      }
      if (resolver?.(session) === "opencode") {
        const contextExecutionEngine =
          params.codexContextExecutionEngine ?? resolver(session);
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const opencodeResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveOpencodeResumeSessionId(session, tabSessionId, sessionIdMapRef.current);
        await runOpencodeOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          contextExecutionEngine,
          opencodeResumeSessionId,
          forceNewClaudeConversation: params.forceNewClaudeConversation,
        });
        return;
      }
      if (resolver?.(session) === "deepseek") {
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const deepseekResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveDeepseekResumeSessionId(session, tabSessionId, sessionIdMapRef.current);
        await runDeepseekOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          deepseekResumeSessionId,
          forceNewClaudeConversation: params.forceNewClaudeConversation,
        });
        return;
      }
      if (resolver?.(session) === "codebuddy") {
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const codebuddyResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveCodebuddyResumeSessionId(session, tabSessionId, sessionIdMapRef.current);
        await runCodebuddyOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          codebuddyResumeSessionId,
          forceNewClaudeConversation: params.forceNewClaudeConversation,
        });
        return;
      }
      if (resolver?.(session) === "qoder") {
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const qoderResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveQoderResumeSessionId(session, tabSessionId, sessionIdMapRef.current);
        await runQoderOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          qoderResumeSessionId,
          forceNewClaudeConversation: params.forceNewClaudeConversation,
        });
        return;
      }
      if (resolver?.(session) === "antigravity") {
        if (params.forceNewClaudeConversation) {
          setSessions((prev) =>
            prev.map((s) => (s.id === tabSessionId ? { ...s, claudeSessionId: null } : s)),
          );
          sessionIdMapRef.current.delete(tabSessionId);
        }
        const antigravityResumeSessionId = params.forceNewClaudeConversation
          ? null
          : resolveAntigravityResumeSessionId(session, tabSessionId, sessionIdMapRef.current);
        await runAntigravityOneshotWithInvocation({
          tabSessionId,
          turnNonce: params.turnNonce,
          repositoryPath,
          prompt,
          modelArg: params.modelArg,
          antigravityResumeSessionId,
          forceNewClaudeConversation: params.forceNewClaudeConversation,
        });
        return;
      }

      let beforeSpawn: (() => Promise<void>) | undefined;
      const runOnce = async (outbound: string) => {
        if (!isCurrentTurn()) throw new Error("会话轮次已结束");
        const cc = params.forceNewClaudeConversation
          ? null
          : (params.resumeClaudeSid ?? resolveClaudeSid());
        await invokeClaudeTurn({
          ...invokeRest,
          tabSessionId,
          repositoryPath,
          prompt: outbound,
          resumeClaudeSid: cc,
          cursorAttachments: params.cursorAttachments,
          beforeSpawn,
        });
      };

      const turnNonce = invokeRest.turnNonce;
      const waitTurnComplete = () => turnCompleteWaiterRef.current.wait(tabSessionId, turnNonce);

      const bgState = backgroundCompactStateRef.current.get(tabSessionId);
      if (bgState?.inFlight) {
        await bgState.inFlight.catch(() => undefined);
      }

      if (!isCurrentTurn()) return;
      // 历史估算与监听/配置准备并行，但须在实际发送前登记整理计划。
      const preparation = startClaudeTurnPreparation({
        estimate: () => isCompactSlashPrompt(prompt)
          ? Promise.resolve(getSessionContextMetrics(session))
          : resolveSessionContextMetricsForSend(session, loadClaudeSessionJsonl),
        isCurrent: isCurrentTurn,
        onReady: (metrics) => {
          const refreshedBgState = backgroundCompactStateRef.current.get(tabSessionId);
          const pre = planAutoCompactBeforeSend(session, prompt, metrics, refreshedBgState?.lastSuccessAtMs ?? null);
          if (pre.needed) {
            deferredBackgroundCompactRef.current.delete(tabSessionId);
            appendCompactNotice(tabSessionId, composeCompactNoticeTokens(pre, "auto-after-send").sysmsg);
            deferredBackgroundCompactRef.current.set(tabSessionId, { turnNonce, scheduledAtMs: Date.now() });
          }
        },
      });
      beforeSpawn = preparation.beforeSpawn;

      try {
        await runOnce(prompt);
        const turnResult = await waitTurnComplete();
        if (
          !turnResult.success &&
          looksLikeContextOverflowError(
            extractRecentTurnFailureError(
              sessionsRef.current.find((s) => s.id === tabSessionId)?.messages ?? [],
            ),
          ) &&
          contextOverflowCompactRetriedNonceRef.current.get(tabSessionId) === turnNonce
        ) {
          appendContextOverflowFailureHint(tabSessionId);
        }
      } catch (err) {
        preparation.cancel();
        if (!isCurrentTurn()) return;
        const errText = err instanceof Error ? err.message : String(err);
        const ctx = pendingTurnFailoverRef.current;
        if (
          ctx &&
          ctx.tabSessionId === tabSessionId &&
          isRetryableModelApiError(errText)
        ) {
          if (!ctx.autoFailoverEnabled) throw err;
          const retried = await attemptTurnFailoverAndRetryRef.current(ctx, errText);
          if (retried) return;
        }
        const canRetry =
          !isCompactSlashPrompt(prompt) &&
          looksLikeContextOverflowError(errText) &&
          Boolean(resolveClaudeSid());
        if (!canRetry) throw err;
        const prepared = await preparation.result;
        if (!prepared.ok) throw prepared.error;
        await runCompactTurnAndWait({
          tabSessionId,
          turnNonce,
          runOnce,
          reloadAfterCompact,
          systemMessage: buildContextOverflowRetrySystemMessage(prepared.value),
        });
        await runOnce(prompt);
        const retryResult = await waitTurnComplete();
        if (!retryResult.success) {
          appendContextOverflowFailureHint(tabSessionId);
        }
      }
    },
    [
      appendContextOverflowFailureHint,
      invokeClaudeTurn,
      reloadTranscriptFromDisk,
      runCodexRpcOneshotWithInvocation,
      runCursorOneshotWithInvocation,
      runOpencodeOneshotWithInvocation,
      runQoderOneshotWithInvocation,
      runAntigravityOneshotWithInvocation,
      runDeepseekOneshotWithInvocation,
    runCodebuddyOneshotWithInvocation,
      runCompactTurnAndWait,
    ],
  );

  const reloadFullDiskTranscript = useCallback(
    async (sessionKey: string, syncCache?: DiskTranscriptReloadCache): Promise<void> => {
      try {
        await reloadFullDiskTranscriptByKey({
          sessionKey,
          sessions: sessionsRef.current,
          setSessions,
          diskTailLinesBySession: diskTailLinesBySessionRef.current,
          resolveSessionExecutionEngine,
          loadSessionTranscriptLines,
          sync: syncCache ? {
            cache: syncCache,
            getRevisions: getDiskTranscriptRevisions,
            getSession: (tabId) => sessionsRef.current.find((row) => row.id === tabId),
          } : undefined,
        });
      } catch {
        /* ignore */
      }
    },
    [loadSessionTranscriptLines, resolveSessionExecutionEngine, setSessions],
  );

  const applyDiskTranscriptTail = useCallback(
    async (session: ClaudeSession, tailLines: number): Promise<void> => {
      try {
        await applyDiskTranscriptTailHelper({
          session,
          tailLines,
          setSessions,
          diskTailLinesBySession: diskTailLinesBySessionRef.current,
          resolveSessionExecutionEngine,
          loadSessionTranscriptLines,
        });
      } catch {
        /* ignore */
      }
    },
    [loadSessionTranscriptLines, resolveSessionExecutionEngine, setSessions],
  );

  const hydrateSessionTranscriptFromDisk = useCallback(
    async (
      session: ClaudeSession,
      tailLines: number = CLAUDE_DISK_JSONL_TAIL_LINES_LAZY,
      options?: { showHydratingIndicator?: boolean },
    ): Promise<boolean> => {
      const fresh = sessionsRef.current.find((row) => row.id === session.id) ?? session;
      const tabId = fresh.id;
      const showIndicator = options?.showHydratingIndicator !== false;
      // 延迟 120ms 再展示「正在加载对话历史…」：本地空会话 / 小文件通常 <30ms 即返回，
      // 避免空态欢迎页瞬间卸载再回显造成肉眼可见的闪烁。
      let indicatorShown = false;
      const indicatorTimer = showIndicator
        ? window.setTimeout(() => {
            indicatorShown = true;
            setSessionTranscriptHydrating(tabId, true);
          }, 120)
        : null;
      try {
        const lazyOk = await applyDiskTranscriptTailHelper({
          session: fresh,
          tailLines,
          setSessions,
          diskTailLinesBySession: diskTailLinesBySessionRef.current,
          resolveSessionExecutionEngine,
          loadSessionTranscriptLines,
        });
        if (lazyOk) return true;
        return await reloadFullDiskTranscriptByKey({
          sessionKey: tabId,
          sessions: sessionsRef.current,
          setSessions,
          diskTailLinesBySession: diskTailLinesBySessionRef.current,
          resolveSessionExecutionEngine,
          loadSessionTranscriptLines,
        });
      } catch {
        return false;
      } finally {
        if (indicatorTimer !== null) window.clearTimeout(indicatorTimer);
        if (indicatorShown) setSessionTranscriptHydrating(tabId, false);
      }
    },
    [loadSessionTranscriptLines, resolveSessionExecutionEngine, setSessions],
  );

  const requestDiskTranscriptHydration = useCallback(
    (sessionKey: string, tailLines: number = CLAUDE_DISK_JSONL_TAIL_LINES_LAZY) => {
      const raw = sessionKey.trim();
      if (!raw) return;
      const session = findSessionByTabOrClaudeId(sessionsRef.current, raw);
      if (!session) return;
      const engine = resolveSessionExecutionEngine(session);
      // 运行中/连接中也允许补全：并行执行时切回某会话，其内存正文可能已被淘汰清空，
      // 跳过会导致整轮消息不可见。写入侧按最新 row 复判运行态保护，不会覆盖进行中的回合。
      if (!shouldRequestDiskTranscriptHydration(session, engine)) return;
      const loadKey = session.id;
      const initialFingerprint = diskTranscriptHydrationFingerprint(session, engine);
      if (emptyDiskHydrateFingerprintRef.current.get(loadKey) === initialFingerprint) return;
      if (diskHydrateInFlightRef.current.has(loadKey)) return;
      diskHydrateInFlightRef.current.add(loadKey);

      const release = () => {
        diskHydrateInFlightRef.current.delete(loadKey);
      };

      const attempt = (allowRetry: boolean) => {
        const fresh = sessionsRef.current.find((x) => x.id === loadKey);
        if (!fresh) {
          release();
          return;
        }
        const freshEngine = resolveSessionExecutionEngine(fresh);
        // 必须用最新 row 复判：流式残片（有 messages 但 diskTranscriptPartial / 「执行中」）仍需覆盖。
        if (!shouldRequestDiskTranscriptHydration(fresh, freshEngine)) {
          emptyDiskHydrateFingerprintRef.current.delete(loadKey);
          release();
          return;
        }
        void hydrateSessionTranscriptFromDisk(fresh, tailLines, {
          // 1.5s 静默重试不切换加载态，防止空会话再次闪动。
          showHydratingIndicator: allowRetry,
        })
          .then((ok) => {
            const latest = sessionsRef.current.find((x) => x.id === loadKey);
            if (ok) {
              emptyDiskHydrateFingerprintRef.current.delete(loadKey);
              release();
              return;
            }
            if (
              latest &&
              !shouldRequestDiskTranscriptHydration(
                latest,
                resolveSessionExecutionEngine(latest),
              )
            ) {
              emptyDiskHydrateFingerprintRef.current.delete(loadKey);
              release();
              return;
            }
            if (!allowRetry) {
              if (latest) {
                emptyDiskHydrateFingerprintRef.current.set(
                  loadKey,
                  diskTranscriptHydrationFingerprint(
                    latest,
                    resolveSessionExecutionEngine(latest),
                  ),
                );
              }
              release();
              return;
            }
            window.setTimeout(() => {
              attempt(false);
            }, 1500);
          })
          .catch(() => {
            if (allowRetry) {
              window.setTimeout(() => attempt(false), 1500);
            } else {
              release();
            }
          });
      };

      attempt(true);
    },
    [hydrateSessionTranscriptFromDisk, resolveSessionExecutionEngine],
  );

  useEffect(() => subscribeRepositorySessionPrefetch((repositoryPath, sessionId) => {
    const target = sessionId
      ? sessionsRef.current.find((session) => session.id === sessionId)
      : pickFirstRepositoryOwnedSidebarHistorySession(sessionsRef.current, repositoryPath);
    if (!target || target.id === activeSessionIdRef.current || target.messages.length > 0) return;
    if (!target.claudeSessionId && !target.diskTranscriptPartial && !target.diskPreview) return;
    // 预读结果进入现有有界热缓存，避免后台内存整理立即清空它。
    recentActiveSessionIdsRef.current = [
      activeSessionIdRef.current,
      target.id,
      ...recentActiveSessionIdsRef.current,
    ].filter((id, index, ids): id is string => Boolean(id) && ids.indexOf(id) === index)
      .slice(0, windowRecentKeep);
    requestDiskTranscriptHydration(target.id);
  }), [requestDiskTranscriptHydration, windowRecentKeep]);

  const loadMoreTranscriptFromDisk = useCallback(
    async (sessionKey: string) => {
      try {
        await loadMoreTranscriptByKey({
          sessionKey,
          sessions: sessionsRef.current,
          diskTailLinesBySession: diskTailLinesBySessionRef.current,
          resolveSessionExecutionEngine,
          reloadFullDiskTranscript,
          applyDiskTranscriptTail,
        });
      } catch {
        /* ignore */
      }
    },
    [applyDiskTranscriptTail, reloadFullDiskTranscript, resolveSessionExecutionEngine],
  );

  useEffect(() => {
    let cancelled = false;
    void loadDefaultClaudeConnectionKind().then((kind) => {
      if (!cancelled) defaultConnectionKindRef.current = kind;
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onKindChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: ClaudeSessionConnectionKind }>).detail;
      if (detail?.kind === "streaming" || detail?.kind === "oneshot") {
        defaultConnectionKindRef.current = detail.kind;
      }
    };
    window.addEventListener(WISE_CLAUDE_CONNECTION_KIND_CHANGED, onKindChanged);
    return () => window.removeEventListener(WISE_CLAUDE_CONNECTION_KIND_CHANGED, onKindChanged);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const raw = await getAppSetting(WORKFLOW_BINDING_STORAGE_KEY);
      if (cancelled) return;
      if (!raw) {
        workflowRunBySessionRef.current = new Map();
        return;
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, string>;
        workflowRunBySessionRef.current = new Map(Object.entries(parsed));
      } catch {
        workflowRunBySessionRef.current = new Map();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** localStorage 备份：按窗口隔离，避免 main / main-dock 互相覆盖。 */

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // 与 tabs 读取互不依赖，提前并发发起，避免冷启动串行 IPC 瀑布。
        const globalDefaultPromise = loadDefaultClaudeConnectionKind();
        const stripSettingPromise = getAppSetting("wise.defaultConfig.stripTabConnectionOverrides.v1");
        globalDefaultPromise.catch(() => {});
        stripSettingPromise.catch(() => {});
        let data = await loadSessionTabsState();
        if (cancelled) return;
        // 合并 beforeunload 写入的 localStorage 备份（弥补异步 IPC 在页面卸载时可能未送达的空窗）
        try {
          const backupRaw = takeLocalTabsBackupRaw();
          if (backupRaw) {
            const backup = JSON.parse(backupRaw);
            if (backup?.sessions?.length) {
              if (!data) {
                data = backup;
              } else {
                const merged = mergePersistedTabsWithLocalBackup(
                  data.sessions as ClaudeSession[],
                  backup.sessions as ClaudeSession[],
                  typeof backup.activeSessionId === "string" ? backup.activeSessionId : null,
                );
                data = {
                  ...data,
                  sessions: merged.sessions,
                  activeSessionId:
                    data.activeSessionId ??
                    merged.activeSessionId ??
                    (typeof backup.activeSessionId === "string" ? backup.activeSessionId : null),
                };
              }
            }
          }
        } catch { /* ignore parse errors */ }
        if (data?.sessions && data.sessions.length > 0) {
          const globalDefault = await globalDefaultPromise;
          if (!cancelled) defaultConnectionKindRef.current = globalDefault;

          const stripLegacyOverrides = !(await stripSettingPromise)?.trim();

          const normalizedRaw = dedupeNativeCliSessionTabs(data.sessions).map((s) => {
            const base = {
              ...s,
              repositoryPath: normalizeSessionRepositoryPath(s.repositoryPath),
              status:
                s.status === "running" || s.status === "connecting" ? ("idle" as const) : s.status,
            };
            if (stripLegacyOverrides && base.connectionKind !== undefined) {
              const { connectionKind: _omit, ...rest } = base;
              return rest;
            }
            if (base.connectionKind === globalDefault) {
              const { connectionKind: _omit, ...rest } = base;
              return rest;
            }
            return base;
          });
          const deduped = dedupeEmptyHydratedSessions(normalizedRaw, data.activeSessionId);
          const normalized = deduped.sessions;

          if (stripLegacyOverrides) {
            await setAppSetting("wise.defaultConfig.stripTabConnectionOverrides.v1", "1");
          }

          const modelByPath = await modelsForRepositoryPaths(normalized.map((s) => s.repositoryPath));
          const normalizedWithModels = normalized.map((s) => {
            const cfg = modelByPath.get(s.repositoryPath);
            const hydratedModel = resolveHydratedSessionModel(s.model, cfg);
            const withModel =
              hydratedModel && hydratedModel !== s.model ? { ...s, model: hydratedModel } : s;
            return {
              ...withModel,
              messages: capSessionMessagesForMemory(withModel.messages, PERSIST_SESSION_MESSAGES_MAX),
              diskTranscriptPartial:
                withModel.diskTranscriptPartial ||
                withModel.messages.length > PERSIST_SESSION_MESSAGES_MAX,
            };
          });
          const preferredActiveId = deduped.activeSessionId ?? data.activeSessionId;
          const active =
            preferredActiveId && normalizedWithModels.some((x) => x.id === preferredActiveId)
              ? preferredActiveId
              : normalizedWithModels[0]!.id;
          memoryKeepSessionIdsRef.current = new Set<string>([active]);

          for (const s of normalizedWithModels) {
            if (s.codexReasoningEffort) {
              setCodexRpcReasoningEffort(s.id, s.codexReasoningEffort);
            }
          }
          setSessions(normalizedWithModels);
          setActiveSessionId(active);
        }
      } finally {
        if (!cancelled) setTabsHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: UnlistenFn[] = [];

    const attach = async (event: string, handler: (payload: unknown) => void) => {
      if (cancelled) return;
      const u = await listen(event, (e) => {
        handler(e.payload);
      });
      // React StrictMode 下 effect 可能先 cleanup 再拿到 listen 结果；
      // 这里兜底立即反注册，避免同一事件被重复消费。
      if (cancelled) {
        safeUnlisten(u);
        return;
      }
      unlisteners.push(u);
    };

    const resolveTabIdForStream = (
      list: ClaudeSession[],
      lineSid: string | null,
      refTid: string | null,
    ) => resolveTabIdForClaudeStream(list, lineSid, refTid, sessionIdMapRef.current);

    const resolveCompleteTabIdForStream = (
      payload: unknown,
      list: ClaudeSession[],
      refTid: string | null,
    ) => resolveTabIdFromCompletePayload(payload, list, refTid, sessionIdMapRef.current);

    const runtime = createClaudeStreamRuntime({
      sessionsRef,
      streamingTargetIdRef,
      sessionIdMapRef,
      lastStreamLineBySessionRef,
      lastStreamTextBySessionRef,
      lastUserSendNonceRef,
      assistantStreamTextByTabRef,
      setSessions: commitSessions,
      setActiveSessionId,
      ingestAskUserQuestionFromMessageParts,
      ingestStreamAssistText: (sessionId, text) => notificationHub.ingestStreamAssistText(sessionId, text),
      ingestTodosFromSessionMessages: (sessionId, messages) => {
        const batch = extractLatestTodoWriteFromMessages(messages);
        if (batch) {
          notificationHub.applyTodoWrite(sessionId, batch.items, batch.merge);
        }
        ingestPendingPermissionsFromSessionMessages(sessionId, messages);
      },
      finalizeTodosAfterSuccessfulTurn: (sessionId, messages) => {
        const batch = extractLatestTodoWriteFromMessages(messages);
        if (batch) {
          notificationHub.applyTodoWrite(sessionId, batch.items, batch.merge);
        }
        notificationHub.completeRemainingTodos(sessionId);
      },
      migrateSessionKey: (from, to) => notificationHub.migrateSessionKey(from, to),
      notifyCompletion: ({ tid, success, nonce, previewRaw, structuredVerdict }) => {
        const session = sessionsRef.current.find((s) => s.id === tid || s.claudeSessionId === tid);
        const tabSessionId = session?.id ?? tid;
        turnCompleteWaiterRef.current.resolve(tabSessionId, nonce, success);
        clearStreamStallTimer(tid);
        const ctx = pendingTurnFailoverRef.current;
        if (ctx && ctx.tabSessionId === tabSessionId && ctx.turnNonce === nonce) {
          if (success) {
            const compactFlight = compactTurnInFlightRef.current;
            const wasCompactTurn =
              compactFlight?.tabId === tabSessionId && compactFlight.nonce === nonce;
            if (wasCompactTurn) {
              compactTurnInFlightRef.current = null;
            } else {
              pendingTurnFailoverRef.current = null;
            }
          } else {
            const failureHint = [
              previewRaw,
              extractRecentTurnFailureError(session?.messages ?? []),
            ]
              .filter(Boolean)
              .join(" ");
            if (looksLikeContextOverflowError(failureHint)) {
              const alreadyRetried =
                contextOverflowCompactRetriedNonceRef.current.get(tabSessionId) === nonce;
              if (alreadyRetried) {
                pendingTurnFailoverRef.current = null;
                appendContextOverflowFailureHint(tabSessionId);
                return;
              }
              void (async () => {
                try {
                  const retried = await attemptContextOverflowCompactAndRetryRef.current(ctx);
                  if (!retried) {
                    appendContextOverflowFailureHint(tabSessionId);
                  }
                } catch (err) {
                  pendingTurnFailoverRef.current = null;
                  commitSessions((prev) =>
                    applyClaudeExecuteFailureNotice(
                      prev,
                      tabSessionId,
                      err,
                      { hasClaudeSessionId: true },
                    ),
                  );
                }
              })();
              return;
            }
          }
          if (!success && isRetryableModelApiError(previewRaw) && ctx.autoFailoverEnabled) {
            void (async () => {
              try {
                await attemptTurnFailoverAndRetryRef.current(ctx, previewRaw);
              } catch (err) {
                pendingTurnFailoverRef.current = null;
                commitSessions((prev) =>
                  applyClaudeExecuteFailureNotice(
                    prev,
                    tabSessionId,
                    err,
                    { hasClaudeSessionId: true },
                  ),
                );
              }
            })();
            return;
          } else if (!success) {
            pendingTurnFailoverRef.current = null;
          }
        }
        if (success && nonce > 0) {
          const compactFlight = compactTurnInFlightRef.current;
          const wasCompactTurn =
            compactFlight?.tabId === tabSessionId && compactFlight.nonce === nonce;
          if (!wasCompactTurn) {
            // 先发后压：本轮发送前已登记 deferred，user turn 收尾立刻 fire，
            // 不再等 2 秒 idle——因为 ctx% 已经到阈值，越压越好。
            const deferred = deferredBackgroundCompactRef.current.get(tabSessionId);
            if (deferred && deferred.turnNonce === nonce) {
              deferredBackgroundCompactRef.current.delete(tabSessionId);
              queueMicrotask(() =>
                scheduleBackgroundContextCompactRef.current(tabSessionId, { delayMs: 0 }),
              );
            } else {
              queueMicrotask(() =>
                scheduleBackgroundContextCompactRef.current(tabSessionId, { delayMs: 2000 }),
              );
            }
          }
        }
        // 勿在单轮 complete 时清空 Dock：子进程若先于 UI 帧结束，会擦掉刚写入的 AskUserQuestion，导致弹窗永远不出现。
        notificationHub.invalidateControlRequestsForSession(tabSessionId, "进程已结束", "expire_keep_visible");
        if (session?.claudeSessionId && session.claudeSessionId !== tabSessionId) {
          notificationHub.invalidateControlRequestsForSession(
            session.claudeSessionId,
            "进程已结束",
            "expire_keep_visible",
          );
        }
        queueMicrotask(() => {
          onClaudeTurnCompleteRef.current?.({
            sessionId: tabSessionId,
            success,
            assistantPreviewRaw: previewRaw,
            structuredVerdict,
          });
        });
        const claudeSid = session?.claudeSessionId?.trim();
        if (
          claudeSid &&
          session &&
          sessionUsesStreamingConnection(session, defaultConnectionKindRef.current) &&
          streamingProcessByTabRef.current.has(tabSessionId)
        ) {
          queueMicrotask(() => {
            const pendingQuestion = notificationHub.getDockSlice(tabSessionId).questionRequest;
            if (!pendingQuestion) return;
            void prepareStreamingControlResponseListenerRef.current(tabSessionId, claudeSid);
          });
        }
        if (nonce <= 0) return;
        if (!shouldIngestWiseNotificationForClaudeTurnComplete(session ?? null)) {
          return;
        }
        const mappedCanonical = sessionIdMapRef.current.get(tid) ?? null;
        const conversationId =
          session?.claudeSessionId ?? mappedCanonical ?? session?.id ?? tid;
        const prefix = notificationBodyPrefixInRepositoryContext(session?.repositoryName ?? "");
        if (!success) {
          void wiseNotificationIngestWithPet({
            conversationId,
            body: buildClaudeTurnCompleteNotificationBody({
              prefix,
              success: false,
              previewRaw: previewRaw.trim(),
              session: session ?? null,
            }),
            serverMsgId: `complete-err-${nonce}`,
            source: "claude",
            title: session?.repositoryName ?? session?.id ?? "Claude",
            petState: "error",
          }).catch(() => {
            /* 通知失败不影响会话 UI */
          });
          return;
        }
        const trimmed = previewRaw.trim();
        void wiseNotificationIngestWithPet({
          conversationId,
          body: buildClaudeTurnCompleteNotificationBody({
            prefix,
            success: true,
            previewRaw: trimmed,
            session: session ?? null,
          }),
          serverMsgId: `complete-${nonce}`,
          source: "claude",
          title: session?.repositoryName ?? session?.id ?? "Claude",
          petState: "done",
        }).catch(() => {
          /* 通知失败不影响会话 UI */
        });
      },
      resolveTabIdForClaudeStream: resolveTabIdForStream,
      resolveTabIdFromCompletePayload: resolveCompleteTabIdForStream,
      resolveSuccessFromCompletePayload: resolveClaudeCompleteSuccess,
      resolveSessionExecutionEngine,
      onClaudeSessionIdAssigned: (tabId, claudeSessionId) => {
        markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, claudeSessionId);
        const nonceMap = expectedTurnNonceByTabIdRef.current;
        const pendingNonce = nonceMap.get(tabId);
        if (pendingNonce !== undefined) {
          nonceMap.set(claudeSessionId, pendingNonce);
        }
        if (streamingProcessByTabRef.current.has(tabId)) {
          setStreamingProcessEntry(
            streamingProcessByTabRef.current,
            streamingProcessActivityByTabRef.current,
            tabId,
            claudeSessionId,
          );
        }
        const session = sessionsRef.current.find((s) => s.id === tabId);
        const rt = streamRuntimeRef.current;
        const turnNonce = nonceMap.get(tabId) ?? nonceMap.get(claudeSessionId);
        const hasInvocation = [...claudeInvocationInflightRef.current.values()].some(
          (meta) => meta.tabId === tabId,
        );
        if (
          rt &&
          session &&
          isTerminalWorkerWiseTab(session) &&
          !sessionUsesStreamingConnection(session, defaultConnectionKindRef.current) &&
          !hasInvocation &&
          turnNonce !== undefined
        ) {
          void attachClaudeSessionStreamForTurn(
            claudeSessionId,
            tabId,
            rt,
            turnNonce,
            undefined,
            (id, bound) => nonceMap.get(id) ?? bound,
            () => false,
          ).catch(() => {
            /* 回退监听失败时仍依赖全局通道 */
          });
        }
      },
      onSessionTabIdMigrated: (fromTabId, toClaudeSessionId) => {
        applySessionTabIdMigration(fromTabId, toClaudeSessionId);
        // 普通会话首次发送时 session.id 从临时 tabId 迁到 realSessionId：把待聚焦请求一并迁移，
        // 否则 key={session.id} remount 后新 ComposerRegion 用 realSessionId consume 不到旧 tabId 的请求。
        migrateComposerRefocus(fromTabId, toClaudeSessionId);
      },
      reloadTranscriptFromDisk,
      expectedTurnNonceByTabIdRef,
      onStreamActivity: (tabId) => scheduleStreamStallTimer(tabId),
      onHookStreamActivity: (tabId) => {
        const key = tabId.trim();
        if (!key) return;
        recentHookActivityByTabRef.current.set(key, Date.now());
        scheduleStreamStallTimer(key);
      },
      isMultiPaneRef,
    });

    void (async () => {
      // allSettled：部分失败时要等其余 listen 落定再统一释放，否则迟到的监听会漏掉清理。
      const results = await Promise.allSettled([
        attach(claudeStreamEvent("output"), runtime.handleOutput),
        attach(claudeStreamEvent("complete"), runtime.handleComplete),
        attach(claudeStreamEvent("error"), runtime.handleError),
      ]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      if (cancelled) return;
      // 须在全局 listen 就绪后再暴露 runtime，否则首包 invoke 可能无人消费 `claude-output` / complete。
      streamRuntimeRef.current = runtime;
    })().catch((error) => {
      // 初始化只成功一部分时释放监听；执行入口会给出“引擎尚未就绪”的可重试提示。
      unlisteners.splice(0).forEach(safeUnlisten);
      if (!cancelled) console.error("Failed to initialize session stream listeners:", error);
    });

    return () => {
      cancelled = true;
      streamRuntimeRef.current = null;
      runtime.dispose();
      // 勿在此处 detach invocation：React StrictMode 会先卸载再挂载，会误断用户进行中的流式。
      // invocation 监听由 `closeSession` 与单轮 `onCleaned` 释放。
      unlisteners.forEach((u) => safeUnlisten(u));
    };
  }, [
    clearStreamStallTimer,
    commitSessions,
    migrateClaudeInvocationTabId,
    reloadTranscriptFromDisk,
    scheduleStreamStallTimer,
  ]);

  /**
   * 把外部 CLI（Codex / DeepSeek Harness / Cursor ACP）原生会话索引并入同一份会话列表。
   *
   * 这些会话不是 Wise 创建的，但落在各自 CLI 的用户目录里；并入后
   * `nativeCliSource` 会让 transcript 走原生权威转录，并允许用对应引擎续接。
   * 调用方须先完成异步索引拉取，再把结果传入，以便在 `setSessions` 函数式更新里
   * 对「最新内存列表」做合并，避免 await 期间新建的 Wise 会话被旧快照冲掉。
   * 单个引擎失败不影响其它引擎（调用方跳过失败项即可）。
   */
  const mergeNativeCliDiskSessionsForRepository = useCallback(
    (
      base: ClaudeSession[],
      repositoryPath: string,
      repositoryName: string,
      nativeDiskByEngine: ReadonlyArray<{
        engine: (typeof NATIVE_CLI_ENGINES)[number];
        disk: NativeCliDiskSessionItem[];
        listingPath: string;
      }>,
    ): ClaudeSession[] => {
      const trimmedPath = repositoryPath.trim();
      if (!trimmedPath || nativeDiskByEngine.length === 0) return base;
      let next = base;
      for (const { engine: nativeEngine, disk, listingPath } of nativeDiskByEngine) {
        const executionEngine = NATIVE_CLI_ENGINE_EXECUTION_ENGINE[nativeEngine];
        const configFallbackModel = getCachedExecutionEngineDefaultModel(executionEngine) ?? "";
        next = mergeNativeCliDiskSessions(
          next,
          listingPath,
          repositoryName,
          nativeEngine,
          disk,
          configFallbackModel,
        );
      }
      if (next === base) return base;
      // 与 Claude 磁盘索引共用同一份「纯索引行」上限，两类会话按最后活跃时间统一取舍。
      return pruneRepoDiskIndexSessions(next, repositoryPath);
    },
    [],
  );

  const refreshDiskSessionsForRepository = useCallback(async (repositoryPath: string, repositoryName: string) => {
    const trimmedPath = repositoryPath.trim();
    if (!trimmedPath) return;
    return runSharedDiskSessionIndexRefresh(trimmedPath, async () => {
      markDiskSessionIndexListed(trimmedPath);
      if (!(await pathIsAccessibleDirectoryCached(trimmedPath))) return;
      const currentSessionsSnapshot = sessionsRef.current;
      // 6 路磁盘会话索引互不依赖，并行拉取以缩短冷启动与切仓水合耗时；
      // 合并阶段仍在 setSessions 回调内按原有顺序基于最新内存列表执行，避免冲掉并发新建的会话。
      const [claudeScope, nativeDiskResults, wiseCodexDisk, wiseCursorDisk] = await Promise.all([
        listClaudeDiskSessionsForRepositoryScope(trimmedPath, currentSessionsSnapshot),
        Promise.all(
          NATIVE_CLI_ENGINES.map(async (nativeEngine) => {
            try {
              const scope = await listNativeCliDiskSessionsForRepositoryScope(
                nativeEngine,
                trimmedPath,
                currentSessionsSnapshot,
              );
              return {
                engine: nativeEngine,
                disk: scope.disk,
                listingPath: scope.listingPath,
              };
            } catch {
              /* 单个引擎失败不影响其它引擎 */
              return null;
            }
          }),
        ),
        listCodexRpcDiskSessionsForRepositoryScope(trimmedPath, currentSessionsSnapshot).catch(
          (): Awaited<ReturnType<typeof listCodexRpcDiskSessionsForRepositoryScope>> => ({
            disk: [],
            listingPath: "",
          }),
        ),
        listCursorDiskSessionsForRepositoryScope(trimmedPath, currentSessionsSnapshot).catch(
          (): Awaited<ReturnType<typeof listCursorDiskSessionsForRepositoryScope>> => ({
            disk: [],
            listingPath: "",
          }),
        ),
      ]);
      const { disk, listingPath: mergePath } = claudeScope;
      const nativeDiskByEngine = nativeDiskResults.filter(
        (
          item,
        ): item is {
          engine: (typeof NATIVE_CLI_ENGINES)[number];
          disk: NativeCliDiskSessionItem[];
          listingPath: string;
        } => item !== null,
      );

      let migrations: Array<{ fromTabId: string; toClaudeSessionId: string }> = [];
      let applied = false;
      setSessions((latest) => {
        const claudeMerged = mergeRepositoryDiskSessions(
          latest,
          mergePath,
          repositoryName,
          disk,
          "sonnet",
          companionSessionIdsRef.current,
        );
        // Wise 自己的 Codex / Cursor 落盘优先并入：它们被原生索引排除或仅有元数据，必须靠这里回侧栏。
        const wiseCodexMerged = mergeCodexRpcDiskSessions(
          claudeMerged,
          wiseCodexDisk.listingPath || mergePath,
          repositoryName,
          wiseCodexDisk.disk,
          getCachedExecutionEngineDefaultModel("codex-rpc") ?? "sonnet",
        );
        const wiseCursorMerged = mergeCursorDiskSessions(
          wiseCodexMerged,
          wiseCursorDisk.listingPath || mergePath,
          repositoryName,
          wiseCursorDisk.disk,
          getCachedExecutionEngineDefaultModel("cursor") ?? "sonnet",
        );
        const next = mergeNativeCliDiskSessionsForRepository(
          wiseCursorMerged,
          mergePath,
          repositoryName,
          nativeDiskByEngine,
        );
        migrations = collectDiskMergeTabIdMigrations(latest, next, mergePath);
        if (next === latest) return latest;
        applied = true;
        return next;
      });
      if (!applied) return;

      for (const migration of migrations) {
        memoryKeepSessionIdsRef.current.add(migration.toClaudeSessionId);
        memoryKeepSessionIdsRef.current.delete(migration.fromTabId);
        if (activeSessionIdRef.current === migration.fromTabId) {
          activeSessionIdRef.current = migration.toClaudeSessionId;
        }
      }
      for (const row of sessionsRef.current) {
        if (!repositoryPathsMatch(row.repositoryPath, mergePath)) continue;
        if (row.messages.length > 0 || row.id === activeSessionIdRef.current) {
          memoryKeepSessionIdsRef.current.add(row.id);
        }
      }
      for (const migration of migrations) {
        applySessionTabIdMigration(migration.fromTabId, migration.toClaudeSessionId);
      }
      // 磁盘索引合并后：冷启动残片（≤4 气泡且无落盘的 partial 标记）也要补全，
      // 不能只 hydrate 当前活动标签——否则侧栏点开前看不到今天的完整消息。
      const needingHydration = sessionsRef.current.filter(
        (row) =>
          repositoryPathsMatch(row.repositoryPath, mergePath) &&
          shouldRequestDiskTranscriptHydration(row, resolveSessionExecutionEngine(row)),
      );
      for (const row of needingHydration.sort((a, b) => getSessionUpdatedAt(b) - getSessionUpdatedAt(a)).slice(0, 16)) {
        requestDiskTranscriptHydration(row.id);
      }

      void (async () => {
        const resolved = await getCachedClaudeConfigModel(mergePath);
        if (!resolved || resolved === "sonnet") return;

        const idsNeedingConfigModel = new Set(
          disk.filter((d) => !d.modelHint?.trim()).map((d) => d.sessionId),
        );
        if (idsNeedingConfigModel.size === 0) return;

        setSessions((prev) => {
          const next = prev.map((s) => {
            if (!repositoryPathsMatch(s.repositoryPath, mergePath)) return s;
            const sid = s.claudeSessionId ?? s.id;
            if (!idsNeedingConfigModel.has(s.id) && !idsNeedingConfigModel.has(sid)) return s;
            return { ...s, model: resolved };
          });
          sessionsRef.current = next;
          return next;
        });
      })();
    });
  }, [
    applySessionTabIdMigration,
    getCachedClaudeConfigModel,
    mergeNativeCliDiskSessionsForRepository,
    requestDiskTranscriptHydration,
    setSessions,
  ]);

  useEffect(() => {
    if (!activeSessionId) return;
    // 切 tab 立即补全：勿等 requestIdleCallback（忙时会拖成空白闪一下）。
    requestDiskTranscriptHydration(activeSessionId);
    let cancelled = false;
    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;
      requestDiskTranscriptHydration(activeSessionId);
      runWhenIdle(() => {
        if (cancelled) return;
        scheduleBackgroundContextCompact(activeSessionId, { delayMs: 1200 });
      }, { timeoutMs: 900 });
    }, { timeoutMs: 0 });

    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [activeSessionId, sessionsStructureKey, requestDiskTranscriptHydration, scheduleBackgroundContextCompact]);

  const [transcriptSyncCache] = useState<DiskTranscriptReloadCache>(() => new WeakMap());
  // CLI resume 会继续写原生 rollout；不能只在空会话首次 hydrate 时读取。
  useEffect(() => {
    if (!tabsHydrated || !activeSessionId) return;
    let disposed = false;
    let syncing = false;
    const sync = async () => {
      if (disposed || syncing || document.visibilityState === "hidden") return;
      const session = sessionsRef.current.find((item) => item.id === activeSessionId);
      if (!session) return;
      const engine = resolveSessionExecutionEngine(session);
      if (engine !== "codex" && engine !== "codex-rpc") return;
      if (session.historyClearedAt && !session.claudeSessionId) return;
      // Wise 本地正在生成时由流式事件负责更新，避免磁盘快照覆盖未落盘 token。
      if (session.status === "running" || session.status === "connecting") return;
      syncing = true;
      try {
        // 索引与正文独立。复用全局扫盘冷却和上次已应用的版本，切回同仓不重扫。
        if (!wasDiskSessionIndexListedRecently(session.repositoryPath)) {
          void refreshDiskSessionsForRepository(session.repositoryPath, session.repositoryName).catch(() => {});
        }
        if (!diskHydrateInFlightRef.current.has(session.id)) {
          await reloadFullDiskTranscript(session.id, transcriptSyncCache);
        }
      } finally { syncing = false; }
    };
    const run = () => { void sync().catch(() => {}); };
    const cancelInitialSync = runAfterWorkspaceSwitch(run);
    const stopPolling = startAdaptiveInterval(run, 3_000, 30_000);
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      disposed = true;
      cancelInitialSync();
      stopPolling();
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [activeSessionId, tabsHydrated, refreshDiskSessionsForRepository, reloadFullDiskTranscript, resolveSessionExecutionEngine, transcriptSyncCache]);

  /** 窗口重新可见时，为仍为空且未成功补全的当前标签重试磁盘加载。 */
  useEffect(() => {
    if (typeof document === "undefined") return;
    const retryIfStuck = () => {
      if (document.visibilityState !== "visible") return;
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      requestDiskTranscriptHydration(sid);
    };
    document.addEventListener("visibilitychange", retryIfStuck);
    return () => document.removeEventListener("visibilitychange", retryIfStuck);
  }, [requestDiskTranscriptHydration]);

  /** tabs 恢复或内存回收后：为仍有磁盘 id 但 messages 为空的标签补全 transcript。 */
  useEffect(() => {
    if (!tabsHydrated) return;
    let cancelled = false;
    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;
      const candidates = sessionsRef.current.filter((session) =>
        shouldRequestDiskTranscriptHydration(session, resolveSessionExecutionEngine(session)),
      );
      for (const session of candidates.slice(0, 16)) {
        requestDiskTranscriptHydration(session.id);
      }
    }, { timeoutMs: 1400 });
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [tabsHydrated, sessionsStructureKey, requestDiskTranscriptHydration, resolveSessionExecutionEngine]);

  useEffect(() => {
    if (companionSessionIds.length === 0) return;
    let cancelled = false;
    const idleCleanups: Array<() => void> = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    const companionDiskTailLines = resolveCompanionDiskTranscriptTailLines(companionSessionIds.length);

    for (const [index, cid] of companionSessionIds.entries()) {
      const timer = setTimeout(() => {
        if (cancelled) return;
        const s = sessionsRef.current.find((x) => x.id === cid);
        if (!s) return;
        const engine = resolveSessionExecutionEngine(s);
        if (!shouldRequestDiskTranscriptHydration(s, engine)) return;
        idleCleanups.push(
          runWhenIdle(() => {
            if (cancelled) return;
            requestDiskTranscriptHydration(cid, companionDiskTailLines);
          }, { timeoutMs: 3000 }),
        );
      }, resolveCompanionDiskLoadStaggerMs(index));
      timers.push(timer);
    }

    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
      for (const cleanup of idleCleanups) cleanup();
    };
  }, [companionSessionIdsJoinKey, requestDiskTranscriptHydration, companionSessionIds, resolveSessionExecutionEngine]);

  /** 非活动/非多屏伴生标签：丢弃正文，仅保留元数据；切回时再从磁盘懒加载（running 与无磁盘 id 的纯本地草稿保留） */
  useEffect(() => {
    if (!tabsHydrated) return;
    return runAfterWorkspaceSwitch(() => {
      if (activeSessionIdRef.current !== activeSessionId) return;
      const keep = new Set<string>();
      if (activeSessionId) keep.add(activeSessionId);
      for (const cid of companionSessionIds) keep.add(cid);
      const recentWarm = new Set(recentActiveSessionIdsRef.current);
      setSessions((prev) => {
        const displayed = collectDisplayedWorkspaceSessionIds(prev);
        let changed = false;
        const next = prev.map((s) => {
          if (keep.has(s.id) || displayed.has(s.id)) {
            if (s.transcriptMemoryUnlimited && keep.has(s.id)) return s;
            const perSessionMax =
              s.id === activeSessionId
                ? IN_MEMORY_SESSION_MESSAGES_MAX
                : keep.has(s.id)
                  ? companionMemoryLimits.companionMax
                  : IN_MEMORY_DISPLAYED_SESSION_MESSAGES_MAX;
            if (s.transcriptMemoryUnlimited) {
              changed = true;
              return downgradeUnlimitedTranscriptSession(s, perSessionMax);
            }
            if (s.messages.length <= perSessionMax) return s;
            changed = true;
            return {
              ...s,
              diskPreview: retainSessionListPreviewOnMessageDrop(s),
              messages: capSessionMessagesForMemory(s.messages, perSessionMax),
              diskTranscriptPartial: true,
              transcriptMemoryUnlimited: false,
            };
          }
          // 最近切过的会话：保留热缓存正文，切回立即可见（Cursor 式切 tab）。
          if (recentWarm.has(s.id)) {
            if (s.transcriptMemoryUnlimited) {
              changed = true;
              return downgradeUnlimitedTranscriptSession(s, IN_MEMORY_RECENT_SESSION_MESSAGES_MAX);
            }
            if (s.messages.length <= IN_MEMORY_RECENT_SESSION_MESSAGES_MAX) return s;
            changed = true;
            return {
              ...s,
              messages: capSessionMessagesForMemory(s.messages, IN_MEMORY_RECENT_SESSION_MESSAGES_MAX),
              diskTranscriptPartial: true,
              diskPreview: retainSessionListPreviewOnMessageDrop(s),
            };
          }
          if (isTerminalWorkerWiseTab(s)) return s;
          // `/执行环境:` worker 与 `@引擎` 标签级 executionEngine：切走时勿清空正文。
          if (sessionShouldRetainMessagesWhenInactive(s)) {
            if (s.messages.length <= IN_MEMORY_SESSION_MESSAGES_MAX) return s;
            changed = true;
            return {
              ...s,
              messages: capSessionMessagesForMemory(s.messages),
              diskTranscriptPartial: true,
              diskPreview: retainSessionListPreviewOnMessageDrop(s),
            };
          }
          if (s.status === "running" || s.status === "connecting") {
            if (s.messages.length <= IN_MEMORY_SESSION_MESSAGES_MAX) return s;
            changed = true;
            return {
              ...s,
              diskPreview: retainSessionListPreviewOnMessageDrop(s),
              messages: capSessionMessagesForMemory(s.messages),
              diskTranscriptPartial: true,
            };
          }
          const engine = resolveSessionExecutionEngine(s);
          const canReloadFromDisk = sessionMessagesSafeToDropForDiskReload(s, engine);
          // tab id 不等于 jsonl 已落盘：Codex 等若尚无 diskTranscriptPartial / claudeSessionId，
          // 清空内存会导致重开空白且无法 hydrate。
          if (!canReloadFromDisk) return s;
          if (s.messages.length === 0) return s;
          changed = true;
          diskLoadDoneRef.current.delete(s.id);
          return {
            ...s,
            // 丢弃正文前锁住侧栏标题，避免未选中项回落「新会话」或与真实话题脱节。
            diskPreview: retainSessionListPreviewOnMessageDrop(s),
            // 锁住排序活跃时间，避免切会话清空 messages 后「新会话」短暂插到前面再跳回。
            createdAt: bumpSessionCreatedAtForSortActivity(s),
            messages: [],
            diskTranscriptPartial: true,
            transcriptMemoryUnlimited: false,
          };
        });
        return changed ? next : prev;
      });
    });
  }, [companionMemoryLimits.companionMax, tabsHydrated, activeSessionId, companionSessionIdsJoinKey, setSessions]);

  /** 周期性收紧全局消息预算（避免流式/多标签在 cap 之外缓慢涨内存） */
  useEffect(() => {
    if (!tabsHydrated) return;
    let cancelIdle: (() => void) | null = null;
    let timer: number | null = null;

    const runMemoryCapPass = () => {
      const hidden = typeof document !== "undefined" && document.visibilityState !== "visible";
      if (cancelIdle) cancelIdle();
      cancelIdle = runWhenIdle(() => {
        pruneLiveSessionSidecars(sessionsRef.current);
        setSessions((prev) => {
          const viewed = new Set(companionSessionIdsRef.current);
          if (activeSessionIdRef.current) viewed.add(activeSessionIdRef.current);
          const downgraded = downgradeUnlimitedTranscriptsOutside(prev, viewed);
          const capped = applySessionsMemoryCap(downgraded, {
            keepSessionIds: buildMemoryKeepSessionIds(prev),
            globalMessagesBudget: companionMemoryLimits.globalBudget,
            ...(hidden
              ? {
                  globalMessagesBudget: Math.max(
                    48,
                    Math.floor(companionMemoryLimits.globalBudget * 0.6),
                  ),
                  perSessionMax: Math.max(32, Math.floor(IN_MEMORY_SESSION_MESSAGES_MAX * 0.75)),
                }
              : {}),
          });
          return capped;
        });
      }, { timeoutMs: hidden ? 1200 : 4000 });
    };

    const scheduleTimer = () => {
      if (timer != null) window.clearInterval(timer);
      const memCapPrimaryMs = 45_000;
      const memCapHiddenMs = 90_000;
      const memCapVisibleMs = isCurrentPrimaryMainWorkspaceWindowSync() ? memCapPrimaryMs : memCapHiddenMs;
      timer = window.setInterval(
        runMemoryCapPass,
        readVisiblePollIntervalMs(memCapVisibleMs, memCapHiddenMs * 2),
      );
    };

    scheduleTimer();
    const onVisibilityChange = () => {
      scheduleTimer();
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        runMemoryCapPass();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      if (timer != null) window.clearInterval(timer);
      if (cancelIdle) cancelIdle();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [buildMemoryKeepSessionIds, companionMemoryLimits.globalBudget, pruneLiveSessionSidecars, setSessions, tabsHydrated]);

  /** 长驻 streaming 子进程：空闲 TTL + 全局活进程上限自动回收（各主工作区窗口回收各自持有的进程）。 */
  useEffect(() => {
    if (!tabsHydrated) return;

    let cancelled = false;
    let timer: number | null = null;
    let cancelIdle: (() => void) | null = null;
    let scanIntervalMs = DEFAULT_STREAMING_PROCESS_RECLAIM_SCAN_INTERVAL_MS;
    let reclaimEnabled = true;

    const runReclaimPass = (reserveSlotForSpawn = false) => {
      if (cancelled || !reclaimEnabled) return;
      if (cancelIdle) cancelIdle();
      cancelIdle = runWhenIdle(() => {
        if (cancelled || !reclaimEnabled) return;
        void applyStreamingProcessReclaim({
          reserveSlotForSpawn,
          streamingProcessByTab: streamingProcessByTabRef.current,
          activityByTab: streamingProcessActivityByTabRef.current,
          sessions: sessionsRef.current.map((s) => ({ id: s.id, status: s.status })),
          getPendingCount: (tabId) => notificationHub.getBlockingControlPendingCount(tabId),
          detachSessionStream: (tabId) => {
            streamingSessionStreamDetachByTabRef.current.get(tabId)?.();
            streamingSessionStreamDetachByTabRef.current.delete(tabId);
          },
        });
      }, { timeoutMs: 2_000 });
    };

    const scheduleTimer = (intervalMs: number) => {
      if (timer != null) window.clearInterval(timer);
      timer = null;
      if (!reclaimEnabled || cancelled) return;
      const visibleMs = intervalMs;
      timer = window.setInterval(
        () => runReclaimPass(false),
        readVisiblePollIntervalMs(visibleMs, intervalMs * 3),
      );
    };

    void loadStreamingProcessReclaimConfig().then((config) => {
      if (cancelled) return;
      scanIntervalMs = config.scanIntervalMs;
      reclaimEnabled = config.enabled;
      if (!reclaimEnabled) return;
      scheduleTimer(scanIntervalMs);
      runReclaimPass(false);
    });

    const onVisibilityChange = () => {
      if (!reclaimEnabled) return;
      scheduleTimer(scanIntervalMs);
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        runReclaimPass(false);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (timer != null) window.clearInterval(timer);
      if (cancelIdle) cancelIdle();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [tabsHydrated]);

  /** 切到某标签时刷新其活进程活动时间，避免误回收当前会话。 */
  useEffect(() => {
    const tabId = activeSessionId?.trim();
    if (!tabId) return;
    if (!streamingProcessByTabRef.current.has(tabId)) return;
    touchStreamingProcessActivity(streamingProcessActivityByTabRef.current, tabId);
  }, [activeSessionId]);

  /** 主会话 / 员工 / 团队等全部标签：定期与 Claude Code 宿主注册表对齐执行态（不限于当前活动标签）。 */
  useEffect(() => {
    let cancelled = false;
    let cancelIdle: (() => void) | null = null;
    let refreshInFlight: Promise<void> | null = null;
    const unsubscribeSnapshot = subscribeSystemResourceSnapshot(() => {
      /* store drives its own poll; this subscription keeps the singleton alive */
    });

    const tick = (): Promise<void> => {
      if (refreshInFlight) return refreshInFlight;
      refreshInFlight = (async () => {
        try {
          const list = await listRunningClaudeSessions();
          if (cancelled) return;
          const claudeProcesses = [...getSystemResourceClaudeProcesses()];
          hydrateStreamingProcessRegistryFromHost(
            sessionsRef.current,
            claudeProcesses,
            streamingProcessByTabRef.current,
            defaultConnectionKindRef.current,
            streamingProcessActivityByTabRef.current,
          );
          const knownIds = new Set(
            list.map((item) => item.session_id.trim()).filter((id) => id.length > 0),
          );
          const runningIds = new Set(
            list
              .filter((item) => item.status === "running")
              .map((item) => item.session_id.trim())
              .filter((id) => id.length > 0),
          );
          publishRunningClaudeSessionIds(runningIds);
          pruneClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, runningIds);
          startTransition(() => {
            setSessions((prev) => {
              const next = reconcileSessionStatusesWithRunningRegistry(
                prev,
                runningIds,
                registryBootstrapDeadlineByClaudeSidRef.current,
                knownIds,
              );
              return next === prev ? prev : next;
            });
          });
        } catch {
          /* 与流式事件并存：拉取失败则保持当前 UI */
        }
      })().finally(() => {
        refreshInFlight = null;
      });
      return refreshInFlight;
    };

    const runTick = () => {
      if (cancelIdle) cancelIdle();
      cancelIdle = runWhenIdle(() => {
        if (!cancelled) void tick();
      }, { timeoutMs: 2500 });
    };

    runTick();
    const regPrimaryMs = 15_000;
    const regHiddenMs = 45_000;
    const regVisibleMs = isCurrentPrimaryMainWorkspaceWindowSync() ? regPrimaryMs : regHiddenMs;
    const stopPoll = startAdaptiveInterval(tick, regVisibleMs, regHiddenMs * 2);

    return () => {
      cancelled = true;
      stopPoll();
      if (cancelIdle) cancelIdle();
      unsubscribeSnapshot();
    };
  }, []);

  const updateSessionModel = useCallback(
    (sessionId: string, model: string, opts?: { persistDefault?: boolean }) => {
      const trimmed = model.trim();
      const session = sessionsRef.current.find((item) => item.id === sessionId);
      if (trimmed && session && opts?.persistDefault !== false) {
        void saveExecutionEngineDefaultModel(
          resolveSessionExecutionEngine(session),
          trimmed,
        ).catch(() => undefined);
      }
      setSessions((prev) => {
        let changed = false;
        const next = prev.map((s) => {
          if (s.id !== sessionId) return s;
          if ((s.model?.trim() || "") === trimmed) return s;
          changed = true;
          return { ...s, model: trimmed };
        });
        return changed ? next : prev;
      });
    },
    [resolveSessionExecutionEngine],
  );

  const updateSessionConnectionKind = useCallback(
    async (sessionId: string, kind: ClaudeSessionConnectionKind) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;

      const next = normalizeClaudeConnectionKind(kind);
      if (
        resolveSessionConnectionKind(session.connectionKind, defaultConnectionKindRef.current) ===
        next
      ) {
        return;
      }

      if (session.status === "running" || session.status === "connecting") {
        message.warning("会话运行中，请先点击「结束」后再切换连接方式。");
        return;
      }

      const claudeSid =
        session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(sessionId)?.trim() ?? null;
      if (claudeSid) {
        await closeStreamingSession(claudeSid).catch(() => {
          /* 进程可能已退出 */
        });
      }
      deleteStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        sessionId,
      );
      detachClaudeInvocationsForSessionKey(sessionId);

      const globalDefault = defaultConnectionKindRef.current;

      setSessions((prev) => {
        const nextSessions = prev.map((s) =>
          s.id === sessionId ? applyTabConnectionKindOverride(s, next, globalDefault) : s,
        );
        sessionsRef.current = nextSessions;
        return nextSessions;
      });
    },
    [detachClaudeInvocationsForSessionKey],
  );

  /**
   * Per-session ultracode 切换 setter。
   * - `next === null`：清除 override（回到 follow global）；
   * - `next === boolean`：显式覆盖（per-session false beats global true）。
   *
   * 与 `updateSessionConnectionKind` 的差异：ultracode 不影响流式子进程句柄/磁盘会话 id，
   * 因此无需 close streaming session；仅修改 store，下次 spawn 读新值。
   */
  const updateSessionUltracodeOverride = useCallback(
    (sessionId: string, next: boolean | null) => {
      setSessions((prev) => {
        let changed = false;
        const nextSessions = prev.map((s) => {
          if (s.id !== sessionId) return s;
          const updated = applyTabUltracodeOverride(s, next);
          if (updated === s) return s;
          changed = true;
          return updated;
        });
        if (!changed) return prev;
        sessionsRef.current = nextSessions;
        return nextSessions;
      });
    },
    [],
  );

  const updateSessionCodexReasoningEffort = useCallback((sessionId: string, effort: string) => {
    const next = normalizeCodexReasoningEffort(effort);
    setCodexRpcReasoningEffort(sessionId, next);
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (session) {
      void saveExecutionEngineDefaultReasoning(
        resolveSessionExecutionEngine(session),
        next,
      ).catch(() => undefined);
    }
    setSessions((prev) => {
      let changed = false;
      const nextSessions = prev.map((s) => {
        if (s.id !== sessionId) return s;
        if ((s.codexReasoningEffort ?? "") === next) return s;
        changed = true;
        return { ...s, codexReasoningEffort: next };
      });
      if (!changed) return prev;
      sessionsRef.current = nextSessions;
      return nextSessions;
    });
  }, [resolveSessionExecutionEngine]);

  const updateSessionClaudeReasoningEffort = useCallback((sessionId: string, effort: string) => {
    const next = normalizeClaudeReasoningEffort(effort);
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (session) {
      void saveExecutionEngineDefaultReasoning(
        resolveSessionExecutionEngine(session),
        next,
      ).catch(() => undefined);
    }
    setSessions((prev) => {
      let changed = false;
      const nextSessions = prev.map((s) => {
        if (s.id !== sessionId) return s;
        if ((s.claudeReasoningEffort ?? "") === next) return s;
        changed = true;
        return { ...s, claudeReasoningEffort: next };
      });
      if (!changed) return prev;
      sessionsRef.current = nextSessions;
      return nextSessions;
    });
  }, [resolveSessionExecutionEngine]);

  /**
   * Composer 切换执行环境：写入标签级 `executionEngine`，使当前会话下一回合立即生效
   *（不再只改仓库默认、必须新建会话才吃到）。引擎族变化时结束旧子进程并清空 resume id。
   */
  const updateSessionExecutionEngine = useCallback(
    async (
      sessionId: string,
      engine: SessionExecutionEngine,
      opts?: { previousEngine?: SessionExecutionEngine },
    ) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;

      const nextEngine = normalizeSessionExecutionEngine(engine);
      const prevEngine = opts?.previousEngine
        ? normalizeSessionExecutionEngine(opts.previousEngine)
        : resolveSessionExecutionEngine(session);
      if (prevEngine === nextEngine && session.executionEngine === nextEngine) {
        return;
      }

      if (session.status === "running" || session.status === "connecting") {
        message.warning("会话运行中，请先点击「结束」后再切换执行环境。");
        return;
      }

      const claudeSid =
        session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(sessionId)?.trim() ?? null;

      // 跨模型域切换前，若旧环境尚未保存过默认模型且当前会话已有有效模型，补记一次，
      // 避免切走再切回时丢失旧环境刚才使用的模型（已有记录则不覆盖，以最后一次显式选择为准）。
      const modelDomainChanged = engineModelDomain(prevEngine) !== engineModelDomain(nextEngine);
      const prevSessionModel = session.model?.trim() || "";
      const needsHydration =
        !executionEngineModelDefaultsLoaded() || !executionEngineReasoningDefaultsLoaded();
      if (
        modelDomainChanged &&
        prevSessionModel &&
        !needsHydration &&
        !getCachedExecutionEngineDefaultModel(prevEngine)
      ) {
        void saveExecutionEngineDefaultModel(prevEngine, prevSessionModel).catch(() => undefined);
      }

      // 先用同步本地缓存立即原子写入 executionEngine + model + reasoning，
      // 避免 await 读盘期间 onUpdateRepositoryExecutionEngine / pane override 先触发渲染，
      // 把旧环境的 session.model 带进新环境。
      const nextConnectionKind: ClaudeSessionConnectionKind =
        nextEngine === "claude" ? "streaming" : "oneshot";
      const globalDefault = defaultConnectionKindRef.current;

      const applyResolvedDefaults = (expectedPreModel?: string): string => {
        const nextModel = resolveEngineSwitchComposerModel(nextEngine, session.model, prevEngine);
        const reasoning = resolveNewSessionComposerReasoning(nextEngine);
        if (reasoning.codexReasoningEffort) {
          setCodexRpcReasoningEffort(sessionId, reasoning.codexReasoningEffort);
        }
        const resolvedModelValue = nextModel.trim()
          ? nextModel.trim()
          : modelDomainChanged
            ? ""
            : undefined;
        setSessions((prev) => {
          let changed = false;
          const nextSessions = prev.map((s) => {
            if (s.id !== sessionId) return s;
            if (expectedPreModel !== undefined) {
              if (s.executionEngine !== nextEngine) return s;
              if ((s.model?.trim() || "") !== expectedPreModel) return s;
              const nextModelField =
                resolvedModelValue !== undefined ? resolvedModelValue : (s.model?.trim() || "");
              if (
                nextModelField === (s.model?.trim() || "") &&
                (reasoning.codexReasoningEffort ?? s.codexReasoningEffort) === s.codexReasoningEffort &&
                (reasoning.claudeReasoningEffort ?? s.claudeReasoningEffort) === s.claudeReasoningEffort
              ) {
                return s;
              }
              changed = true;
              return {
                ...s,
                model: nextModelField,
                ...reasoning,
              };
            }
            changed = true;
            const withEngine: ClaudeSession = {
              ...s,
              executionEngine: nextEngine,
              claudeSessionId: null,
              ...(resolvedModelValue !== undefined ? { model: resolvedModelValue } : {}),
              ...reasoning,
            };
            return applyTabConnectionKindOverride(withEngine, nextConnectionKind, globalDefault);
          });
          if (!changed) return prev;
          sessionsRef.current = nextSessions;
          return nextSessions;
        });
        return resolvedModelValue ?? prevSessionModel;
      };

      const initialAppliedModel = applyResolvedDefaults();
      deleteStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        sessionId,
      );
      sessionIdMapRef.current.delete(sessionId);
      detachClaudeInvocationsForSessionKey(sessionId);

      // 若已保存的环境默认模型/推理强度尚未从磁盘 hydrate，加载后在未发生后续改动时补齐。
      if (needsHydration) {
        await Promise.all([loadExecutionEngineModelDefaults(), loadExecutionEngineReasoningDefaults()]);
        if (
          modelDomainChanged &&
          prevSessionModel &&
          !getCachedExecutionEngineDefaultModel(prevEngine)
        ) {
          void saveExecutionEngineDefaultModel(prevEngine, prevSessionModel).catch(() => undefined);
        }
        applyResolvedDefaults(initialAppliedModel);
      }

      if (claudeSid) {
        await closeStreamingSession(claudeSid).catch(() => {
          /* 进程可能已退出 */
        });
      }
    },
    [detachClaudeInvocationsForSessionKey, resolveSessionExecutionEngine],
  );

  // Create a session without executing Claude (idle state); model from Claude Code settings.json
  const createSession = useCallback<UseClaudeSessionsReturn["createSession"]>(
    async (repositoryPath, repositoryName, opts) => {
      const id = generateId();
      // 仅显式传入 initialModel 的调用（多窗格继承等）保留调用方语义。
      // 普通新会话采用仓库/全局默认执行环境，以及用户为该环境保存过的模型。
      const stubSession: ClaudeSession = {
        id: "",
        claudeSessionId: null,
        repositoryPath: normalizeRepositoryPathKey(repositoryPath) || repositoryPath.trim(),
        repositoryName,
        model: "",
        status: "idle",
        messages: [],
        createdAt: 0,
        pendingPrompt: "",
      };
      const creationEngine =
        opts?.initialExecutionEngine ??
        resolveVisibleNewSessionEngine(resolveSessionExecutionEngine(stubSession));
      await Promise.all([
        opts?.initialModel?.trim() ? undefined : loadExecutionEngineModelDefaults(),
        loadExecutionEngineReasoningDefaults(),
      ]);
      const savedDefaultModel = opts?.initialModel?.trim()
        ? null
        : getCachedExecutionEngineDefaultModel(creationEngine);
      const active = sessionsRef.current.find((item) => item.id === activeSessionIdRef.current);
      const inheritFromActive =
        active && resolveSessionExecutionEngine(active) === creationEngine ? active : null;
      const inheritModel = (() => {
        if (opts?.initialModel?.trim()) return null;
        return inheritFromActive?.model?.trim() || null;
      })();
      const resolvedModel =
        opts?.initialModel?.trim() ||
        resolveNewSessionComposerModel(creationEngine, inheritModel);
      if (!savedDefaultModel && inheritModel && inheritModel === resolvedModel) {
        void saveExecutionEngineDefaultModel(creationEngine, inheritModel).catch(() => undefined);
      }
      const reasoning = resolveNewSessionComposerReasoning(creationEngine, inheritFromActive);
      if (reasoning.codexReasoningEffort) {
        setCodexRpcReasoningEffort(id, reasoning.codexReasoningEffort);
      }
      const newSession: ClaudeSession = {
        id,
        claudeSessionId: null,
        repositoryPath: normalizeRepositoryPathKey(repositoryPath) || repositoryPath.trim(),
        repositoryName,
        model: resolvedModel,
        status: "idle",
        messages: [],
        createdAt: Date.now(),
        pendingPrompt: "",
        ...(opts?.connectionKind ? { connectionKind: opts.connectionKind } : {}),
        executionEngine: creationEngine,
        ...reasoning,
        ...(opts?.requirementId ? { requirementId: opts.requirementId } : {}),
        ...(opts?.isSide || opts?.groupExecution ? { isSide: true } : {}),
        ...(opts?.groupExecution ? { groupExecution: opts.groupExecution } : {}),
        ...(opts?.multiRepoWorkspaceId?.trim()
          ? { multiRepoWorkspaceId: opts.multiRepoWorkspaceId.trim() }
          : {}),
      };

      // 先迁移草稿，再发布新标签，避免新输入框早于草稿写入挂载。
      if (!opts?.skipActivate && opts?.onBeforeActivate && opts.shouldActivate?.() !== false) {
        await opts.onBeforeActivate(id);
      }
      const activate = !opts?.skipActivate && opts?.shouldActivate?.() !== false;
      // setSessions 同步维护 ref 和 live store；提前单写 ref 会让 updater 误判标签已发布。
      setSessions((prev) => prev.some((session) => session.id === id) ? prev : [...prev, newSession]);
      if (activate) {
        requestComposerRefocus(id);
        if (opts?.immediateActivate) setActiveSessionId(id);
        else startTransition(() => setActiveSessionId(id));
      }
      // 多屏保留窗格模型时传入 initialModel，跳过异步读取全局档案/仓库默认模型，避免覆盖。
      if (!opts?.initialModel?.trim() && !savedDefaultModel && !inheritModel) {
        void (async () => {
          try {
            const engine = creationEngine;
            // Codex 标签页不继承 Claude 侧默认模型（避免 MiniMax-M3 等泄漏到 codex provider）；
            // 仅应用「模型切换 → Codex」档案模型，缺省时由 codex 使用 config.toml 默认模型。
            if (engine === "codex" || engine === "codex-rpc") {
              const codexProfileModel = resolveCodexProfileModelFromStore(
                getCachedModelProfileStore(),
              );
              if (!codexProfileModel?.trim()) return;
              setSessions((prev) => {
                const next = prev.map((s) => (s.id === id ? { ...s, model: codexProfileModel } : s));
                sessionsRef.current = next;
                return next;
              });
              return;
            }
            if (engine !== "claude") return;
            const profileModel = resolveClaudeExecModelId({ store: getCachedModelProfileStore() });
            const configModel = profileModel ?? (await getCachedClaudeConfigModel(repositoryPath));
            if (!configModel?.trim()) return;
            setSessions((prev) => {
              const next = prev.map((s) => (s.id === id ? { ...s, model: configModel } : s));
              sessionsRef.current = next;
              return next;
            });
          } catch {
            /* keep default */
          }
        })();
      }

      // 新创建会话同步落盘 localStorage，弥补 debounce 取消 + beforeunload 不可靠的双重缺口。
      // skipActivate（伴生窗格）不得改写备份里的 activeSessionId，否则刷新会落到空壳新标签。
      // 水合完成前禁止写备份，避免把不完整的空壳快照带入水合合并并不断累积「新会话」。
      if (tabsHydratedRef.current) {
        writeLocalTabsBackupRaw(
          JSON.stringify(
            buildPersistedTabsState(
              activate ? id : (activeSessionIdRef.current ?? id),
              sessionsRef.current,
            ),
          ),
        );
      }

      return id;
    },
    [getCachedClaudeConfigModel, resolveSessionExecutionEngine, setSessions],
  );

  const ensureWorkflowRunId = useCallback(async (session: ClaudeSession): Promise<string | null> => {
    const existing = workflowRunBySessionRef.current.get(session.id);
    if (existing) return existing;
    const facade = getWorkflowFacade();
    const created = await facade.createRun({
      sessionId: session.id,
      repositoryPath: session.repositoryPath,
      taskSnapshotId: "live-session",
      startStage: "implement",
    });
    if (!created.ok) return null;
    const workflowRunId = created.data.workflowRunId;
    workflowRunBySessionRef.current.set(session.id, workflowRunId);
    persistWorkflowBindings(workflowRunBySessionRef.current);
    return workflowRunId;
  }, []);

  // 首条：`executeClaudeCode`；同一会话后续：`resumeClaudeCode`（均 oneshot，多会话并行；`startedRef` 永久挡住会导致「完成后无法再发」）
  const {
    executeSession,
    executeTerminalSession,
    sendMessageToSession,
    sendMessage,
    closeSession,
    cancelSession,
  } = useMemo(
    () =>
      createSessionActionHandlers({
        sessionsRef,
        executionTeardownByTabRef,
        dispatchAbortByTabRef,
        sessionIdMapRef,
        executeSessionRetryCountRef,
        recentExecutePromptBySessionRef,
        streamingProcessByTabRef,
        streamingProcessActivityByTabRef,
        streamingTargetIdRef,
        streamTurnSeqRef,
        lastUserSendNonceRef,
        assistantStreamTextByTabRef,
        expectedTurnNonceByTabIdRef,
        registryBootstrapDeadlineByClaudeSidRef,
        claudeInvocationInflightRef,
        pendingTurnFailoverRef,
        attemptTurnFailoverAndRetryRef,
        claudeSessionsOptionsRef,
        streamingSessionStreamDetachByTabRef,
        diskLoadDoneRef,
        diskTailLinesBySessionRef,
        workflowRunBySessionRef,
        deferredBackgroundCompactRef,
        activeSessionId,
        setActiveSessionId,
        setSessions,
        commitSessions,
        clearStreamStallTimer,
        scheduleStreamStallTimer,
        resolveSessionExecutionEngine,
        runClaudeTurnWithContextGuard,
        cancelHostExecutionForTab,
        detachClaudeInvocationsForSessionKey,
        purgeStreamSidecarsForSession,
      }),
    [
      activeSessionId,
      cancelHostExecutionForTab,
      clearStreamStallTimer,
      commitSessions,
      detachClaudeInvocationsForSessionKey,
      purgeStreamSidecarsForSession,
      resolveSessionExecutionEngine,
      runClaudeTurnWithContextGuard,
      scheduleStreamStallTimer,
      setSessions,
    ],
  );

  const reconnectClaudeSessionAfterModelSwitch = useCallback(
    async (input: {
      sessionId: string;
      effectiveModel?: string | null;
      appliedProfileId?: string | null;
    }) => {
      if (modelSwitchReconnectInFlightRef.current) return;

      const tabId = input.sessionId.trim();
      if (!tabId) return;

      const session = sessionsRef.current.find((s) => s.id === tabId);
      if (!session) return;
      if (resolveSessionExecutionEngine(session) !== "claude") return;

      const claudeSid =
        session.claudeSessionId?.trim() ??
        sessionIdMapRef.current.get(tabId)?.trim() ??
        null;

      const dedupeKey = `${tabId}:${input.appliedProfileId?.trim() || ""}:${input.effectiveModel?.trim() || ""}`;
      const now = Date.now();
      if (
        lastModelSwitchReconnectKeyRef.current === dedupeKey &&
        now - lastModelSwitchReconnectAtRef.current < 2500
      ) {
        return;
      }

      const pendingCtx = pendingTurnFailoverRef.current;
      const pendingTurnPrompt =
        pendingCtx?.tabSessionId === tabId ? pendingCtx.prompt : null;
      const hasInflightInvocation = [...claudeInvocationInflightRef.current.values()].some(
        (meta) => meta.tabId === tabId,
      );
      const plan = buildClaudeModelSwitchReconnectPlan({
        session,
        effectiveModel: input.effectiveModel,
        pendingTurnPrompt,
        hasStreamingProcess: streamingProcessByTabRef.current.has(tabId),
        hasInflightInvocation,
        isTerminalWorker: isTerminalWorkerWiseTab(session),
        isFailoverInProgress: Boolean(
          pendingCtx?.tabSessionId === tabId && pendingCtx.autoFailoverEnabled,
        ),
      });

      if (!plan.shouldTeardownHost && !plan.updateModel && !plan.notifyMessage) {
        return;
      }

      modelSwitchReconnectInFlightRef.current = true;
      lastModelSwitchReconnectKeyRef.current = dedupeKey;
      lastModelSwitchReconnectAtRef.current = now;

      try {
        if (plan.updateModel) {
          updateSessionModel(tabId, plan.updateModel);
        }

        if (plan.shouldTeardownHost) {
          if (claudeSid) {
            await cancelHostExecutionForTab(tabId, claudeSid).catch(() => undefined);
            await closeStreamingSession(claudeSid).catch(() => undefined);
          }
          deleteStreamingProcessEntry(
            streamingProcessByTabRef.current,
            streamingProcessActivityByTabRef.current,
            tabId,
          );
          purgeStreamSidecarsForSession(tabId, session.claudeSessionId);
          clearStreamStallTimer(tabId);
          if (pendingCtx?.tabSessionId === tabId) {
            pendingTurnFailoverRef.current = null;
          }
        }

        const refreshed = sessionsRef.current.find((s) => s.id === tabId) ?? session;
        const nextStatus =
          plan.shouldAutoResume || refreshed.status === "running" || refreshed.status === "connecting"
            ? ("idle" as const)
            : refreshed.status;

        if (plan.notifyMessage) {
          commitSessions((prev) =>
            appendSystemMessageBySessionId(
              prev.map((s) => (s.id === tabId ? { ...s, status: nextStatus } : s)),
              tabId,
              plan.notifyMessage!,
            ),
          );
        } else if (nextStatus !== refreshed.status) {
          commitSessions((prev) =>
            prev.map((s) => (s.id === tabId ? { ...s, status: nextStatus } : s)),
          );
        }

        if (plan.shouldAutoResume && plan.resumePrompt) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, 0);
          });
          if (activeSessionIdRef.current !== tabId) return;
          executeSession(tabId, plan.resumePrompt, { replaceLastUserBubble: true });
        }
      } finally {
        modelSwitchReconnectInFlightRef.current = false;
      }
    },
    [
      cancelHostExecutionForTab,
      clearStreamStallTimer,
      commitSessions,
      executeSession,
      purgeStreamSidecarsForSession,
      resolveSessionExecutionEngine,
      updateSessionModel,
    ],
  );

  useEffect(() => {
    let queued: ClaudeUserSettingsChangedDetail | null = null;
    let timer: number | null = null;

    const flush = () => {
      timer = null;
      const detail = queued;
      queued = null;
      if (!detail?.sessionReconnect || detail.optimistic || detail.skipComposerPickerRefresh) {
        return;
      }
      if (detail.engine !== "claude" && detail.engine !== "opencode") return;

      if (detail.engine === "claude") {
        claudeConfigModelByRepoPathRef.current.clear();
      }

      const effectiveModel = detail.effectiveModel?.trim() || null;
      if (effectiveModel) {
        commitSessions((prev) =>
          prev.map((s) => {
            if (!isTerminalWorkerWiseTab(s) && s.id !== activeSessionIdRef.current) return s;
            if ((s.model?.trim() || "") === effectiveModel) return s;
            return { ...s, model: effectiveModel };
          }),
        );
      }

      if (detail.engine !== "claude") return;

      const targetTabIds = new Set<string>();
      const activeTabId = activeSessionIdRef.current?.trim();
      if (activeTabId) targetTabIds.add(activeTabId);
      for (const session of sessionsRef.current) {
        if (!isTerminalWorkerWiseTab(session)) continue;
        if (session.status === "running" || session.status === "connecting") {
          targetTabIds.add(session.id);
        }
      }

      for (const tabId of targetTabIds) {
        void reconnectClaudeSessionAfterModelSwitch({
          sessionId: tabId,
          effectiveModel: detail.effectiveModel,
          appliedProfileId: detail.appliedProfileId,
        });
      }
    };

    const onModelProfileApplied = (event: Event) => {
      const detail = (event as CustomEvent<ClaudeUserSettingsChangedDetail>).detail;
      if (!detail?.sessionReconnect || detail.optimistic || detail.skipComposerPickerRefresh) {
        return;
      }
      queued = detail;
      if (timer != null) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(flush, 0);
    };

    window.addEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onModelProfileApplied);
    return () => {
      window.removeEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onModelProfileApplied);
      if (timer != null) {
        window.clearTimeout(timer);
      }
    };
  }, [commitSessions, reconnectClaudeSessionAfterModelSwitch]);

  const ensureSessionForMonitorDrawer = useCallback(
    async (input: {
      sessionId: string;
      repositoryPath?: string;
      repositoryDisplayName?: string;
      taskLabel?: string;
    }): Promise<ClaudeSession | null> => {
      const workerKey = input.sessionId.trim();
      if (!workerKey) return null;

      const findWorker = () =>
        findSessionForMonitorDrawerResume(sessionsRef.current, {
          sessionId: workerKey,
          repositoryPath: input.repositoryPath,
          taskLabel: input.taskLabel,
          sessionIdMap: sessionIdMapRef.current,
        });

      let hit = findWorker();
      if (hit) return hit;

      const repoPath = input.repositoryPath?.trim();
      if (!repoPath) return null;

      const repoName =
        input.repositoryDisplayName?.trim() ||
        sessionsRef.current.find((s) => s.id === workerKey)?.repositoryName ||
        repoPath;
      await refreshDiskSessionsForRepository(repoPath, repoName);
      hit = findWorker();
      if (hit) return hit;

      try {
        const tabs = await loadSessionTabsState();
        const tabHit = tabs?.sessions.find(
          (s) => s.id === workerKey || s.claudeSessionId?.trim() === workerKey,
        );
        if (tabHit) {
          const materialized = materializeWorkerTabSession(tabHit, workerKey);
          commitSessions((prev) => {
            if (prev.some((s) => s.id === workerKey)) {
              return prev.map((s) => (s.id === workerKey ? materialized : s));
            }
            return [...prev, materialized];
          });
          const claudeSid = materialized.claudeSessionId?.trim();
          if (claudeSid) sessionIdMapRef.current.set(workerKey, claudeSid);
          return materialized;
        }
      } catch {
        /* ignore */
      }

      hit = findWorker();
      if (!hit) return null;

      if (hit.id !== workerKey) {
        const materialized = materializeWorkerTabSession(hit, workerKey);
        commitSessions((prev) => {
          const filtered = prev.filter((s) => s.id !== hit!.id && s.id !== workerKey);
          return [...filtered, materialized];
        });
        const claudeSid = materialized.claudeSessionId?.trim();
        if (claudeSid) sessionIdMapRef.current.set(workerKey, claudeSid);
        return materialized;
      }
      return hit;
    },
    [commitSessions, refreshDiskSessionsForRepository],
  );

  const resumeSessionFromMonitorDrawer = useCallback(
    async (input: {
      sessionId: string;
      prompt: string;
      repositoryPath?: string;
      repositoryDisplayName?: string;
      taskLabel?: string;
    }): Promise<boolean> => {
      const workerKey = input.sessionId.trim();
      const prompt = input.prompt.trim();
      if (!workerKey || !prompt) return false;

      const findWorker = () => {
        const snap = getClaudeSessionSnapshot(workerKey);
        const pool = snap
          ? sessionsRef.current.some((item) => item.id === snap.id)
            ? sessionsRef.current
            : [...sessionsRef.current, snap]
          : sessionsRef.current;
        return findSessionForMonitorDrawerResume(pool, {
          sessionId: workerKey,
          repositoryPath: input.repositoryPath,
          taskLabel: input.taskLabel,
          sessionIdMap: sessionIdMapRef.current,
        });
      };

      const worker = await ensureSessionForMonitorDrawer(input);
      if (!worker) return false;

      const tabId = worker.id;
      if (worker.messages.length === 0) {
        await reloadFullDiskTranscript(tabId).catch(() => {});
      }

      const latestWorker = findWorker() ?? worker;
      const shouldForceFreshTerminalTurn =
        isTerminalWorkerWiseTab(latestWorker) &&
        (!latestWorker.claudeSessionId?.trim() ||
          latestWorker.messages.length === 0 ||
          latestWorker.status === "cancelled" ||
          latestWorker.status === "error");
      const executeOpts = {
        userBubblePrompt: prompt,
        ...(shouldForceFreshTerminalTurn ? { terminalFreshTurn: true as const } : {}),
      };

      const executeTabId = latestWorker.id;
      let ok = executeSession(executeTabId, prompt, executeOpts);
      if (ok === false) {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          const again = findWorker();
          if (!again) continue;
          const retryFresh =
            isTerminalWorkerWiseTab(again) &&
            (!again.claudeSessionId?.trim() ||
              again.messages.length === 0 ||
              again.status === "cancelled" ||
              again.status === "error");
          ok = executeSession(again.id, prompt, {
            userBubblePrompt: prompt,
            ...(retryFresh ? { terminalFreshTurn: true as const } : {}),
          });
          if (ok !== false) break;
        }
      }
      if (ok === false) return false;

      if (isTerminalWorkerWiseTab(latestWorker)) {
        const started = await waitForTerminalWorkerTurnStarted(() => sessionsRef.current, executeTabId);
        return started;
      }
      return true;
    },
    [commitSessions, executeSession, ensureSessionForMonitorDrawer, reloadFullDiskTranscript],
  );

  const appendSystemMessage = useCallback((sessionId: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSessions((prev) => appendSystemMessageBySessionId(prev, sessionId, trimmed));
  }, []);

  const appendUserMessage = useCallback((sessionId: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSessions((prev) => appendUserMessageBySessionOrClaudeId(prev, sessionId, trimmed));
  }, []);

  const compactSessionHistory = useCallback(
    async (sessionId: string, prompt?: string) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;
      const claudeSessionId =
        session.claudeSessionId ?? sessionIdMapRef.current.get(sessionId) ?? null;
      if (!claudeSessionId?.trim()) {
        message.warning("会话尚未建立 Claude session_id，暂无法压缩历史。");
        return;
      }
      if (session.status === "running" || session.status === "connecting") {
        message.warning("会话运行中，请结束当前轮次后再压缩上下文。");
        return;
      }
      const compactPrompt = prompt?.trim() || CLAUDE_COMPACT_SLASH_PROMPT;
      streamingTargetIdRef.current = sessionId;
      streamTurnSeqRef.current += 1;
      lastUserSendNonceRef.current = streamTurnSeqRef.current;
      const turnNonce = lastUserSendNonceRef.current;
      expectedTurnNonceByTabIdRef.current.set(sessionId, turnNonce);
      markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, claudeSessionId);
      const manualMetrics = getSessionContextMetrics(session);
      appendCompactNotice(
        sessionId,
        composeCompactNoticeTokens(manualMetrics, "manual").sysmsg,
      );
      setSessions((prev) =>
        setSessionRunningWithUserPrompt(prev, sessionId, compactPrompt),
      );
      const invokeConc =
        claudeSessionsOptionsRef.current?.claudeConcurrencyInvokeContextRef?.current?.(session) ?? null;
      const modelArg = session.model.trim().length > 0 ? session.model : undefined;
      try {
        await invokeClaudeTurn({
          tabSessionId: sessionId,
          turnNonce,
          invokeConc,
          repositoryPath: session.repositoryPath,
          prompt: compactPrompt,
          modelArg,
          resumeClaudeSid: claudeSessionId,
        });
        await reloadTranscriptFromDisk({
          tabId: sessionId,
          repositoryPath: session.repositoryPath,
          claudeSessionId: claudeSessionId.trim(),
        });
      } catch (err) {
        setSessions((prev) =>
          appendSystemMessageBySessionId(
            prev.map((s) => (s.id === sessionId ? { ...s, status: "error" as const } : s)),
            sessionId,
            `压缩失败: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        throw err;
      }
    },
    [invokeClaudeTurn, reloadTranscriptFromDisk],
  );

  const releaseSessionHostProcess = useCallback(
    async (
      sessionId: string,
      opts?: { claudeProcesses?: import("../types").ClaudeHostProcess[] },
    ) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) {
        return;
      }
      // 仍在执行的会话只能当后台继续跑：换绑主会话不得在此 kill / 改 idle。
      // 用户主动停止走 cancelSession。
      if (session.status === "running" || session.status === "connecting") {
        return;
      }

      purgeStreamSidecarsForSession(sessionId, session.claudeSessionId);
      clearStreamStallTimer(sessionId);
      detachClaudeInvocationsForSessionKey(sessionId);
      deleteStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        sessionId,
      );

      const claudeSidEarly =
        session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(sessionId)?.trim() ?? null;
      const needsHostIpc = Boolean(claudeSidEarly?.trim());
      if (!needsHostIpc) {
        return;
      }

      const snapshot = opts?.claudeProcesses
        ? { claudeProcesses: opts.claudeProcesses }
        : await refreshSystemResourceSnapshotStore()
            .then(() => ({ claudeProcesses: [...getSystemResourceClaudeProcesses()] }))
            .catch(() => null);
      try {
        await stopClaudeMainSession({
          session,
          claudeProcesses: snapshot?.claudeProcesses ?? [],
          onCancelTabSession: (tabId) => {
            const tab = sessionsRef.current.find((s) => s.id === tabId);
            const sid =
              tab?.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(tabId)?.trim() ?? null;
            if (sid) {
              void cancelClaudeExecution(sid).catch(() => {});
            }
          },
        });
      } catch {
        /* 无本机进程可结束 */
      }

      const claudeSid =
        session.claudeSessionId?.trim() ?? sessionIdMapRef.current.get(sessionId)?.trim() ?? null;
      if (claudeSid && sessionUsesStreamingConnection(session, defaultConnectionKindRef.current)) {
        await closeStreamingSession(claudeSid).catch(() => {
          /* 进程可能已退出 */
        });
      }

      commitSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          if (s.status === "running" || s.status === "connecting") {
            return { ...s, status: "idle" as const };
          }
          return s;
        }),
      );
    },
    [clearStreamStallTimer, commitSessions, detachClaudeInvocationsForSessionKey, purgeStreamSidecarsForSession],
  );

  const clearSessionHistory = useCallback(async (sessionId: string) => {
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (!session) throw new Error("找不到当前会话");
    if (session.status === "running" || session.status === "connecting") {
      throw new Error("请先停止当前轮次，再清空会话");
    }
    await releaseSessionHostProcess(sessionId);
    const latest = sessionsRef.current.find((item) => item.id === sessionId);
    if (!latest || latest.status === "running" || latest.status === "connecting") {
      throw new Error("会话状态已变化，请停止当前轮次后再清空");
    }
    purgeStreamSidecarsForSession(sessionId, session.claudeSessionId);
    sessionIdMapRef.current.delete(sessionId);
    notificationHub.clearTodos(sessionId);
    notificationHub.clearFollowups(sessionId);
    notificationHub.clearRevertItems(sessionId);
    commitSessions((previous) => previous.map((item) => item.id === sessionId ? {
      ...item,
      messages: [],
      claudeSessionId: null,
      pendingPrompt: "",
      diskPreview: retainSessionListPreviewOnMessageDrop(item),
      historyClearedAt: Date.now(),
      diskTranscriptPartial: false,
      transcriptMemoryUnlimited: false,
      nativeCliSource: undefined,
      executionEngine: resolveSessionExecutionEngine(item),
      status: "idle" as const,
    } : item));
  }, [commitSessions, purgeStreamSidecarsForSession, releaseSessionHostProcess, resolveSessionExecutionEngine]);

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const target = sessionsRef.current.find((s) => s.id === sessionId);
      if (!target) {
        return;
      }
      if (target.status === "running" || target.status === "connecting") {
        throw new Error("会话正在运行，请先取消后再删除");
      }
      const claudeSessionId = target.claudeSessionId?.trim();
      if (claudeSessionId && target.repositoryPath) {
        // 后端校验 sessionId 形态并把删除限定在 `~/.claude/projects/<encoded>/`，
        // 失败时抛错给上层做 toast；不在这里吞掉，避免静默丢失。
        await deleteClaudeDiskSession(target.repositoryPath, claudeSessionId);
      }
      closeSession(sessionId);
    },
    [closeSession],
  );

  const switchSession = useCallback((sessionId: string) => {
    // 切换会话后请求新会话输入框聚焦：ClaudeChat 按 session.id 切换，
    // composerRefocusStore 的请求跨切换存活，由新编辑器 semiEditorReady 后的 refocus effect consume。
    requestComposerRefocus(sessionId);
    // 先推入热缓存，避免紧随其后的 inactive-wipe effect 把目标会话正文清掉。
    const prevRecent = recentActiveSessionIdsRef.current.filter((id) => id !== sessionId);
    recentActiveSessionIdsRef.current = [sessionId, ...prevRecent].slice(
      0,
      windowRecentKeep,
    );
    setActiveSessionId(sessionId);
    requestDiskTranscriptHydration(sessionId);
  }, [requestDiskTranscriptHydration, windowRecentKeep]);

  const stopSessionConversationTask = useCallback((item: SessionConversationTaskItem): boolean => {
    if (item.status !== "running" || !item.cancellable) return false;
    const sid = item.sessionId?.trim();
    if (!sid) return false;

    const session = sessionsRef.current.find((s) => s.id === sid);
    const realSessionId =
      session?.claudeSessionId ?? sessionIdMapRef.current.get(sid) ?? null;
    void cancelHostExecutionForTab(sid, realSessionId);
    void closeStreamingSession(realSessionId ?? sid).catch(() => {
      /* 长驻进程可能已退出 */
    });
    deleteStreamingProcessEntry(
      streamingProcessByTabRef.current,
      streamingProcessActivityByTabRef.current,
      sid,
    );
    if (session?.claudeSessionId?.trim()) {
      assistantStreamTextByTabRef.current.delete(session.claudeSessionId.trim());
    }
    assistantStreamTextByTabRef.current.delete(sid);
    const refT = streamingTargetIdRef.current;
    if (refT !== null && (refT === sid || refT === session?.claudeSessionId?.trim())) {
      streamingTargetIdRef.current = null;
    }

    setSessions((prev) =>
      prev.map((s) => {
        if (s.id !== sid) return s;
        const marked = item.toolUseId?.trim()
          ? markSessionToolUseStopped(s, item.toolUseId)
          : s;
        return { ...marked, status: "cancelled" as const };
      }),
    );
    return true;
  }, [cancelHostExecutionForTab]);

  const ensureStreamingSessionStreamListening = useCallback(
    async (tabSessionId: string, claudeSessionId: string, turnNonceOverride?: number) => {
      const rt = streamRuntimeRef.current;
      const sid = claudeSessionId.trim();
      if (!rt || !sid) return;
      streamingSessionStreamDetachByTabRef.current.get(tabSessionId)?.();
      const turnNonce =
        turnNonceOverride ??
        (() => {
          streamTurnSeqRef.current += 1;
          return streamTurnSeqRef.current;
        })();
      expectedTurnNonceByTabIdRef.current.set(tabSessionId, turnNonce);
      streamingTargetIdRef.current = tabSessionId;
      markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, sid);
      assistantStreamTextByTabRef.current.set(tabSessionId, "");
      const detach = await attachClaudeSessionStreamForTurn(
        sid,
        tabSessionId,
        rt,
        turnNonce,
        () => {
          streamingSessionStreamDetachByTabRef.current.delete(tabSessionId);
        },
        (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
        (tabId) => {
          if (!streamingProcessByTabRef.current.has(tabId)) return false;
          const session = sessionsRef.current.find((s) => s.id === tabId);
          return Boolean(
            session && sessionUsesStreamingConnection(session, defaultConnectionKindRef.current),
          );
        },
      );
      streamingSessionStreamDetachByTabRef.current.set(tabSessionId, detach);
      setStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        tabSessionId,
        sid,
      );
      commitSessions((prev) =>
        prev.map((s) =>
          s.id === tabSessionId && s.status !== "running" && s.status !== "connecting"
            ? { ...s, status: "running" as const }
            : s,
        ),
      );
    },
    [commitSessions],
  );

  const prepareStreamingControlResponseListener = useCallback(
    async (tabSessionId: string, claudeSessionId: string, turnNonce?: number) => {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      await ensureStreamingSessionStreamListening(tabSessionId, claudeSessionId, turnNonce);
    },
    [detachClaudeInvocationStreamsForTab, ensureStreamingSessionStreamListening],
  );

  useEffect(() => {
    prepareStreamingControlResponseListenerRef.current = prepareStreamingControlResponseListener;
  }, [prepareStreamingControlResponseListener]);

  /**
   * 立刻向宿主拉取仍在跑的 Claude `session_id`，用 `reconcileSessionStatusesWithRunningRegistry`
   * 刷新主会话 / 员工独立标签 / 团队流程等全部标签的 `status`，不必等定时轮询。
   * 用于 AskUserQuestion 提交、重新提交（含 stdin 续跑与 resume 重启）后与真实子进程对齐。
   */
  const syncSessionStatusesWithHostRegistry = useCallback(async () => {
    try {
      const [listResult] = await Promise.allSettled([
        listRunningClaudeSessions(),
        refreshSystemResourceSnapshotStore(),
      ]);
      if (listResult.status !== "fulfilled") return;
      const list = listResult.value;
      const claudeProcesses = [...getSystemResourceClaudeProcesses()];
      hydrateStreamingProcessRegistryFromHost(
        sessionsRef.current,
        claudeProcesses,
        streamingProcessByTabRef.current,
        defaultConnectionKindRef.current,
        streamingProcessActivityByTabRef.current,
      );
      const knownIds = new Set(
        list.map((item) => item.session_id.trim()).filter((id) => id.length > 0),
      );
      const runningIds = new Set(
        list
          .filter((item) => item.status === "running")
          .map((item) => item.session_id.trim())
          .filter((id) => id.length > 0),
      );
      pruneClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, runningIds);
      setSessions((prev) => {
        const next = reconcileSessionStatusesWithRunningRegistry(
          prev,
          runningIds,
          registryBootstrapDeadlineByClaudeSidRef.current,
          knownIds,
        );
        return next === prev ? prev : next;
      });
    } catch {
      /* 与定时 tick 一致：拉取失败则保持当前 UI */
    }
  }, []);

  // ── Dock handlers ──
  const deliverQuestionAnswerViaResume = useCallback(
    async (
      ownerSessionId: string,
      qr: QuestionRequest,
      answers: string[],
      customAnswer?: string,
    ): Promise<boolean> => {
      const session = sessionsRef.current.find(
        (s) => s.id === ownerSessionId || s.claudeSessionId === ownerSessionId,
      );
      const tabSession = sessionsRef.current.find(
        (s) => s.id === ownerSessionId || s.claudeSessionId === ownerSessionId,
      );
      if (!tabSession) {
        message.warning("找不到对应会话标签，无法以 resume 接续。");
        return false;
      }
      const resumePrompt = buildQuestionResumeUserPrompt(qr, answers, customAnswer);
      try {
        // resume 仅在原执行已结束时派发；先同步宿主状态，再保留可重试的问题直到接单成功。
        await syncSessionStatusesWithHostRegistry();
        await sendMessageToSession(tabSession.id, resumePrompt);
        notificationHub.markRequestAnswered(qr.id);
        if (notificationHub.getDockSlice(ownerSessionId).questionRequest?.id === qr.id) {
          notificationHub.clearQuestion(ownerSessionId);
        }
        if (session) {
          const facade = getWorkflowFacade();
          const workflowRunId = (await ensureWorkflowRunId(session)) ?? `session:${session.id}`;
          await facade.respondQuestion({
            workflowRunId,
            sessionId: session.id,
            requestId: qr.id,
            answers,
            customAnswer,
          });
        }
        void syncSessionStatusesWithHostRegistry();
        return true;
      } catch (e2) {
        message.error(e2 instanceof Error ? e2.message : String(e2));
        return false;
      }
    },
    [ensureWorkflowRunId, sendMessageToSession, syncSessionStatusesWithHostRegistry],
  );

  const respondToQuestion = useCallback(
    async (sessionId: string, answers: string[], customAnswer?: string) => {
      const qr = notificationHub.getDockSlice(sessionId).questionRequest;
      if (!qr) return;
      const qrLife = notificationHub.getRequestLifecycle(qr.id);
      const ownerSessionId = notificationHub.findRequestSessionId(qr.id) ?? sessionId;
      const { session, tabSessionId, claudeSid } = resolveControlSessionContext({
        ownerSessionId,
        sessions: sessionsRef.current,
        sessionIdMap: sessionIdMapRef.current,
      });
      const engineResolverForQuestion =
        claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      const questionEngine =
        engineResolverForQuestion && session
          ? engineResolverForQuestion(session)
          : null;
      if (questionEngine === "cursor") {
        try {
          const { respondCursorAcpQuestion } = await import("../services/cursorAcp");
          const { decodeCursorAcpQuestionRequestId } = await import(
            "../services/cursorAcpControlBridge"
          );
          const decoded = decodeCursorAcpQuestionRequestId(qr.id);
          const requestId = decoded?.requestId ?? qr.id;
          const questionId = decoded?.questionId ?? qr.id;
          const selected = answers.length > 0 ? answers : customAnswer ? [customAnswer] : [];
          const outcome =
            selected.length === 0
              ? { outcome: "skipped", reason: "empty answer" }
              : {
                  outcome: "answered",
                  answers: [
                    {
                      questionId,
                      selectedOptionIds: selected,
                    },
                  ],
                };
          await respondCursorAcpQuestion(tabSessionId, requestId, outcome);
          notificationHub.markRequestAnswered(qr.id);
          notificationHub.clearQuestion(ownerSessionId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          notificationHub.markRequestFailed(qr.id, msg);
        }
        return;
      }
      const liveStreamingProcess = hasLiveStreamingClaudeProcess({
        session,
        defaultConnectionKind: defaultConnectionKindRef.current,
        streamingTabTracked: streamingProcessByTabRef.current.has(tabSessionId),
        streamingProcessClaudeSessionId: streamingProcessByTabRef.current.get(tabSessionId)?.claudeSessionId,
      });
      const userAnswerText = buildQuestionFallbackUserPrompt(qr, answers, customAnswer);
      const preferStdinControlResponse = shouldPreferQuestionStdinControl({
        session,
        claudeSid,
        defaultConnectionKind: defaultConnectionKindRef.current,
        hasLiveStreamingProcess: liveStreamingProcess,
        sessionUsesStreamingConnection,
      });

      let configModel: string | null = null;
      if (session?.repositoryPath?.trim()) {
        configModel = await getCachedClaudeConfigModel(session.repositoryPath);
      }
      const proxyStreamingQuestion =
        session &&
        sessionUsesStreamingConnection(session, defaultConnectionKindRef.current) &&
        shouldUseProxyQuestionResumeDelivery(session.model, configModel);

      const handledByProxyBranch = await handleProxyStreamingQuestionBranch({
        proxyStreamingQuestion: Boolean(proxyStreamingQuestion),
        claudeSid,
        tabSessionId,
        closeStreamingSession,
        streamingProcessByTab: streamingProcessByTabRef.current,
        streamingSessionStreamDetachByTab: streamingSessionStreamDetachByTabRef.current,
        detachClaudeInvocationStreamsForTab,
        deliverQuestionAnswerViaResume,
        ownerSessionId,
        qr,
        answers,
        customAnswer,
      });
      if (handledByProxyBranch) {
        return;
      }

      // 子进程已结束、stdin 已回收，或上次 stdin 失败：首次点击即走 resume，避免先报错再点「重新提交」。
      // 长驻 streaming 单轮 result 后 UI 会 idle/expired，但子进程仍等 control_response，必须优先写 stdin。
      if (shouldDeliverQuestionViaResume(qrLife, session, { preferStdinControlResponse })) {
        await deliverQuestionAnswerViaResume(ownerSessionId, qr, answers, customAnswer);
        return;
      }

      // 终端 / 派发 / 反馈循环 sub-agent（connectionKind=oneshot）首次出题时，
      // claudeSid 还没在 oneshot bootstrap 路径里落地（参考同文件下方
      // executeSession 的 1.6s × 20 次轮询），如果直接写 stdin 会让
      // targetSessionId 退化成 Wise tab id、撞后端 claude_stdin_by_session[claude_sid]
      // map miss → "已结束" 错误 → 兜底走 resume，但 resume 会在 claudeSid=null 时
      // 重启全新进程、丢掉正在提问的旧 oneshot。
      // 这里在 oneshot 路径上对齐 executeSession 的 bootstrap 窗口轮询拿 claudeSid
      //（最多 ~1.7s = 20×80ms + 100ms 余量）；超时仍未落地且 worker 仍 running 时，
      // 抛 sentinel 让 auto-answer effect 下个 tick 重试，绝不走 stdin/resume/failed。
      let resolvedClaudeSid = claudeSid;
      if (
        !resolvedClaudeSid &&
        session &&
        !sessionUsesStreamingConnection(session, defaultConnectionKindRef.current)
      ) {
        const deadline = Date.now() + 1700;
        while (!resolvedClaudeSid && Date.now() < deadline) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
          const fresh = sessionsRef.current.find(
            (row) => row.id === (session?.id ?? tabSessionId),
          );
          resolvedClaudeSid =
            fresh?.claudeSessionId?.trim() ||
            sessionIdMapRef.current.get(tabSessionId ?? "")?.trim() ||
            null;
          if (resolvedClaudeSid) break;
        }
      }
      // 1b：oneshot running worker 在 bootstrap 窗口内仍没拿到 claudeSid ——
      // 子进程大概率仍在启动，question 仍 pending。此时写 stdin 必撞 map miss、
      // 走 resume 会重启丢上下文。抛 sentinel 交由 effect 重试，直到 bootstrap 完成
      // 或子进程真退出（status !== running，届时下方 1c 的 resume 分支会接管）。
      if (
        !resolvedClaudeSid &&
        session &&
        !sessionUsesStreamingConnection(session, defaultConnectionKindRef.current) &&
        session.status === "running"
      ) {
        throw new Error(QUESTION_BOOTSTRAP_PENDING_SENTINEL);
      }
      const targetSessionId = resolvedClaudeSid || session?.id || ownerSessionId;
      const nextTurnNonceState = consumeNextTurnNonce(
        streamTurnSeqRef.current,
        Boolean(preferStdinControlResponse && resolvedClaudeSid),
      );
      streamTurnSeqRef.current = nextTurnNonceState.nextSeq;
      const nextTurnNonce = nextTurnNonceState.turnNonce;
      try {
        await submitQuestionViaStdin({
          tabSessionId,
          claudeSid: resolvedClaudeSid,
          targetSessionId,
          nextTurnNonce,
          qr,
          answers,
          customAnswer,
          userAnswerText,
          preferStdinControlResponse,
          appendUserMessage,
          expectedTurnNonceByTabId: expectedTurnNonceByTabIdRef.current,
          setStreamingTargetId: (id) => {
            streamingTargetIdRef.current = id;
          },
          markClaudeRegistryBootstrapWarmup: (sid) => {
            markClaudeRegistryBootstrapWarmup(registryBootstrapDeadlineByClaudeSidRef, sid);
          },
          setStreamingProcessByTab: (tabId, sid) => {
            setStreamingProcessEntry(
              streamingProcessByTabRef.current,
              streamingProcessActivityByTabRef.current,
              tabId,
              sid,
            );
          },
          setSessionRunning: (runningTabId) => {
            commitSessions((prev) =>
              prev.map((s) =>
                s.id === runningTabId ? { ...s, status: "running" as const } : s,
              ),
            );
          },
          prepareStreamingControlResponseListener,
          scheduleStreamStallTimer,
          submitClaudeStdinLine,
          buildQuestionStdinLine,
          isToolUseQuestionRequestId,
          sendStreamingUserMessage,
        });
        notificationHub.markRequestAnswered(qr.id);
        notificationHub.clearQuestion(ownerSessionId);
        void syncSessionStatusesWithHostRegistry();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (isQuestionStdinUnavailableError(msg)) {
          // 1c：oneshot running worker 撞 map miss，多半是 bootstrap 竞态
          // （claudeSid 刚落地但 stdin map 尚未注册，或轮询边界擦过）——子进程
          // 仍存活。走 resume 会重启丢上下文，改为抛 sentinel 交由 effect 重试。
          // 子进程真退出（status !== running）时才走 resume 兜底，那是 resume 的正当场景。
          const liveSessionForRecover = sessionsRef.current.find(
            (s) => s.id === (session?.id ?? tabSessionId),
          );
          const isOneshotStillRunning =
            liveSessionForRecover &&
            !sessionUsesStreamingConnection(
              liveSessionForRecover,
              defaultConnectionKindRef.current,
            ) &&
            liveSessionForRecover.status === "running";
          if (isOneshotStillRunning) {
            throw new Error(QUESTION_BOOTSTRAP_PENDING_SENTINEL);
          }
          notificationHub.invalidateControlRequestsForSession(ownerSessionId, msg);
          await deliverQuestionAnswerViaResume(ownerSessionId, qr, answers, customAnswer);
        } else {
          // 既不匹配 stdin-unavailable 也不是"已结束"语义的子集，可能是
          // Promise cancel、序列化失败、tab 已迁移等。旧逻辑只 markRequestFailed
          // 把 lifecycle 标 failed 但不清 dock head → 用户既看不到自动答、又点不动；
          // 改为先清 head 再标 failed，让 dock 至少能手动关掉、自动答 effect 也保留机会下轮再处理。
          notificationHub.invalidateControlRequestsForSession(ownerSessionId, msg);
          notificationHub.markRequestFailed(qr.id, msg);
        }
        return;
      }
      if (session) {
        const facade = getWorkflowFacade();
        const workflowRunId = (await ensureWorkflowRunId(session)) ?? `session:${session.id}`;
        await facade.respondQuestion({
          workflowRunId,
          sessionId: session.id,
          requestId: qr.id,
          answers,
          customAnswer,
        });
      }
    },
    [
      appendUserMessage,
      deliverQuestionAnswerViaResume,
      detachClaudeInvocationStreamsForTab,
      ensureWorkflowRunId,
      getCachedClaudeConfigModel,
      prepareStreamingControlResponseListener,
      scheduleStreamStallTimer,
      syncSessionStatusesWithHostRegistry,
    ],
  );

  const dismissQuestion = useCallback(
    (sessionId: string) => {
      dismissQuestionBySession({ sessionId, respondToQuestion });
    },
    [respondToQuestion],
  );

  const respondToPermission = useCallback(
    async (sessionId: string, response: "allow_once" | "allow_always" | "deny") => {
      const pr = notificationHub.getDockSlice(sessionId).permissionRequest;
      if (!pr) return;
      const ownerSessionId = notificationHub.findRequestSessionId(pr.id) ?? sessionId;
      const prLife = notificationHub.getRequestLifecycle(pr.id);
      if (prLife?.status === "expired") {
        notificationHub.clearPermission(ownerSessionId);
        return;
      }
      const { session, tabSessionId, claudeSid } = resolveControlSessionContext({
        ownerSessionId,
        sessions: sessionsRef.current,
        sessionIdMap: sessionIdMapRef.current,
      });
      const engineResolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
      const cursorEngine =
        engineResolver && session ? engineResolver(session) : null;
      if (cursorEngine === "opencode") {
        try {
          const { respondOpencodeAcpPermission } = await import("../services/opencodeAcp");
          const decision =
            response === "allow_always"
              ? "allow-always"
              : response === "deny"
                ? "reject-once"
                : "allow-once";
          await respondOpencodeAcpPermission(tabSessionId, pr.id, decision);
          notificationHub.markRequestAnswered(pr.id);
          notificationHub.clearPermission(ownerSessionId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          notificationHub.markRequestFailed(pr.id, msg);
        }
        return;
      }
      if (cursorEngine === "deepseek") {
        try {
          const { respondDeepseekAcpPermission } = await import("../services/deepseekAcp");
          const decision =
            response === "allow_always"
              ? "allow-always"
              : response === "deny"
                ? "reject-once"
                : "allow-once";
          await respondDeepseekAcpPermission(tabSessionId, pr.id, decision);
          notificationHub.markRequestAnswered(pr.id);
          notificationHub.clearPermission(ownerSessionId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          notificationHub.markRequestFailed(pr.id, msg);
        }
        return;
      }
      if (cursorEngine === "codebuddy") {
        try {
          const { respondCodebuddyAcpPermission } = await import("../services/codebuddyAcp");
          const decision =
            response === "allow_always"
              ? "allow-always"
              : response === "deny"
                ? "reject-once"
                : "allow-once";
          await respondCodebuddyAcpPermission(tabSessionId, pr.id, decision);
          notificationHub.markRequestAnswered(pr.id);
          notificationHub.clearPermission(ownerSessionId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          notificationHub.markRequestFailed(pr.id, msg);
        }
        return;
      }
      if (cursorEngine === "cursor") {
        try {
          const {
            respondCursorAcpPermission,
            respondCursorAcpPlan,
          } = await import("../services/cursorAcp");
          if (pr.tool === "ExitPlanMode") {
            const outcome =
              response === "deny"
                ? { outcome: "rejected", reason: "user denied" }
                : { outcome: "accepted" };
            await respondCursorAcpPlan(tabSessionId, pr.id, outcome);
          } else {
            const decision =
              response === "allow_always"
                ? "allow-always"
                : response === "deny"
                  ? "reject-once"
                  : "allow-once";
            await respondCursorAcpPermission(tabSessionId, pr.id, decision);
          }
          notificationHub.markRequestAnswered(pr.id);
          notificationHub.clearPermission(ownerSessionId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          notificationHub.markRequestFailed(pr.id, msg);
        }
        return;
      }
      const targetSessionId = session?.claudeSessionId ?? session?.id ?? ownerSessionId;
      const payload = buildPermissionStdinLine(pr.id, response, pr.toolInput, pr.toolUseId);
      const preferStdin =
        session &&
        claudeSid &&
        sessionUsesStreamingConnection(session, defaultConnectionKindRef.current);
      const nextTurnNonceState = consumeNextTurnNonce(streamTurnSeqRef.current, Boolean(preferStdin));
      streamTurnSeqRef.current = nextTurnNonceState.nextSeq;
      const nextTurnNonce = nextTurnNonceState.turnNonce;
      try {
        if (nextTurnNonce !== null && claudeSid) {
          expectedTurnNonceByTabIdRef.current.set(tabSessionId, nextTurnNonce);
          streamingTargetIdRef.current = tabSessionId;
          commitSessions((prev) =>
            prev.map((s) =>
              s.id === tabSessionId ? { ...s, status: "running" as const } : s,
            ),
          );
          await prepareStreamingControlResponseListener(tabSessionId, claudeSid, nextTurnNonce);
          scheduleStreamStallTimer(tabSessionId);
        }
        await submitClaudeStdinLine(payload, targetSessionId);
        notificationHub.markRequestAnswered(pr.id);
        notificationHub.clearPermission(ownerSessionId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/没有可写 stdin|未指定目标会话/.test(msg)) {
          notificationHub.invalidateControlRequestsForSession(ownerSessionId, msg);
          message.warning(
            "当前 Claude 进程已结束或未连接，无法提交权限结果。请在本标签重新发起一轮对话后再操作。",
          );
        } else {
          notificationHub.markRequestFailed(pr.id, msg);
        }
        return;
      }
      if (session) {
        const facade = getWorkflowFacade();
        const workflowRunId = (await ensureWorkflowRunId(session)) ?? `session:${session.id}`;
        await facade.respondPermission({
          workflowRunId,
          sessionId: session.id,
          requestId: pr.id,
          response,
        });
      }
    },
    [commitSessions, ensureWorkflowRunId, prepareStreamingControlResponseListener, scheduleStreamStallTimer],
  );

  const clearTodos = useCallback((sessionId: string) => {
    notificationHub.clearTodos(sessionId);
  }, []);

  const restoreTodosFromTranscript = useCallback((sessionId: string) => {
    restoreTodosFromTranscriptBySession({ sessionId, sessions: sessionsRef.current });
  }, []);

  const restorePendingPermissionFromTranscript = useCallback((sessionId: string) => {
    restorePendingPermissionFromTranscriptBySession({ sessionId, sessions: sessionsRef.current });
  }, []);

  const toggleTodo = useCallback((sessionId: string, todoId: string) => {
    notificationHub.toggleTodoItem(sessionId, todoId);
  }, []);

  const clearFollowups = useCallback((sessionId: string) => {
    notificationHub.clearFollowups(sessionId);
  }, []);

  const clearRevertItems = useCallback((sessionId: string) => {
    notificationHub.clearRevertItems(sessionId);
  }, []);

  const sendFollowup = useCallback(
    (sessionId: string, id: string) => {
      sendFollowupById({ sessionId, followupId: id, sendMessageToSession });
    },
    [sendMessageToSession],
  );

  const restoreRevert = useCallback(
    async (sessionId: string, itemId: string) => {
      await restoreRevertById({
        sessionId,
        itemId,
        sessions: sessionsRef.current,
        sendMessageToSession,
      });
    },
    [sendMessageToSession],
  );

  // Wise 自动批准：订阅 hub，命中规则时直接调既有 respondToPermission / respondToQuestion，
  // 让 PermissionDock / QuestionDock 完全不弹（off 模式不动，保留人工兜底）。
  // 用 ref 持有「已自动处理过」的 requestId 集合，防止 hub 多次广播 / dock 重渲染导致重复触发。
  const autoApproveHandledRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const handled = autoApproveHandledRef.current;
    let disposed = false;
    const debug = import.meta.env?.DEV === true;

    const tryHandle = () => {
      if (disposed) return;
      const sessions = sessionsRef.current;
      if (!sessions || sessions.length === 0) return;

      for (const session of sessions) {
        const sid = session.id;
        const slice = notificationHub.getDockSlice(sid);
        const repoPath = session.repositoryPath ?? null;

        const pr = slice.permissionRequest;
        if (pr && !handled.has(pr.id)) {
          const life = notificationHub.getRequestLifecycle(pr.id);
          if (!life || life.status === "pending") {
            handled.add(pr.id);
            void (async () => {
              try {
                const [mode, approvedCommandPrefixes] = await Promise.all([
                  resolveEffectiveAutoApproveMode(repoPath),
                  getApprovedCommandPrefixes(),
                ]);
                const decision = decidePermissionAutoApprove(
                  mode,
                  {
                    tool: pr.tool,
                    controlSubtype: pr.controlSubtype,
                    description: pr.description,
                  },
                  { approvedCommandPrefixes },
                );
                if (debug) {
                  console.info(
                    `[wise:auto-approve] decide sid=${sid} tool=${pr.tool} mode=${mode} → ${decision}`,
                  );
                }
                if (decision === "allow_once") {
                  // TOCTOU 二次确认：用户可能在 await 期间把模式拨回 off 或移除了前缀。
                  const [recheck, recheckPrefixes] = await Promise.all([
                    resolveEffectiveAutoApproveMode(repoPath),
                    getApprovedCommandPrefixes(),
                  ]);
                  const recheckDecision = decidePermissionAutoApprove(
                    recheck,
                    {
                      tool: pr.tool,
                      controlSubtype: pr.controlSubtype,
                      description: pr.description,
                    },
                    { approvedCommandPrefixes: recheckPrefixes },
                  );
                  if (recheckDecision !== "allow_once") {
                    if (debug) {
                      console.info(
                        `[wise:auto-approve] TOCTOU revoke sid=${sid} tool=${pr.tool} mode=${recheck}`,
                      );
                    }
                    handled.delete(pr.id);
                    return;
                  }
                  if (debug) {
                    console.info(
                      `[wise:auto-approve] permission ${pr.tool} → allow_once (mode=${recheck})`,
                    );
                  }
                  await respondToPermission(sid, "allow_once");
                  if (debug) {
                    console.info(`[wise:auto-approve] responded sid=${sid} tool=${pr.tool}`);
                  }
                } else {
                  // 未命中：撤掉 dedup 记录，让用户手动应答后下一次仍可被新的 requestId 走流程。
                  handled.delete(pr.id);
                }
              } catch (err) {
                handled.delete(pr.id);
                console.warn("[wise:auto-approve] permission decide failed", err);
              }
            })();
          } else if (debug) {
            console.info(
              `[wise:auto-approve] skip non-pending sid=${sid} tool=${pr.tool} life=${life?.status}`,
            );
          }
        } else if (pr && debug) {
          console.info(
            `[wise:auto-approve] skip handled sid=${sid} tool=${pr.tool} id=${pr.id}`,
          );
        }

        const qr = slice.questionRequest;
        if (qr && !handled.has(qr.id)) {
          const life = notificationHub.getRequestLifecycle(qr.id);
          if (!life || life.status === "pending") {
            handled.add(qr.id);
            void (async () => {
              try {
                const mode = await resolveEffectiveAutoApproveMode(repoPath);
                const decision = decideQuestionAutoApprove(mode, {
                  options: qr.options,
                  multiSelect: qr.multiSelect,
                });
                if (decision) {
                  // TOCTOU 二次确认（同 permission 分支）。
                  const recheck = await resolveEffectiveAutoApproveMode(repoPath);
                  const recheckDecision = decideQuestionAutoApprove(recheck, {
                    options: qr.options,
                    multiSelect: qr.multiSelect,
                  });
                  if (!recheckDecision) {
                    handled.delete(qr.id);
                    return;
                  }
                  if (debug) {
                    console.info(
                      `[wise:auto-approve] question → answers=[${recheckDecision.answers.join(
                        ",",
                      )}] (mode=${recheck})`,
                    );
                  }
                  await respondToQuestion(
                    sid,
                    recheckDecision.answers,
                    recheckDecision.customAnswer,
                  );
                } else {
                  handled.delete(qr.id);
                }
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                // respondToQuestion 在 oneshot worker bootstrap 未完成时抛 sentinel，
                // 要求下个 hub tick 重试：delete handled 让该题重新可被处理，
                // 静默返回（不 warn、不泄漏到 UI）。question 仍 pending、worker 仍 running，
                // 下次 bump（流事件 / expireStale 定时器）会再次进入。
                if (isOneshotBootstrapPendingError(errMsg)) {
                  handled.delete(qr.id);
                  return;
                }
                handled.delete(qr.id);
                console.warn("[wise:auto-approve] question decide failed", err);
              }
            })();
          }
        }
      }

      // GC：handled 体积上限，超过则原地丢弃前半（防长跑会话累积，
      // 同时保留 ref 引用稳定性，避免老闭包持有过期 Set）。
      if (handled.size > 256) {
        const arr = Array.from(handled);
        const keep = new Set(arr.slice(arr.length - 128));
        handled.clear();
        for (const id of keep) handled.add(id);
      }
    };

    // 首次挂载尝试一次（处理已经在 hub 里的 pending request）。
    tryHandle();
    const unsubscribeHub = notificationHub.subscribe(tryHandle);
    // 订阅全局 / 仓库级 auto-approve 设置变更：mode 切换后立即重跑 tryHandle，
    // 让「旧 pending request 在切到更高 mode 时被自动放行」。
    // 不加这个订阅，已存在的 pending request 会一直停在 dock 里等用户手动应答。
    const unsubscribeSettings = subscribeAutoApproveSettings(tryHandle);
    return () => {
      disposed = true;
      unsubscribeHub();
      unsubscribeSettings();
    };
  }, [respondToPermission, respondToQuestion]);

  useEffect(() => {
    const dispose = startAdaptiveInterval(
      () => {
        notificationHub.expireStaleRequests(CONTROL_REQUEST_EXPIRE_MS);
      },
      60_000,
      180_000,
    );
    return dispose;
  }, []);

  useEffect(() => {
    if (!tabsHydrated) return;
    // App 壳 subscribeLive:false：`sessions` 仅在 structure key 变化时更新。
    // 落盘一律读 live snapshot，避免漏记字段时写到陈旧 React 快照。
    const liveSessions = getClaudeSessionsSnapshot();
    const hasActiveStream = liveSessions.some(
      (item) => item.status === "running" || item.status === "connecting",
    );
    const debounceMs =
      typeof document !== "undefined" && document.visibilityState !== "visible"
        ? 3000
        : hasActiveStream
          ? 2000
          : 450;
    const t = window.setTimeout(() => {
      const latest = latestTabsForSaveRef.current;
      if (!latest.tabsHydrated) return;
      const sessionsToSave = getClaudeSessionsSnapshot();
      const bindingsChanged = pruneLiveSessionSidecars(sessionsToSave);
      if (bindingsChanged) {
        persistWorkflowBindings(workflowRunBySessionRef.current);
      }
      void saveSessionTabsState(buildPersistedTabsState(latest.activeSessionId, sessionsToSave));
    }, debounceMs);
    return () => window.clearTimeout(t);
  }, [sessions, activeSessionId, tabsHydrated, pruneLiveSessionSidecars]);

  // 页面卸载前同步刷写未保存的 tabs 状态，避免 companion session 因 debounce 取消而丢失。
  // 同时使用 visibilitychange（更可靠，在 Tauri webview 页面隐藏/刷新时保证触发）与 beforeunload 兜底。
  useEffect(() => {
    const saveNow = () => {
      const latest = latestTabsForSaveRef.current;
      if (!latest.tabsHydrated) return;
      // 刷新/隐藏瞬间必须读 live：structure 订阅可能尚未把推理强度等字段刷进 React `sessions`。
      const sessionsToSave = getClaudeSessionsSnapshot();
      const persisted = buildPersistedTabsState(latest.activeSessionId, sessionsToSave);
      writeLocalTabsBackupRaw(JSON.stringify(persisted));
      const bindingsChanged = pruneLiveSessionSidecars(sessionsToSave);
      if (bindingsChanged) {
        persistWorkflowBindings(workflowRunBySessionRef.current);
      }
      void saveSessionTabsState(persisted);
    };
    // visibilitychange 在页面隐藏时触发，比 beforeunload 可靠性更高（Tauri webview 中也能触发）
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") saveNow();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("beforeunload", saveNow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("beforeunload", saveNow);
    };
  }, [pruneLiveSessionSidecars]);

  useEffect(() => {
    return () => {
      for (const key of [...streamStallTimerByTabRef.current.keys()]) {
        clearStreamStallTimer(key);
      }
    };
  }, [clearStreamStallTimer]);

  // 仅显式启用的本地开发验收窗口暴露真实会话操作，便于复现多路并发。
  // 普通生产构建删除此分支；只有显式测试构建可额外启用，普通工作区窗口不注册。
  useEffect(() => {
    if (!(import.meta.env.DEV || import.meta.env.VITE_WISE_NATIVE_VALIDATION === "1") || !new URLSearchParams(window.location.search).has("wisePerformance")) return;
    const host = window as Window & { __wiseSessionPerformance?: unknown };
    const api = {
      snapshot: () => sessionsRef.current,
      createSession,
      executeSession,
      switchSession,
      cancelSession,
    };
    host.__wiseSessionPerformance = api;
    // 原生开发验收可从隔离数据库接单，结果直接落测试目录，减少 UI 自动化往返。
    const checkJob = () => { void import("../dev/nativeValidationJob").then((module) =>
      module.runPendingNativeValidationJob(() => host.__wiseSessionPerformance === api)); };
    checkJob();
    const jobTimer = window.setInterval(checkJob, 3000);
    return () => {
      window.clearInterval(jobTimer);
      if (host.__wiseSessionPerformance === api) delete host.__wiseSessionPerformance;
    };
  }, [createSession, executeSession, switchSession, cancelSession]);

  useHarnessEvolutionSessionObserver(sessions);

  return {
    sessions,
    /** 与 `commitSessions` / `createSession` 同步更新的会话列表；派发终端 worker 须读此 ref，勿用滞后一帧的 `sessions` prop。 */
    sessionsLiveRef: sessionsRef,
    activeSessionId,
    createSession,
    updateSessionModel,
    updateSessionConnectionKind,
    updateSessionUltracodeOverride,
    updateSessionCodexReasoningEffort,
    updateSessionClaudeReasoningEffort,
    updateSessionExecutionEngine,
    executeSession,
    executeTerminalSession,
    resumeSessionFromMonitorDrawer,
    ensureSessionForMonitorDrawer,
    appendSystemMessage,
    appendUserMessage,
    sendMessage,
    sendMessageToSession,
    closeSession,
    deleteSession,
    switchSession,
    cancelSession,
    stopSessionConversationTask,
    respondToQuestion,
    dismissQuestion,
    respondToPermission,
    clearTodos,
    restoreTodosFromTranscript,
    restorePendingPermissionFromTranscript,
    toggleTodo,
    clearFollowups,
    clearRevertItems,
    sendFollowup,
    restoreRevert,
    refreshDiskSessionsForRepository,
    tabsHydrated,
    reloadFullDiskTranscript,
    loadMoreTranscriptFromDisk,
    compactSessionHistory,
    clearSessionHistory,
    releaseSessionHostProcess,
  };
}
