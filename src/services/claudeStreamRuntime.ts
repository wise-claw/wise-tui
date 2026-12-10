import { applyStreamSessionBatch, type StreamSessionUpdate } from "./streamSessionBatch";
import { recordEngineUsage, finalizeEngineUsage, recordLiveEngineOutput, clearLiveEngineRate } from "../stores/executionEngineMetricsStore";
import { recordRequirementExecution } from "./requirementExecutionRecords";
import { startTransition, type MutableRefObject } from "react";
import { sessionUsesStreamingConnection } from "../constants/claudeConnection";
import type { ClaudeSession, MessagePart, SessionExecutionEngine } from "../types";
import {
  appendAssistantStreamParts,
  applyToolResultPartsToSession,
  capAssistantStreamBufferText,
  computeAssistantStreamBufferText,
  partitionStreamMessageParts,
  reconcileResultFullTextParts,
  type MergeAssistantPartsOptions,
} from "./claudeStreamAssembler";
import {
  assistantTextJoinedFromParts,
  sameAssistantTextIgnoringWhitespace,
} from "../utils/assistantTextParts";
import {
  extractCodexResumeSessionIdFromParsed,
  extractCursorAgentIdFromCompletePayload,
  extractCursorAgentIdFromParsed,
  extractDeepseekResumeSessionIdFromParsed,
  extractCodebuddyResumeSessionIdFromParsed,
  extractOpencodeResumeSessionIdFromParsed,
  extractAntigravityResumeSessionIdFromParsed,
  extractQoderResumeSessionIdFromParsed,
  extractPartsFromParsed,
  extractResultErrorMessageFromParsed,
  extractSystemErrorMessageFromParsed,
  extractThreadNameUpdatedFromParsed,
  extractThreadGoalClearedFromParsed,
  extractThreadGoalUpdatedFromParsed,
  extractThreadStatusChangedFromParsed,
  formatClaudeResultErrorForSessionUi,
  isClaudeHarnessInjectedStreamText,
  isClaudeToolCallParseFailureText,
  isHookStartedFromParsed,
  parseStreamLineSessionIdFromParsed,
  shouldClearCodexResumeSessionFromParsed,
  shouldClearDeepseekResumeSessionFromParsed,
  shouldClearCodebuddyResumeSessionFromParsed,
  shouldClearOpencodeResumeSessionFromParsed,
  shouldClearAntigravityResumeSessionFromParsed,
  shouldClearQoderResumeSessionFromParsed,
  stripClaudeHarnessInjectedStreamText,
} from "./claudeStreamParser";
import { ingestClaudeStreamLineForHubParsed } from "../notifications/streamIngest";
import { setCodexThreadGoalSnapshot } from "../stores/codexThreadGoalStore";
import {
  appendAssistantPreviewTextMessage,
  appendSystemMessageBySessionOrClaudeId,
  extractLastAssistantPlainText,
  finalizeSessionAfterComplete,
} from "./claudeSessionState";
import { isTerminalWorkerWiseTab } from "./terminalDispatch";
import {
  latestTurnHasVisibleAssistantContent,
  ONESHOT_DEFERRED_COMPLETE_RETRY_DELAYS_MS,
  shouldDeferOneshotTurnComplete,
  shouldForceFinalizeDeferredOneshotComplete,
} from "../hooks/useClaudeSessions.transcript";
import { isExplicitClaudeCompleteFailure } from "../utils/resolveClaudeCompleteSuccess";
import {
  isStaleClaudeCompleteForSession,
  resolveExpectedTurnNonceForTab,
  shouldApplyClaudeTurnComplete,
} from "../utils/claudeTurnCompleteGate";
import { shouldAcceptBackgroundClaudeStream } from "../utils/isWiseAppFocused";
import { getWiseHudModeActive, subscribeWiseHudMode } from "../stores/wiseHudModeStore";
import {
  markWorkspaceRequirementOpen,
  markWorkspaceRequirementVerifying,
} from "./workspaceRequirementsStore";
import { requirementTurnResultProcessed } from "../utils/requirementTurnResult";
import { isSystemMessageDisplayNoiseText } from "../utils/claudeChatMessageDisplay";

type SetSessions = (updater: (prev: ClaudeSession[]) => ClaudeSession[]) => void;
type SetActiveSessionId = (updater: (prev: string | null) => string | null) => void;

interface RuntimeDeps {
  sessionsRef: MutableRefObject<ClaudeSession[]>;
  streamingTargetIdRef: MutableRefObject<string | null>;
  sessionIdMapRef: MutableRefObject<Map<string, string>>;
  lastStreamLineBySessionRef: MutableRefObject<Map<string, { line: string; at: number }>>;
  lastStreamTextBySessionRef: MutableRefObject<Map<string, { text: string; at: number }>>;
  lastUserSendNonceRef: MutableRefObject<number>;
  /** 按标签会话 id 累积流式助手可见文本，支持多会话并行时互不串台 */
  assistantStreamTextByTabRef: MutableRefObject<Map<string, string>>;
  setSessions: SetSessions;
  setActiveSessionId: SetActiveSessionId;
  ingestAskUserQuestionFromMessageParts: (sessionId: string, parts: readonly MessagePart[]) => void;
  ingestStreamAssistText: (sessionId: string, text: string) => void;
  ingestTodosFromSessionMessages: (sessionId: string, messages: ClaudeSession["messages"]) => void;
  finalizeTodosAfterSuccessfulTurn: (sessionId: string, messages: ClaudeSession["messages"]) => void;
  migrateSessionKey: (from: string, to: string) => void;
  notifyCompletion: (payload: { tid: string; success: boolean; nonce: number; previewRaw: string; structuredVerdict?: unknown }) => void;
  resolveTabIdForClaudeStream: (
    sessions: ClaudeSession[],
    lineSid: string | null,
    refTid: string | null,
  ) => string | null;
  resolveTabIdFromCompletePayload: (
    payload: unknown,
    sessions: ClaudeSession[],
    refTid: string | null,
  ) => string | null;
  resolveSuccessFromCompletePayload: (payload: unknown) => boolean;
  /** 临时 tab id 合并为 Claude `session_id` 时通知宿主（用于双栏右侧绑定 id 同步） */
  onSessionTabIdMigrated?: (fromTabId: string, toClaudeSessionId: string) => void;
  /** `system.init` 绑定 Claude `session_id`（含保留 Wise 标签 id 的终端 worker） */
  onClaudeSessionIdAssigned?: (tabId: string, claudeSessionId: string) => void;
  /** 与 `executeSession` 写入的轮次 nonce 对齐；全局 `claude-complete` 用于通知去重，避免误用「当前最新」nonce */
  expectedTurnNonceByTabIdRef?: MutableRefObject<Map<string, number>>;
  /** Cursor / Codex 等执行引擎，用于无回复时的提示文案与磁盘 transcript 恢复。 */
  resolveSessionExecutionEngine?: (session: ClaudeSession) => SessionExecutionEngine;
  /** 任意 stdout 行到达时重置「无可见输出」看门狗（Hook 阶段可能尚无助手正文）。 */
  onStreamActivity?: (tabId: string) => void;
  /** Claude Hook 启动事件（不写入会话气泡，仅用于延长 stall 看门狗）。 */
  onHookStreamActivity?: (tabId: string) => void;
  /**
   * 多屏模式（companionSessionIds 非空）下为 true：全局 `claude-output`/`claude-complete`/`claude-error`
   * 回调禁用 `streamingTargetIdRef` 单值兜底路由，仅按行内 / complete payload 的 session_id 匹配真实会话，
   * 匹配不到则丢弃，防止多屏多执行环境并行时后发送窗格覆盖 ref 导致串屏。
   * 单屏（false）时保留原 refTid 兜底，作为 attach 定向通道失败时的降级生命线。
   */
  isMultiPaneRef?: MutableRefObject<boolean>;
  /**
   * 一轮流式结束后用磁盘 `*.jsonl` 覆盖内存消息，与 Claude Code 原生会话对齐。
   * 流式路径会把多行 delta 压成少量气泡并带去重，仅靠内存会与 jsonl 条数不一致。
   */
  reloadTranscriptFromDisk?: (input: {
    tabId: string;
    repositoryPath: string;
    claudeSessionId: string;
  }) => void | Promise<void>;
}


function extractStructuredVerdictFromCompletePayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  return obj.structuredVerdict ?? obj.workflowAcceptanceVerdictPayload ?? obj.verdictPayload;
}

/** 流式行安全 JSON 解析：失败返回 null（与 `*FromParsed` 的兜底语义一致）。 */
function safeJsonParse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState !== "visible";
}

/** HUD 把主窗藏到后台时仍需落盘流式结果，不能按普通 hidden 丢弃/推迟。 */
function shouldDeferClaudeStreamUi(): boolean {
  if (getWiseHudModeActive()) return false;
  return isDocumentHidden();
}

/** 窗口 hidden 时仍须解析 Hub 的行（权限 / 追问 / init 等）。 */
function streamLineNeedsHubWhileHidden(line: string): boolean {
  return (
    line.includes("control_request") ||
    line.includes("sdk_control_request") ||
    line.includes("AskUserQuestion") ||
    line.includes('"can_use_tool"') ||
    line.includes("ExitPlanMode")
  );
}

function streamLineMayInit(line: string): boolean {
  return (
    line.includes('"init"') ||
    line.includes("system.init") ||
    line.includes("_session\"") ||
    line.includes("cursor_agent") ||
    line.includes("thread_status_changed") ||
    line.includes("thread_name_updated")
  );
}

let hiddenUiFlushHandler: (() => void) | null = null;
let hiddenUiVisibilityListenerReady = false;

function ensureHiddenUiVisibilityListener(): void {
  if (hiddenUiVisibilityListenerReady || typeof document === "undefined") return;
  hiddenUiVisibilityListenerReady = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      hiddenUiFlushHandler?.();
    }
  });
  subscribeWiseHudMode(() => {
    if (!getWiseHudModeActive()) {
      hiddenUiFlushHandler?.();
    }
  });
}

export function createClaudeStreamRuntime(deps: RuntimeDeps) {
  const {
    sessionsRef,
    streamingTargetIdRef,
    sessionIdMapRef,
    lastStreamLineBySessionRef,
    lastStreamTextBySessionRef,
    lastUserSendNonceRef,
    assistantStreamTextByTabRef,
    setSessions,
    ingestAskUserQuestionFromMessageParts,
    ingestStreamAssistText,
    ingestTodosFromSessionMessages,
    finalizeTodosAfterSuccessfulTurn,
    migrateSessionKey,
    notifyCompletion,
    resolveTabIdForClaudeStream,
    resolveTabIdFromCompletePayload,
    resolveSuccessFromCompletePayload,
    onClaudeSessionIdAssigned,
    reloadTranscriptFromDisk,
    expectedTurnNonceByTabIdRef,
    resolveSessionExecutionEngine,
    onStreamActivity,
    onHookStreamActivity,
    isMultiPaneRef,
  } = deps;

  const deferredStreamTabIds = new Set<string>();
  const deferredSystemErrors: Array<{ tid: string; msg: string }> = [];
  const deferredStderrErrors: Array<{ tid: string; msg: string }> = [];
  const pendingOneshotCompletes = new Map<
    string,
    { payload: unknown; turnNonce: number; payloadSuccess: boolean; storedAt: number }
  >();
  const pendingOneshotWatchdogTimers = new Map<string, number[]>();
  const DEFERRED_MAX = 256;

  const pendingStreamSessionUpdaters: StreamSessionUpdate[] = [];
  let streamSessionFlushRaf: number | null = null;
  /** content_block_start 与下一 delta 分行到达时，暂存 merge 边界标记。 */
  const pendingMergeOptionsByTabRef = new Map<string, MergeAssistantPartsOptions>();

  /** 按本批 part 类型选择性消费 pending 边界标志：startNewTextBlock 只被 text part 消费、
   *  startNewReasoningBlock 只被 reasoning part 消费。类型不匹配的批次（如纯 tool_use）不吞掉
   *  标志，避免 content_block_start(text) 后先到的 tool/reasoning updater 误删边界致总结并段。 */
  function takePendingMergeOptions(
    tid: string,
    partTypes: Array<MessagePart["type"]>,
  ): MergeAssistantPartsOptions | undefined {
    const pending = pendingMergeOptionsByTabRef.get(tid);
    if (!pending) return undefined;
    const wanted = new Set(partTypes);
    const options: MergeAssistantPartsOptions = {};
    if (pending.startNewTextBlock && wanted.has("text")) {
      options.startNewTextBlock = true;
      pending.startNewTextBlock = false;
    }
    if (pending.startNewReasoningBlock && wanted.has("reasoning")) {
      options.startNewReasoningBlock = true;
      pending.startNewReasoningBlock = false;
    }
    if (!pending.startNewTextBlock && !pending.startNewReasoningBlock) {
      pendingMergeOptionsByTabRef.delete(tid);
    }
    const hasAny = options.startNewTextBlock === true || options.startNewReasoningBlock === true;
    return hasAny ? options : undefined;
  }

  function stashPendingMergeOptions(
    tid: string,
    flags: Pick<MergeAssistantPartsOptions, "startNewTextBlock" | "startNewReasoningBlock">,
  ): void {
    if (!flags.startNewTextBlock && !flags.startNewReasoningBlock) return;
    const prev = pendingMergeOptionsByTabRef.get(tid) ?? {};
    pendingMergeOptionsByTabRef.set(tid, {
      startNewTextBlock: prev.startNewTextBlock || flags.startNewTextBlock,
      startNewReasoningBlock: prev.startNewReasoningBlock || flags.startNewReasoningBlock,
    });
  }

  function applyPendingStreamSessionUpdates(
    prev: ClaudeSession[],
    updaters: StreamSessionUpdate[],
  ): ClaudeSession[] {
    return applyStreamSessionBatch(prev, updaters);
  }

  function flushPendingStreamSessionUpdates(opts?: { immediate?: boolean }): void {
    if (streamSessionFlushRaf !== null) {
      window.cancelAnimationFrame(streamSessionFlushRaf);
      streamSessionFlushRaf = null;
    }
    if (pendingStreamSessionUpdaters.length === 0) return;
    const updaters = pendingStreamSessionUpdaters.splice(0);
    const run = (prev: ClaudeSession[]) => applyPendingStreamSessionUpdates(prev, updaters);
    if (opts?.immediate) {
      setSessions(run);
      return;
    }
    startTransition(() => {
      setSessions(run);
    });
  }

  function flushPendingStreamSessionUpdatesSync(): void {
    flushPendingStreamSessionUpdates({ immediate: true });
  }

  function schedulePendingStreamSessionFlush(): void {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      if (streamSessionFlushRaf !== null) {
        window.cancelAnimationFrame(streamSessionFlushRaf);
        streamSessionFlushRaf = null;
      }
      flushPendingStreamSessionUpdates({ immediate: true });
      return;
    }
    if (streamSessionFlushRaf !== null) return;
    streamSessionFlushRaf = window.requestAnimationFrame(() => {
      streamSessionFlushRaf = null;
      flushPendingStreamSessionUpdates();
    });
  }

  function enqueueStreamSessionUpdate(updater: StreamSessionUpdate): void {
    pendingStreamSessionUpdaters.push(updater);
    schedulePendingStreamSessionFlush();
  }

  function buildStreamSessionUpdater(
    tid: string,
    dedupedParts: MessagePart[],
    isInit: boolean,
    realSessionId: string | null,
    mergeOptions?: MergeAssistantPartsOptions,
  ): StreamSessionUpdate {
    return {
      tid,
      apply: (s) => {
        let updated = { ...s };
        if (isInit && realSessionId) {
          sessionIdMapRef.current.set(tid, realSessionId);
          onClaudeSessionIdAssigned?.(tid, realSessionId);
          // 普通会话也保留 wise tab id（session.id 不变），仅更新 claudeSessionId。
          // 避免首发会话 session.id 从临时 tabId 迁移到 realSessionId 引发左栏重渲染
          // 与 key={session.id} 聊天区 remount（致输入框失焦）。worker 会话一直走此路径。
          updated = { ...updated, claudeSessionId: realSessionId };
        }
        if (dedupedParts.length > 0 && !isInit) {
          const { toolResults, streamParts } = partitionStreamMessageParts(dedupedParts);
          // 边界标志按本批 part 类型选择性消费（见 takePendingMergeOptions），
          // 类型不匹配的批次不吞标志，text/reasoning 边界标志保留给后续匹配批次。
          const effectiveMergeOptions =
            mergeOptions ??
            takePendingMergeOptions(tid, streamParts.map((p) => p.type));
          if (toolResults.length > 0) {
            updated = applyToolResultPartsToSession(updated, toolResults);
          }
          if (streamParts.length > 0) {
            updated = appendAssistantStreamParts(updated, streamParts, effectiveMergeOptions);
          }
          // TodoWrite / ExitPlanMode 状态来自工具 part；正文与思考 delta 不改变它们。
          // 避免逐 token 扫描整个 transcript，工具调用及结果仍在同一批更新中处理。
          if (dedupedParts.some((part) => part.type === "tool_use")) {
            ingestTodosFromSessionMessages(tid, updated.messages);
          }
        }
        return updated;
      },
    };
  }
  /** 优先精确匹配 tab `id`，仅无精确命中时才回退 `claudeSessionId`，避免同 claudeSessionId 串台。 */
  function findTargetSession(
    sessions: readonly ClaudeSession[],
    targetId: string,
  ): ClaudeSession | undefined {
    const trimmed = targetId.trim();
    if (!trimmed) return undefined;
    return (
      sessions.find((s) => s.id === trimmed) ??
      sessions.find((s) => s.claudeSessionId === trimmed)
    );
  }

  function mapTargetSession(
    sessions: ClaudeSession[],
    targetId: string,
    updater: (session: ClaudeSession) => ClaudeSession,
  ): ClaudeSession[] {
    const trimmed = targetId.trim();
    if (!trimmed) return sessions;
    const hasExactId = sessions.some((s) => s.id === trimmed);
    let changed = false;
    const next = sessions.map((s) => {
      const matched = hasExactId ? s.id === trimmed : s.claudeSessionId === trimmed;
      if (!matched) return s;
      const updated = updater(s);
      if (updated !== s) changed = true;
      return updated;
    });
    return changed ? next : sessions;
  }

  /** 末条 assistant 是否已有可见 text part（用于 result 全文跳过注入判定）。 */
  function lastAssistantHasVisibleTextPart(tid: string): boolean {
    const s = findTargetSession(sessionsRef.current, tid);
    if (!s) return false;
    const last = s.messages[s.messages.length - 1];
    if (!last || last.role !== "assistant") return false;
    return (last.parts ?? []).some((p) => p.type === "text" && p.text.trim().length > 0);
  }
  /** 末条 assistant 的当前 parts（用于 result 全文与现有 text 前缀对齐）。 */
  function lastAssistantParts(tid: string): MessagePart[] {
    const s = findTargetSession(sessionsRef.current, tid);
    if (!s) return [];
    const last = s.messages[s.messages.length - 1];
    if (!last || last.role !== "assistant") return [];
    return last.parts ?? [];
  }
  function pushDeferred<T>(arr: T[], item: T): void {
    if (arr.length >= DEFERRED_MAX) arr.shift();
    arr.push(item);
  }

  function pushDeferredSystemError(tid: string, msg: string): void {
    const last = deferredSystemErrors[deferredSystemErrors.length - 1];
    if (last?.tid === tid && last?.msg === msg) return;
    pushDeferred(deferredSystemErrors, { tid, msg });
  }

  function looksLikeClaudeUuid(s: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
  }

  function reloadTranscriptForTab(tid: string): void {
    if (!reloadTranscriptFromDisk) return;
    const session = findTargetSession(sessionsRef.current, tid);
    if (!session) return;
    const stableTabId = session.id;
    const repo = session.repositoryPath?.trim() ?? "";
    const tidTrim = tid.trim();
    const engine = resolveSessionExecutionEngine?.(session) ?? session.executionEngine ?? "claude";
    const tabKeyedDiskEngine =
      engine === "cursor" ||
      engine === "codebuddy" ||
      engine === "opencode" ||
      engine === "deepseek" ||
      engine === "codex-rpc";
    const ccid =
      session.claudeSessionId?.trim() ||
      sessionIdMapRef.current.get(stableTabId)?.trim() ||
      sessionIdMapRef.current.get(tidTrim)?.trim() ||
      (looksLikeClaudeUuid(tidTrim) ? tidTrim : "") ||
      (tabKeyedDiskEngine ? stableTabId : "");
    if (!repo || !ccid) return;
    void reloadTranscriptFromDisk({ tabId: stableTabId, repositoryPath: repo, claudeSessionId: ccid });
  }

  function flushHiddenUiIfNeeded(): void {
    if (isDocumentHidden()) return;

    for (const { tid, msg } of deferredSystemErrors) {
      setSessions((prev) => appendSystemMessageBySessionOrClaudeId(prev, tid, msg));
    }
    deferredSystemErrors.length = 0;

    for (const { tid, msg } of deferredStderrErrors) {
      setSessions((prev) => appendSystemMessageBySessionOrClaudeId(prev, tid, msg));
    }
    deferredStderrErrors.length = 0;

    for (const tid of deferredStreamTabIds) {
      reloadTranscriptForTab(tid);
    }
    deferredStreamTabIds.clear();
  }

  hiddenUiFlushHandler = flushHiddenUiIfNeeded;
  ensureHiddenUiVisibilityListener();

  /** 多标签并行时：定向通道优先锁定发送时的 `stableTabId`，防止 `lineSid` 在共享 `claudeSessionId` 时把输出劫持到其它标签。 */
  function handleOutputForSendTab(
    stableTabId: string,
    payload: unknown,
  ) {
    const line = typeof payload === "string" ? payload : JSON.stringify(payload);
    const parsed = safeJsonParse(line);
    const lineSid = parseStreamLineSessionIdFromParsed(parsed);
    const exactTab = sessionsRef.current.find((s) => s.id === stableTabId);
    let tid: string | null = exactTab?.id ?? null;
    if (!tid) {
      const mapped = sessionIdMapRef.current.get(stableTabId) ?? stableTabId;
      tid = resolveTabIdForClaudeStream(sessionsRef.current, lineSid, mapped);
      if (!tid) {
        tid = resolveTabIdForClaudeStream(sessionsRef.current, null, stableTabId);
      }
    }
    if (!tid) return;
    onStreamActivity?.(tid);
    applyOutputLine(tid, line, parsed);
  }

  function applyOutputLine(
    tid: string,
    line: string,
    parsed: unknown,
  ) {
    recordLiveEngineOutput(tid, parsed);
    const metricType = parsed && typeof parsed === "object" ? (parsed as { type?: string }).type : undefined;
    const eventType = metricType === "stream_event" ? (parsed as { event?: { type?: string } }).event?.type : undefined;
    if (metricType === "result" || metricType === "assistant" || metricType === "wise_engine_metrics" || eventType === "message_start" || eventType === "message_delta") {
      const metricSession = findTargetSession(sessionsRef.current, tid);
      if (metricSession) recordEngineUsage(metricSession, resolveSessionExecutionEngine?.(metricSession) ?? metricSession.executionEngine ?? "claude", parsed);
    }
    if (metricType === "wise_engine_metrics") return;
    const hidden = shouldDeferClaudeStreamUi();
    const now = Date.now();

    if (hidden && !streamLineNeedsHubWhileHidden(line) && !streamLineMayInit(line)) {
      deferredStreamTabIds.add(tid);
      const systemErrMsg = extractSystemErrorMessageFromParsed(parsed);
      if (systemErrMsg) {
        pushDeferredSystemError(tid, systemErrMsg);
      }
      const resultErrMsg = extractResultErrorMessageFromParsed(parsed);
      if (resultErrMsg) {
        pushDeferredSystemError(
          tid,
          formatClaudeResultErrorForSessionUi(resultErrMsg),
        );
      }
      return;
    }

    const lineForDedup = line.length > 8192 ? line.slice(-8192) : line;
    const prevLine = lastStreamLineBySessionRef.current.get(tid);
    if (prevLine && prevLine.line === lineForDedup && now - prevLine.at < 1500) {
      return;
    }
    lastStreamLineBySessionRef.current.set(tid, { line: lineForDedup, at: now });
    if (!hidden || streamLineNeedsHubWhileHidden(line)) {
      ingestClaudeStreamLineForHubParsed(tid, parsed);
    }
    if (isHookStartedFromParsed(parsed)) {
      onHookStreamActivity?.(tid);
    }
    const systemErrMsg = extractSystemErrorMessageFromParsed(parsed);
    if (systemErrMsg) {
      if (shouldDeferClaudeStreamUi()) {
        pushDeferredSystemError(tid, systemErrMsg);
      } else {
        setSessions((prev) => appendSystemMessageBySessionOrClaudeId(prev, tid, systemErrMsg));
      }
    }
    const resultErrMsg = extractResultErrorMessageFromParsed(parsed);
    if (resultErrMsg) {
      const formatted = formatClaudeResultErrorForSessionUi(resultErrMsg);
      if (shouldDeferClaudeStreamUi()) {
        pushDeferred(deferredSystemErrors, { tid, msg: formatted });
      } else {
        setSessions((prev) => appendSystemMessageBySessionOrClaudeId(prev, tid, formatted));
      }
    }
    if (shouldClearCodexResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    if (shouldClearOpencodeResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    if (shouldClearQoderResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    if (shouldClearAntigravityResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    if (shouldClearDeepseekResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    if (shouldClearCodebuddyResumeSessionFromParsed(parsed)) {
      onStreamActivity?.(tid);
      setSessions((prev) => mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: null })));
    }
    const codexResumeSessionId = extractCodexResumeSessionIdFromParsed(parsed);
    if (codexResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: codexResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, codexResumeSessionId);
    }
    const opencodeResumeSessionId = extractOpencodeResumeSessionIdFromParsed(parsed);
    if (opencodeResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: opencodeResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, opencodeResumeSessionId);
    }
    const qoderResumeSessionId = extractQoderResumeSessionIdFromParsed(parsed);
    if (qoderResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: qoderResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, qoderResumeSessionId);
    }
    const antigravityResumeSessionId = extractAntigravityResumeSessionIdFromParsed(parsed);
    if (antigravityResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: antigravityResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, antigravityResumeSessionId);
    }
    const deepseekResumeSessionId = extractDeepseekResumeSessionIdFromParsed(parsed);
    if (deepseekResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: deepseekResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, deepseekResumeSessionId);
    }
    const codebuddyResumeSessionId = extractCodebuddyResumeSessionIdFromParsed(parsed);
    if (codebuddyResumeSessionId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: codebuddyResumeSessionId })),
      );
      onClaudeSessionIdAssigned?.(tid, codebuddyResumeSessionId);
    }
    const cursorAgentId = extractCursorAgentIdFromParsed(parsed);
    if (cursorAgentId) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: cursorAgentId })),
      );
      onClaudeSessionIdAssigned?.(tid, cursorAgentId);
    }
    // Codex `thread/status/changed`：归一化后的 running/error 状态同步到会话（仅提升，不覆盖 completed）。
    const threadStatusChanged = extractThreadStatusChangedFromParsed(parsed);
    if (threadStatusChanged) {
      onStreamActivity?.(tid);
      const nextStatus = threadStatusChanged.status as ClaudeSession["status"];
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) => (s.status === nextStatus ? s : { ...s, status: nextStatus })),
      );
    }
    // Codex `thread/name/updated`：更新线程名（落盘随 tabs 持久化，侧栏标题优先使用）。
    const threadNameUpdated = extractThreadNameUpdatedFromParsed(parsed);
    if (threadNameUpdated) {
      onStreamActivity?.(tid);
      setSessions((prev) =>
        mapTargetSession(prev, tid, (s) =>
          s.threadName === threadNameUpdated.name ? s : { ...s, threadName: threadNameUpdated.name },
        ),
      );
    }
    // Codex `thread/goal/*`：目标快照投影到 per-tab store，供 /goal status 使用。
    const threadGoalUpdated = extractThreadGoalUpdatedFromParsed(parsed);
    if (threadGoalUpdated) {
      setCodexThreadGoalSnapshot(tid, threadGoalUpdated.goal);
    }
    const threadGoalCleared = extractThreadGoalClearedFromParsed(parsed);
    if (threadGoalCleared) {
      setCodexThreadGoalSnapshot(tid, null);
    }
    const {
      parts,
      isInit,
      sessionId: realSessionId,
      isResultFullText,
      startNewTextBlock,
      startNewReasoningBlock,
    } = extractPartsFromParsed(parsed);
    if (startNewTextBlock || startNewReasoningBlock) {
      stashPendingMergeOptions(tid, { startNewTextBlock, startNewReasoningBlock });
    }
    const sanitizedParts: MessagePart[] = parts.flatMap((part): MessagePart[] => {
      if (part.type !== "text") return [part];
      const cleaned = stripClaudeHarnessInjectedStreamText(part.text);
      if (!cleaned || isClaudeHarnessInjectedStreamText(cleaned)) return [];
      if (cleaned === part.text) return [part];
      return [{ type: "text", text: cleaned }];
    });
    const dedupedParts = sanitizedParts.filter((part) => {
      if (part.type !== "text") return true;
      const normalized = part.text.trim();
      if (normalized.length < 12) return true;
      const prevText = lastStreamTextBySessionRef.current.get(tid);
      if (prevText && prevText.text === normalized && now - prevText.at < 1500) {
        return false;
      }
      lastStreamTextBySessionRef.current.set(tid, { text: normalized, at: now });
      return true;
    });
    if (dedupedParts.length > 0) {
      ingestAskUserQuestionFromMessageParts(tid, dedupedParts);
    }

    if (!hidden) {
      const prevAssist = assistantStreamTextByTabRef.current.get(tid) ?? "";
      // reasoning 不入缓冲：该缓冲唯一用途是 complete 时作为 previewRaw 的 fromRef 源（验收/通知/
      // 兜底均需纯 text 正文）。混入思考会让 previewRaw 三源取最长时被思考文本污染（思考常比正文长），
      // appendAssistantPreviewTextMessage 会把思考当正文追加 -> 刷新走磁盘态（reasoning 独立 part
      // 不混入 text）才收敛。思考已独立进末条 reasoning part，无需进此缓冲。
      const incomingText = dedupedParts
        .filter((p): p is Extract<MessagePart, { type: "text" }> => p.type === "text")
        .map((p) => p.text)
        .join("");
      // result 事件给整轮权威文本：覆盖缓冲对齐权威，避免与 delta 累积翻倍（详见纯函数注释）。
      const nextAssist = computeAssistantStreamBufferText(
        prevAssist,
        incomingText,
        isResultFullText === true,
      );
      if (nextAssist !== prevAssist) {
        assistantStreamTextByTabRef.current.set(tid, capAssistantStreamBufferText(nextAssist));
      }
      // dock 线索解析（todos/followups 等，hub 内部按 content 去重幂等）：
      // result 事件整轮文本完整解析（确保跨片段 dock 线索不丢）；delta 事件增量解析每个 text part。
      if (isResultFullText === true) {
        if (incomingText) ingestStreamAssistText(tid, incomingText);
      } else {
        for (const part of dedupedParts) {
          if (part.type === "text" && part.text) {
            ingestStreamAssistText(tid, part.text);
          }
        }
      }
    }

    const hasStreamUiUpdate = dedupedParts.length > 0 && !isInit;
    const mustPublishInit = Boolean(isInit && realSessionId);
    // result 全文 reconcile 依赖末条 assistant「已流」text parts 的前缀对齐。text_delta 走 rAF 异步 flush
    // （enqueueStreamSessionUpdate -> schedulePendingStreamSessionFlush），result 事件到达时最后一批
    // delta 的 updater 可能仍在 pendingStreamSessionUpdaters 未 flush，sessionsRef.current 滞后 -> existingText
    // 缺尾 -> tail 误算成「已流过的文本」，随后该 delta updater 与 tail updater 都 flush -> 该段翻倍。
    // streaming-resident 无磁盘重载，翻倍持续；手动刷新走磁盘态（正确）即「实时乱、刷新后规整」。
    // 先同步 flush 待应用 delta，让 ref 反映真实已流内容再 reconcile。
    if (isResultFullText === true) {
      flushPendingStreamSessionUpdatesSync();
    }
    let resultMergeOptions: MergeAssistantPartsOptions | undefined;
    let effectiveParts: MessagePart[];
    if (isResultFullText === true) {
      const existingParts = lastAssistantParts(tid);
      const hasText = lastAssistantHasVisibleTextPart(tid);
      effectiveParts = reconcileResultFullTextParts({
        resultParts: dedupedParts,
        existingParts,
        lastAssistantHasText: hasText,
      });
      // reconcile 在「仅空白差异」时返回整段 resultParts；必须 replace，不能当增量拼接。
      if (
        effectiveParts.length > 0 &&
        hasText &&
        sameAssistantTextIgnoringWhitespace(
          assistantTextJoinedFromParts(effectiveParts),
          assistantTextJoinedFromParts(existingParts),
        )
      ) {
        resultMergeOptions = { replaceAllText: true };
      }
    } else {
      effectiveParts = dedupedParts;
    }
    const hasEffectiveUpdate = effectiveParts.length > 0 && !isInit;
    if (hidden && hasStreamUiUpdate && !mustPublishInit) {
      deferredStreamTabIds.add(tid);
    } else if (mustPublishInit) {
      flushPendingStreamSessionUpdatesSync();
      const update = buildStreamSessionUpdater(tid, effectiveParts, isInit, realSessionId, resultMergeOptions);
      setSessions((prev) => applyStreamSessionBatch(prev, [update]));
    } else if (hasEffectiveUpdate) {
      enqueueStreamSessionUpdate(
        buildStreamSessionUpdater(tid, effectiveParts, false, null, resultMergeOptions),
      );
      scheduleTryFinalizePendingOneshotComplete(tid);
    }

    if (isInit && realSessionId) {
      // session.id 不迁移：assistBuffer key 已是 tid（=session.id）无需迁移；
      // onSessionTabIdMigrated 不再调用，binding/extraPanes/composerRefocus 等下游迁移均不需要。
      // migrateSessionKey 保留（与 worker 一致）：bucket 搬迁后 init 后 ingestion 在 tid 重建。
      migrateSessionKey(tid, realSessionId);
    }
  }

  function handleOutput(payload: unknown) {
    const refTid = streamingTargetIdRef.current;
    if (!refTid) return;
    const line = typeof payload === "string" ? payload : JSON.stringify(payload);
    const parsed = safeJsonParse(line);
    const lineSid = parseStreamLineSessionIdFromParsed(parsed);
    if (isMultiPaneRef?.current) {
      // 多屏并行：禁用 streamingTargetIdRef 单值兜底（后发送窗格会覆盖 ref 导致串屏），
      // 仅按行内 session_id 匹配真实会话，匹配不到则丢弃。定向 invocation/session 通道不受影响。
      if (!lineSid) return;
      const tid = resolveTabIdForClaudeStream(sessionsRef.current, lineSid, null);
      if (!tid) return;
      onStreamActivity?.(tid);
      applyOutputLine(tid, line, parsed);
      return;
    }
    // 单屏兜底：全局 claude-output 通道被所有主窗口共享监听（仅 attach 失败时后端才发全局通道），
    // 非聚焦窗口消费会把本窗口输出灌入活动会话造成跨窗口串流，故加焦点守卫。
    // 不直接委托给 handleOutputForSendTab（定向通道会锁死 stableTabId），而是交由
    // resolveTabIdForClaudeStream 按 lineSid 优先路由真实会话、并拦截不属于 refTid 的外来 lineSid。
    if (!shouldAcceptBackgroundClaudeStream()) return;
    const mapped = sessionIdMapRef.current.get(refTid) ?? refTid;
    const tid = resolveTabIdForClaudeStream(sessionsRef.current, lineSid, mapped);
    if (!tid) return;
    onStreamActivity?.(tid);
    applyOutputLine(tid, line, parsed);
  }

  function clearAssistBufferKeysForTab(session: ClaudeSession | undefined, tid: string) {
    assistantStreamTextByTabRef.current.delete(tid);
    if (session) {
      assistantStreamTextByTabRef.current.delete(session.id);
      const cc = session.claudeSessionId?.trim();
      if (cc) assistantStreamTextByTabRef.current.delete(cc);
    }
  }

  function clearPendingOneshotComplete(tid: string): void {
    pendingOneshotCompletes.delete(tid);
    const timers = pendingOneshotWatchdogTimers.get(tid);
    if (timers) {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
      pendingOneshotWatchdogTimers.delete(tid);
    }
  }

  function storePendingOneshotComplete(
    tid: string,
    payload: unknown,
    turnNonce: number,
    payloadSuccess: boolean,
  ): void {
    // 双通道重复完成不能不断延长强制收尾的截止时间。
    if (pendingOneshotCompletes.get(tid)?.turnNonce === turnNonce) return;
    pendingOneshotCompletes.set(tid, {
      payload,
      turnNonce,
      payloadSuccess,
      storedAt: Date.now(),
    });
    const existing = pendingOneshotWatchdogTimers.get(tid);
    if (existing) {
      for (const timer of existing) {
        window.clearTimeout(timer);
      }
    }
    const timers = ONESHOT_DEFERRED_COMPLETE_RETRY_DELAYS_MS.map((delay) =>
      window.setTimeout(() => {
        tryFinalizePendingOneshotComplete(tid);
      }, delay),
    );
    pendingOneshotWatchdogTimers.set(tid, timers);
  }

  function tryFinalizePendingOneshotComplete(tid: string, opts?: { force?: boolean }): void {
    const pending = pendingOneshotCompletes.get(tid);
    if (!pending) return;
    if (!turnNonceStillExpectedForTab(tid, pending.turnNonce)) {
      clearPendingOneshotComplete(tid);
      return;
    }
    const session = findTargetSession(sessionsRef.current, tid);
    if (sessionUsesStreamingConnection(session)) {
      clearPendingOneshotComplete(tid);
      return;
    }
    flushPendingStreamSessionUpdatesSync();
    const live = findTargetSession(sessionsRef.current, tid) ?? session;
    const messages = live?.messages ?? [];
    const deferredForMs = Date.now() - pending.storedAt;
    const shouldFinalize =
      opts?.force === true ||
      !shouldDeferOneshotTurnComplete(messages, pending.payloadSuccess) ||
      shouldForceFinalizeDeferredOneshotComplete(messages, deferredForMs);
    if (!shouldFinalize) return;
    clearPendingOneshotComplete(tid);
    applySessionComplete(tid, pending.payload, pending.turnNonce, { force: true });
  }

  function scheduleTryFinalizePendingOneshotComplete(tid: string): void {
    if (!pendingOneshotCompletes.has(tid)) return;
    window.queueMicrotask(() => {
      flushPendingStreamSessionUpdatesSync();
      tryFinalizePendingOneshotComplete(tid);
    });
  }

  function turnNonceStillExpectedForTab(tabId: string, turnNonce: number): boolean {
    const map = expectedTurnNonceByTabIdRef?.current;
    if (!map) return false;
    const session = findTargetSession(sessionsRef.current, tabId);
    const keys = new Set<string>([tabId]);
    if (session?.id) keys.add(session.id);
    const cc = session?.claudeSessionId?.trim();
    if (cc) keys.add(cc);
    for (const key of keys) {
      if (map.get(key) === turnNonce) return true;
    }
    return false;
  }

  /** 消费本轮 expected nonce：同一 nonce 的 complete 只接受一次投递。双通道（session + invocation）
   *  同时送达同一 complete 时，第二次经 shouldApplyClaudeTurnComplete(false) 被拦截，
   *  避免重复 finalize + notifyCompletion。 */
  function consumeExpectedTurnNonceForTab(tabId: string, turnNonce: number): void {
    const map = expectedTurnNonceByTabIdRef?.current;
    if (!map) return;
    const session = findTargetSession(sessionsRef.current, tabId);
    const keys = new Set<string>([tabId]);
    if (session?.id) keys.add(session.id);
    const cc = session?.claudeSessionId?.trim();
    if (cc) keys.add(cc);
    for (const key of keys) {
      if (map.get(key) === turnNonce) map.delete(key);
    }
  }

  function applySessionComplete(
    tid: string,
    payload: unknown,
    turnNonce: number,
    opts?: { force?: boolean },
  ): boolean {
    const session = findTargetSession(sessionsRef.current, tid);
    const executionEngine = session
      ? (resolveSessionExecutionEngine?.(session) ?? "claude")
      : "claude";
    if (isStaleClaudeCompleteForSession(session, payload)) {
      return false;
    }
    const awaitingThisTurn = turnNonceStillExpectedForTab(tid, turnNonce);
    if (!shouldApplyClaudeTurnComplete(awaitingThisTurn)) {
      return false;
    }
    if (session) { finalizeEngineUsage(session); clearLiveEngineRate(session.id); }
    const streamingResident = sessionUsesStreamingConnection(session);
    const payloadSuccess = resolveSuccessFromCompletePayload(payload);
    const buf = assistantStreamTextByTabRef.current;
    const chunks = [
      (buf.get(tid) ?? "").trim(),
      session ? (buf.get(session.id) ?? "").trim() : "",
      session?.claudeSessionId?.trim() ? (buf.get(session.claudeSessionId.trim()) ?? "").trim() : "",
    ];
    const fromRef = chunks.reduce((best, cur) => (cur.length > best.length ? cur : best), "");
    const fromMessages = extractLastAssistantPlainText(session).trim();
    const structuredVerdict = extractStructuredVerdictFromCompletePayload(payload);
    flushPendingStreamSessionUpdatesSync();
    const sessionAfterFlush = findTargetSession(sessionsRef.current, tid) ?? session;
    const fromAfterFlush = extractLastAssistantPlainText(sessionAfterFlush).trim();
    // 流式缓冲与 messages 偶发不同步时，取最长正文兜底，避免验收解析拿不到回复。
    const previewRaw = [fromRef, fromMessages, fromAfterFlush].reduce(
      (best, cur) => (cur.length > best.length ? cur : best),
      "",
    );
    const noAssistantReply = previewRaw.length === 0;
    const flushedMessages = sessionAfterFlush?.messages ?? [];
    const hasVisibleTextReply = fromAfterFlush.length > 0;
    if (
      !streamingResident &&
      !opts?.force &&
      shouldDeferOneshotTurnComplete(flushedMessages, payloadSuccess)
    ) {
      storePendingOneshotComplete(tid, payload, turnNonce, payloadSuccess);
      return false;
    }
    clearPendingOneshotComplete(tid);
    pendingMergeOptionsByTabRef.delete(tid);
    clearAssistBufferKeysForTab(session, tid);
    // 仅 text 正文可抵消迟到 cancel；思考块 / 工具块不算「已完成」。
    // CLI 已明确 success=false（如工具调用解析失败）时，局部思考/工具进度不算成功回合。
    const uiSuccess = isExplicitClaudeCompleteFailure(payload)
      ? false
      : payloadSuccess ||
        (hasVisibleTextReply &&
          !isClaudeToolCallParseFailureText(previewRaw) &&
          !isClaudeToolCallParseFailureText(fromAfterFlush));
    // 终态必须在后台也同步提交；先消费 nonce，防止完成回调重入导致重复收尾。
    consumeExpectedTurnNonceForTab(tid, turnNonce);
    setSessions((prev) => {
      const boundCursorAgentId = extractCursorAgentIdFromCompletePayload(payload);
      const sessions = boundCursorAgentId
        ? mapTargetSession(prev, tid, (s) => ({ ...s, claudeSessionId: boundCursorAgentId }))
        : prev;
      const effectiveNoAssistantReply =
        extractLastAssistantPlainText(findTargetSession(sessions, tid)).trim().length === 0;
      const finalized = finalizeSessionAfterComplete({
        sessions,
        targetId: tid,
        success: uiSuccess,
        noAssistantReply: effectiveNoAssistantReply,
        streamingResident,
        executionEngine,
      });
      // finalize 先把 status 置 idle/completed，appendAssistantPreviewTextMessage 的
      // running/connecting 守卫才放行。原顺序（先 append 后 finalize）在会话仍 running 时
      // append 恒被守卫拒绝为 no-op，「防闪空」兜底永不触发。append 移到 finalize 后真正补气泡。
      return uiSuccess && previewRaw
        ? appendAssistantPreviewTextMessage(finalized, tid, previewRaw)
        : finalized;
    });
    if (uiSuccess && session) {
      finalizeTodosAfterSuccessfulTurn(session.id, session.messages);
    }
    // 需求自动派发联动：会话成功完成，且执行结果表明需求确实被处理
    // （有实际执行动作、最终回复未声明无法完成）时，才把关联需求标记为「待验证」。
    const linkedRequirementId = sessionAfterFlush?.requirementId ?? session?.requirementId;
    const requirementProcessed = requirementTurnResultProcessed({
      messages: sessionAfterFlush?.messages ?? session?.messages ?? [],
      previewRaw,
    });
    if (linkedRequirementId) {
      recordRequirementExecution(sessionAfterFlush ?? session, uiSuccess ? (requirementProcessed ? "processed" : "incomplete") : "failed", previewRaw);
      if (uiSuccess && requirementProcessed) {
        void markWorkspaceRequirementVerifying(linkedRequirementId);
      } else {
        // 失败、取消或仅文字回复都不应停留在「待验证」；恢复待办以便重新派发。
        void markWorkspaceRequirementOpen(linkedRequirementId);
        if (uiSuccess) {
          console.info(
            "[WorkspaceRequirements] 会话执行完成但执行结果未表明需求被处理，恢复待办：",
            linkedRequirementId,
          );
        }
      }
    }
    // 多员工/多会话并行时：仅当「当前仍指向本会话」时才清空，避免误清其它仍在流式中的标签
    const refT = streamingTargetIdRef.current;
    if (
      refT !== null &&
      (refT === tid ||
        (session && (refT === session.id || refT === session.claudeSessionId?.trim())))
    ) {
      streamingTargetIdRef.current = null;
    }

    const shouldTryDiskReload =
      reloadTranscriptFromDisk &&
      (uiSuccess ||
        (noAssistantReply &&
          session != null &&
          (isTerminalWorkerWiseTab(session) ||
            executionEngine === "cursor" ||
            executionEngine === "codebuddy" ||
            executionEngine === "opencode" ||
            executionEngine === "deepseek" ||
            executionEngine === "codex-rpc")));
    if (shouldTryDiskReload) {
      const latestTurnHasAssistant =
        sessionAfterFlush != null &&
        latestTurnHasVisibleAssistantContent(sessionAfterFlush.messages);
      const skipDiskReload =
        uiSuccess &&
        session != null &&
        latestTurnHasAssistant &&
        session.messages.length > 0 &&
        (streamingResident || Boolean(session.diskTranscriptPartial));
      if (!skipDiskReload) {
        const isTerminal = session != null && isTerminalWorkerWiseTab(session);
        const delays =
          isTerminal && !latestTurnHasAssistant ? [400, 1200, 2800] : [120];
        for (const delay of delays) {
          window.setTimeout(() => {
            const live = findTargetSession(sessionsRef.current, tid);
            if (
              live &&
              latestTurnHasVisibleAssistantContent(live.messages) &&
              (isTerminal || live.status === "running" || live.status === "connecting")
            ) {
              return;
            }
            reloadTranscriptForTab(tid);
          }, delay);
        }
      }
    }
    notifyCompletion({ tid, success: uiSuccess, nonce: turnNonce, previewRaw, structuredVerdict });
    return true;
  }

  function handleComplete(payload: unknown) {
    const refTid = streamingTargetIdRef.current;
    if (!refTid) return;
    if (isMultiPaneRef?.current) {
      // 多屏并行：complete payload 的 session_id 必须匹配到真实会话才路由，禁用 refTid 兜底，防串屏。
      const payloadTid = resolveTabIdFromCompletePayload(payload, sessionsRef.current, null);
      if (!payloadTid) return;
      const session = findTargetSession(sessionsRef.current, payloadTid);
      // resolveTabIdFromCompletePayload 在 payload 带 sid 时可能返回裸 sid（无会话匹配），需校验为真实会话。
      if (!session) return;
      const mapRef = expectedTurnNonceByTabIdRef?.current;
      const nonceForTurn = resolveExpectedTurnNonceForTab({
        tabId: session.id,
        sessionIdMap: sessionIdMapRef.current,
        nonceByTabId: mapRef ?? new Map(),
        sessions: sessionsRef.current,
        boundNonce: lastUserSendNonceRef.current,
      });
      if (nonceForTurn === undefined) return;
      applySessionComplete(session.id, payload, nonceForTurn);
      return;
    }
    // 单屏兜底：全局 claude-complete 通道被所有主窗口共享监听（attach 失败降级时后端才发全局通道），
    // 非聚焦窗口消费会跨窗口误完结会话（stale complete 二次 finalize），故加焦点守卫。
    if (!shouldAcceptBackgroundClaudeStream()) return;
    const mapped = sessionIdMapRef.current.get(refTid) ?? refTid;
    const resolvedTid = resolveTabIdFromCompletePayload(payload, sessionsRef.current, mapped);
    if (!resolvedTid) return;
    const targetSession = findTargetSession(sessionsRef.current, resolvedTid);
    if (!targetSession) return;
    const mapRef = expectedTurnNonceByTabIdRef?.current;
    const nonceForTurn = resolveExpectedTurnNonceForTab({
      tabId: targetSession.id,
      sessionIdMap: sessionIdMapRef.current,
      nonceByTabId: mapRef ?? new Map(),
      sessions: sessionsRef.current,
      boundNonce: lastUserSendNonceRef.current,
    });
    if (nonceForTurn === undefined) return;
    applySessionComplete(targetSession.id, payload, nonceForTurn);
  }

  function handleCompleteForSendTab(
    stableTabId: string,
    payload: unknown,
    turnNonce: number,
  ): boolean {
    const exactTab = sessionsRef.current.find((s) => s.id === stableTabId);
    let tid: string | null = exactTab?.id ?? null;
    if (!tid) {
      const mapped = sessionIdMapRef.current.get(stableTabId) ?? stableTabId;
      tid = resolveTabIdFromCompletePayload(payload, sessionsRef.current, mapped);
      if (!tid) tid = resolveTabIdFromCompletePayload(payload, sessionsRef.current, stableTabId);
      if (!tid) {
        const session = findTargetSession(sessionsRef.current, mapped);
        tid = session?.id ?? null;
      }
    }
    if (!tid) return false;
    return applySessionComplete(tid, payload, turnNonce);
  }

  function handleError(payload: unknown) {
    const refTid = streamingTargetIdRef.current;
    if (!refTid) return;
    if (isMultiPaneRef?.current) {
      // 多屏并行：error payload 为纯字符串无 session_id，无法可靠路由，丢弃。
      // claude stderr 在 invocation_key 存在时已由后端 suppress 全局 claude-error，
      // 定向 invocation 通道仍会投递 claude-error:invocation:{inv}；codex/cursor/opencode 不 emit claude-error。
      return;
    }
    // 单屏兜底：全局 claude-error 通道被所有主窗口共享监听，非聚焦窗口消费会跨窗口串流错误态，加焦点守卫。
    if (!shouldAcceptBackgroundClaudeStream()) return;
    handleErrorForSendTab(refTid, payload);
  }

  function handleErrorForSendTab(stableTabId: string, payload: unknown) {
    const exactTab = sessionsRef.current.find((s) => s.id === stableTabId);
    const mapped = sessionIdMapRef.current.get(stableTabId) ?? stableTabId;
    const session = exactTab ?? findTargetSession(sessionsRef.current, mapped);
    const tid = session?.id ?? mapped;
    const errorMsg = (typeof payload === "string" ? payload : JSON.stringify(payload)).trim();
    if (!errorMsg) return;
    const fullMsg = `Claude stderr: ${errorMsg}`;
    if (isSystemMessageDisplayNoiseText(fullMsg)) return;
    if (shouldDeferClaudeStreamUi()) {
      pushDeferred(deferredStderrErrors, { tid, msg: fullMsg });
      return;
    }
    setSessions((prev) => appendSystemMessageBySessionOrClaudeId(prev, tid, fullMsg));
  }

  function dispose(): void {
    flushPendingStreamSessionUpdatesSync();
    pendingStreamSessionUpdaters.length = 0;
    if (hiddenUiFlushHandler === flushHiddenUiIfNeeded) {
      hiddenUiFlushHandler = null;
    }
    deferredStreamTabIds.clear();
    deferredSystemErrors.length = 0;
    deferredStderrErrors.length = 0;
    pendingMergeOptionsByTabRef.clear();
    for (const tid of [...pendingOneshotCompletes.keys()]) {
      clearPendingOneshotComplete(tid);
    }
  }

  return {
    handleOutput,
    handleComplete,
    handleError,
    handleOutputForSendTab,
    handleCompleteForSendTab,
    handleErrorForSendTab,
    dispose,
  };
}
