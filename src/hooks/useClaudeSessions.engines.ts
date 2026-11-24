import type { MutableRefObject } from "react";
import { message } from "antd";
import type { ClaudeSession, SessionExecutionEngine } from "../types";
import {
  executeClaudeCode,
  resumeClaudeCode,
  spawnStreamingSession,
  sendStreamingUserMessage,
  closeStreamingSession,
} from "../services/claude";
import { executeCodexCode, executeCodexRpcCode, getCodexAuthStatus } from "../services/codex";
import { promptCodexApiKeyLogin } from "../services/codexAuthGuide";
import { executeOpencodeCode } from "../services/opencode";
import { executeDeepseekCode } from "../services/deepseek";
import { executeCodebuddyCode } from "../services/codebuddy";
import { executeGeminiCode } from "../services/gemini";
import { executeQoderCode } from "../services/qoder";
import { executeAntigravityCode } from "../services/antigravity";
import { executeCursorCode } from "../services/cursorAgentExecution";
import { getCachedDefaultExecutionEngine } from "../services/wiseDefaultConfigStore";
import type { CursorSdkAttachment } from "../services/cursorComposerPrompt";
import { CURSOR_SDK_DEFAULT_MODEL } from "../constants/cursorSdk";
import { resolveCursorLocalModelId } from "../utils/cursorModel";
import { resolveCodexExecModelId } from "../utils/codexModel";
import { resolveCodexResumeSessionId } from "../utils/codexSessionId";
import { resolveOpencodeExecModelId } from "../utils/opencodeModel";
import { resolveOpencodeResumeSessionId } from "../utils/opencodeSessionId";
import { resolveGeminiResumeSessionId } from "../utils/geminiSessionId";
import { formatGeminiModelLabel, resolveGeminiExecModelId } from "../utils/geminiModel";
import { resolveQoderResumeSessionId } from "../utils/qoderSessionId";
import { formatQoderModelLabel, resolveQoderExecModelId } from "../utils/qoderModel";
import { resolveAntigravityResumeSessionId } from "../utils/antigravitySessionId";
import { formatAntigravityModelLabel, resolveAntigravityExecModelId } from "../utils/antigravityModel";
import { formatDeepSeekModelLabel, resolveDeepseekExecModelId } from "../utils/deepseekModel";
import { resolveDeepseekResumeSessionId } from "../utils/deepseekSessionId";
import { formatCodeBuddyModelLabel, resolveCodebuddyExecModelId } from "../utils/codebuddyModel";
import { resolveCodebuddyResumeSessionId } from "../utils/codebuddySessionId";
import { getCachedModelProfileStore } from "../stores/modelProfileStoreCache";
import {
  getCodexRpcReasoningEffort,
  setCodexRpcReasoningEffort,
} from "../stores/codexRpcReasoningEffortStore";
import {
  clearCodexGoalIntent,
  peekCodexGoalIntent,
  takeCodexGoalIntent,
} from "../stores/codexGoalIntentStore";
import {
  codexReasoningEffortLabel,
  normalizeCodexReasoningEffort,
} from "../constants/codexReasoningEffort";
import { resolveCursorResumeAgentId } from "../utils/cursorAgentId";
import {
  sessionUsesStreamingConnection,
  type ClaudeSessionConnectionKind,
} from "../constants/claudeConnection";
import type { ClaudeSpawnCliExtras } from "../services/claudeSpawnExtras";
import { resolveEvolvingHarnessContextForTurn } from "../services/evolvingContextExtras";
import { getCollabSessionBinding } from "../stores/collabSessionSpawnStore";
import { notificationHub } from "../notifications";
import { appendSystemMessageBySessionId } from "../services/claudeSessionState";
import { applySessionDisplayLanguageToPrompt } from "../utils/sessionDisplayLanguagePrompt";
import { applyPageDevelopmentVerificationToPrompt } from "../utils/pageDevelopmentVerificationPrompt";
import { ensureSessionDisplayLanguageLoaded } from "../services/sessionDisplayLanguage";
import {
  CLAUDE_STREAM_RUNTIME_READY_POLL_MS,
  CLAUDE_STREAM_RUNTIME_READY_WAIT_MS,
  attachClaudeInvocationStream,
  attachClaudeSessionStreamForTurn,
  isClaudeConversationMissingError,
  type ClaudeStreamRuntimeHandlers,
} from "./useClaudeSessions.helpers";
import type { UseClaudeSessionsOptions } from "./useClaudeSessions.types";
import {
  applyStreamingProcessReclaim,
  deleteStreamingProcessEntry,
  setStreamingProcessEntry,
  touchStreamingProcessActivity,
  type StreamingProcessActivityEntry,
} from "./useClaudeSessions.streamingReclaim";

export type ClaudeEngineHandlersDeps = {
  dispatchAbortByTabRef: MutableRefObject<Map<string, AbortController>>;
  streamRuntimeRef: MutableRefObject<ClaudeStreamRuntimeHandlers | null>;
  sessionIdMapRef: MutableRefObject<Map<string, string>>;
  sessionsRef: MutableRefObject<ClaudeSession[]>;
  claudeInvocationInflightRef: MutableRefObject<
    Map<string, { tabId: string; detach: () => void }>
  >;
  expectedTurnNonceByTabIdRef: MutableRefObject<Map<string, number>>;
  streamingProcessByTabRef: MutableRefObject<Map<string, { claudeSessionId: string | null }>>;
  streamingProcessActivityByTabRef: MutableRefObject<Map<string, StreamingProcessActivityEntry>>;
  streamingSessionStreamDetachByTabRef: MutableRefObject<Map<string, () => void>>;
  streamingTargetIdRef: MutableRefObject<string | null>;
  defaultConnectionKindRef: MutableRefObject<ClaudeSessionConnectionKind>;
  claudeSessionsOptionsRef: MutableRefObject<UseClaudeSessionsOptions | undefined>;
  detachClaudeInvocationStreamsForTab: (tabSessionId: string) => void;
  keepInvocationStreamAfterTurnComplete: (tabId: string) => boolean;
  resolveSpawnExtrasForClaudePrompt: (
    tabSessionId: string,
    prompt: string,
  ) => Promise<ClaudeSpawnCliExtras | null>;
  commitSessions: (updater: (prev: ClaudeSession[]) => ClaudeSession[]) => void;
  scheduleStreamStallTimer: (tabId: string) => void;
};

export type ClaudeOneshotInvokeParams = {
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
  /** Finish per-turn context planning before sending or spawning. */
  beforeSpawn?: () => Promise<void>;
};

export type ClaudeTurnInvokeParams = ClaudeOneshotInvokeParams & {
  cursorAttachments?: CursorSdkAttachment[];
  codexContextExecutionEngine?: SessionExecutionEngine;
  forceNewClaudeConversation?: boolean;
};

function streamListenerRegistrationError(cause: unknown): Error {
  return Object.assign(new Error("会话事件监听注册失败，请重试发送。"), { cause });
}

async function waitForStreamRuntime(
  streamRuntimeRef: MutableRefObject<ClaudeStreamRuntimeHandlers | null>,
  signal?: AbortSignal,
): Promise<ClaudeStreamRuntimeHandlers> {
  signal?.throwIfAborted();
  if (!streamRuntimeRef.current) {
    const deadline = Date.now() + CLAUDE_STREAM_RUNTIME_READY_WAIT_MS;
    while (!streamRuntimeRef.current && Date.now() < deadline) {
      signal?.throwIfAborted();
      await new Promise<void>((r) => {
        window.setTimeout(r, CLAUDE_STREAM_RUNTIME_READY_POLL_MS);
      });
    }
    signal?.throwIfAborted();
    if (!streamRuntimeRef.current) {
      message.error("流式引擎尚未就绪或初始化超时，请稍后重试发送。");
      throw new Error("Claude stream runtime not ready");
    }
  }
  return streamRuntimeRef.current;
}

export function createClaudeEngineHandlers(deps: ClaudeEngineHandlersDeps) {
  const {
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
  } = deps;

  const assertCanSpawn = (tabId: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const live = sessionsRef.current.find((session) => session.id === tabId);
    if (!live || live.status === "cancelled") throw new Error("会话执行已取消或关闭");
  };

  // The probe has no UI side effects and can overlap listener registration.
  // Capture rejection immediately in case registration fails first.
  const startCodexAuthProbe = () => getCodexAuthStatus().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  const reclaimStreamingProcessesBeforeSpawn = async () => {
    await applyStreamingProcessReclaim({
      reserveSlotForSpawn: true,
      streamingProcessByTab: streamingProcessByTabRef.current,
      activityByTab: streamingProcessActivityByTabRef.current,
      sessions: sessionsRef.current.map((s) => ({ id: s.id, status: s.status })),
      getPendingCount: (tabId) => notificationHub.getBlockingControlPendingCount(tabId),
      detachSessionStream: (tabId) => {
        streamingSessionStreamDetachByTabRef.current.get(tabId)?.();
        streamingSessionStreamDetachByTabRef.current.delete(tabId);
      },
    });
  };

  const runClaudeOneshotWithInvocation = async (params: ClaudeOneshotInvokeParams) => {
    const {
      tabSessionId,
      turnNonce,
      invokeConc,
      repositoryPath,
      prompt,
      modelArg,
      resumeClaudeSid,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    // 新一轮子进程会替换或清空 stdin 映射；上一轮的 AskUserQuestion / 权限弹窗再提交必败
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    const mappedTab = sessionIdMapRef.current.get(tabSessionId);
    if (mappedTab && mappedTab !== tabSessionId) {
      notificationHub.invalidateControlRequestsForSession(mappedTab, "已发起新一轮对话");
    }
    // 配置解析和监听注册相互独立；提前处理拒绝，避免监听失败时产生未处理的 rejection。
    const extrasPromise = resolveSpawnExtrasForClaudePrompt(tabSessionId, prompt).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    // 监听注册成功后才允许启动；独立 invocation 通道避免并行会话共享路由。
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const sk = invokeConc?.concurrencyScopeKey;
    const lim = invokeConc?.concurrencyLimit;
    const extrasResult = await extrasPromise;
    if (!extrasResult.ok) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw extrasResult.error;
    }
    const cliExtras = extrasResult.value;
    const spawnSession = sessionsRef.current.find((s) => s.id === tabSessionId) ?? null;
    const proxyBypassResolver = claudeSessionsOptionsRef.current?.resolveClaudeProxyBypassRef?.current;
    const anthropicProxyBypass =
      spawnSession && proxyBypassResolver ? proxyBypassResolver(spawnSession) : false;
    try {
      await params.beforeSpawn?.();
      assertCanSpawn(tabSessionId, signal);
      if (resumeClaudeSid) {
        try {
          assertCanSpawn(tabSessionId, signal);
          await resumeClaudeCode(
            repositoryPath,
            resumeClaudeSid,
            applyPageDevelopmentVerificationToPrompt(prompt, "claude"),
            modelArg,
            invocationKey,
            "oneshot",
            sk,
            lim,
            cliExtras,
            anthropicProxyBypass,
          );
        } catch (resumeError) {
          if (!isClaudeConversationMissingError(resumeError)) {
            throw resumeError;
          }
          // Claude 侧会话可能已被清理；自动回退到新会话启动，避免用户手动重发。
          assertCanSpawn(tabSessionId, signal);
          await executeClaudeCode(
            repositoryPath,
            applyPageDevelopmentVerificationToPrompt(prompt, "claude"),
            modelArg,
            invocationKey,
            "oneshot",
            sk,
            lim,
            undefined,
            cliExtras,
            anthropicProxyBypass,
          );
        }
      } else {
        assertCanSpawn(tabSessionId, signal);
        await executeClaudeCode(
          repositoryPath,
          applyPageDevelopmentVerificationToPrompt(prompt, "claude"),
          modelArg,
          invocationKey,
          "oneshot",
          sk,
          lim,
          undefined,
          cliExtras,
          anthropicProxyBypass,
        );
      }
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runCodexOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    contextExecutionEngine: SessionExecutionEngine;
    codexResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      contextExecutionEngine,
      codexResumeSessionId,
      forceNewClaudeConversation,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    const authProbe = startCodexAuthProbe();
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const codexModel = resolveCodexExecModelId({
      sessionModel: modelArg,
      contextExecutionEngine,
      store: getCachedModelProfileStore(),
    });
    const codexModelLabel = codexModel?.trim() || "默认";
    const resumeLabel = codexResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `Codex 执行中（${resumeLabel}，模型：${codexModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      const auth = await authProbe;
      assertCanSpawn(tabSessionId, signal);
      if (!auth.ok) throw auth.error;
      if (!auth.value.ready) {
        const currentAuth = await getCodexAuthStatus();
        assertCanSpawn(tabSessionId, signal);
        if (!currentAuth.ready) await promptCodexApiKeyLogin();
      }
      assertCanSpawn(tabSessionId, signal);
      await executeCodexCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "codex"),
        codexModel,
        invocationKey,
        tabSessionId,
        codexResumeSessionId ?? undefined,
        forceNewClaudeConversation === true,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runCodexRpcOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    systemContext?: string;
    addDirs?: string[];
    collabIsolation?: { scopeId: string; mcpConfigPath?: string; allowedTools?: string; readOnly?: boolean };
    modelArg: string | undefined;
    contextExecutionEngine: SessionExecutionEngine;
    codexResumeSessionId?: string | null;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      contextExecutionEngine,
      codexResumeSessionId,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    const authProbe = startCodexAuthProbe();
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const codexModel = resolveCodexExecModelId({
      sessionModel: modelArg,
      contextExecutionEngine,
      store: getCachedModelProfileStore(),
      inheritNativeDefault: true,
    });
    const effort = normalizeCodexReasoningEffort(
      sessionsRef.current.find((s) => s.id === tabSessionId)?.codexReasoningEffort ??
        getCodexRpcReasoningEffort(tabSessionId),
    );
    setCodexRpcReasoningEffort(tabSessionId, effort);
    const codexModelLabel = codexModel?.trim() || "默认";
    const effortLabel = codexReasoningEffortLabel(effort);
    const goalIntent = peekCodexGoalIntent(tabSessionId);
    const resumeLabel = goalIntent
      ? "持久目标"
      : codexResumeSessionId?.trim()
        ? "续接会话"
        : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `Codex 执行中（${resumeLabel}，模型：${codexModelLabel}，推理：${effortLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      const auth = await authProbe;
      assertCanSpawn(tabSessionId, signal);
      if (!auth.ok) throw auth.error;
      if (!auth.value.ready) {
        const currentAuth = await getCodexAuthStatus();
        assertCanSpawn(tabSessionId, signal);
        if (!currentAuth.ready) await promptCodexApiKeyLogin();
      }
      assertCanSpawn(tabSessionId, signal);
      const dispatchedGoalIntent = takeCodexGoalIntent(tabSessionId);
      await executeCodexRpcCode(
        repositoryPath,
        params.systemContext ? prompt : applyPageDevelopmentVerificationToPrompt(prompt, "codex-rpc"),
        codexModel,
        invocationKey,
        tabSessionId,
        codexResumeSessionId ?? undefined,
        effort,
        undefined,
        params.systemContext,
        params.collabIsolation,
        dispatchedGoalIntent ?? undefined,
        params.addDirs,
      );
    } catch (e) {
      clearCodexGoalIntent(tabSessionId);
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runOpencodeOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    contextExecutionEngine: SessionExecutionEngine;
    opencodeResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      opencodeResumeSessionId,
      forceNewClaudeConversation,
    } = params;
    // Composer 选择的模型优先；上下文引擎在 invoke 入口已固定为 opencode。
    void params.contextExecutionEngine;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const opencodeModel = resolveOpencodeExecModelId({
      sessionModel: modelArg,
      contextExecutionEngine: "opencode",
      store: getCachedModelProfileStore(),
    });
    const opencodeModelLabel = opencodeModel?.trim() || "默认";
    const resumeLabel = opencodeResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `OpenCode 执行中（${resumeLabel}，模型：${opencodeModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeOpencodeCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "opencode"),
        opencodeModel,
        invocationKey,
        tabSessionId,
        opencodeResumeSessionId ?? undefined,
        forceNewClaudeConversation === true,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runGeminiOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    geminiResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      geminiResumeSessionId,
      forceNewClaudeConversation,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const geminiModel = resolveGeminiExecModelId(modelArg);
    const geminiModelLabel = formatGeminiModelLabel(modelArg?.trim() || "auto");
    const resumeLabel = geminiResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `Gemini CLI 执行中（${resumeLabel}，模型：${geminiModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeGeminiCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "gemini"),
        geminiModel,
        invocationKey,
        tabSessionId,
        geminiResumeSessionId ?? undefined,
        forceNewClaudeConversation === true,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runQoderOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    qoderResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      qoderResumeSessionId,
      forceNewClaudeConversation,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const qoderModel = resolveQoderExecModelId(modelArg);
    const qoderModelLabel = formatQoderModelLabel(modelArg?.trim() || "auto");
    const resumeLabel = qoderResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `Qoder CLI 执行中（${resumeLabel}，模型：${qoderModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeQoderCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "qoder"),
        qoderModel,
        invocationKey,
        tabSessionId,
        qoderResumeSessionId ?? undefined,
        forceNewClaudeConversation === true,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runAntigravityOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    antigravityResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      antigravityResumeSessionId,
      forceNewClaudeConversation,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const antigravityModel = resolveAntigravityExecModelId(modelArg);
    const antigravityModelLabel = formatAntigravityModelLabel(modelArg?.trim() || "auto");
    const resumeLabel = antigravityResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `Antigravity CLI 执行中（${resumeLabel}，模型：${antigravityModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeAntigravityCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "antigravity"),
        antigravityModel,
        invocationKey,
        tabSessionId,
        antigravityResumeSessionId ?? undefined,
        forceNewClaudeConversation === true,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runDeepseekOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    deepseekResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      deepseekResumeSessionId,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const deepseekModel = resolveDeepseekExecModelId(modelArg);
    const deepseekModelLabel = formatDeepSeekModelLabel(modelArg);
    const resumeLabel = deepseekResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `DeepSeek Harness 执行中（${resumeLabel}，模型：${deepseekModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeDeepseekCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "deepseek"),
        deepseekModel,
        invocationKey,
        tabSessionId,
        deepseekResumeSessionId ?? undefined,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runCodebuddyOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    codebuddyResumeSessionId?: string | null;
    forceNewClaudeConversation?: boolean;
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      codebuddyResumeSessionId,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const codebuddyModel = resolveCodebuddyExecModelId(modelArg);
    const codebuddyModelLabel = formatCodeBuddyModelLabel(modelArg);
    const resumeLabel = codebuddyResumeSessionId?.trim() ? "续接会话" : "新会话";
    commitSessions((prev) =>
      appendSystemMessageBySessionId(
        prev,
        tabSessionId,
        `CodeBuddy 执行中（${resumeLabel}，模型：${codebuddyModelLabel}）…`,
      ),
    );
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeCodebuddyCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "codebuddy"),
        codebuddyModel,
        invocationKey,
        tabSessionId,
        codebuddyResumeSessionId ?? undefined,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runCursorOneshotWithInvocation = async (params: {
    tabSessionId: string;
    turnNonce: number;
    repositoryPath: string;
    prompt: string;
    modelArg: string | undefined;
    cursorAgentId: string | null;
    cursorAttachments?: CursorSdkAttachment[];
  }) => {
    const {
      tabSessionId,
      turnNonce,
      repositoryPath,
      prompt,
      modelArg,
      cursorAgentId,
      cursorAttachments,
    } = params;
    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);
    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    streamingTargetIdRef.current = tabSessionId;
    scheduleStreamStallTimer(tabSessionId);
    commitSessions((prev) =>
      appendSystemMessageBySessionId(prev, tabSessionId, "Cursor 执行中…"),
    );
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;
    const resolvedModel = resolveCursorLocalModelId(modelArg ?? CURSOR_SDK_DEFAULT_MODEL);
    // Cursor CLI 自行读取工作区/用户 mcp.json（--approve-mcps）；勿在 invoke 前组装 MCP（可达数秒且 Rust 侧已丢弃）。
    try {
      assertCanSpawn(tabSessionId, signal);
      await executeCursorCode(
        repositoryPath,
        applyPageDevelopmentVerificationToPrompt(prompt, "cursor"),
        resolvedModel,
        invocationKey,
        tabSessionId,
        cursorAgentId ?? undefined,
        undefined,
        cursorAttachments,
      );
    } catch (e) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw e;
    }
  };

  const runClaudeStreamingWithInvocation = async (params: ClaudeOneshotInvokeParams) => {
    const {
      tabSessionId,
      turnNonce,
      invokeConc,
      repositoryPath,
      prompt,
      modelArg,
      resumeClaudeSid,
    } = params;

    const signal = deps.dispatchAbortByTabRef.current.get(tabSessionId)?.signal;
    const rt = await waitForStreamRuntime(streamRuntimeRef, signal);
    assertCanSpawn(tabSessionId, signal);

    notificationHub.invalidateControlRequestsForSession(tabSessionId, "已发起新一轮对话");
    const mappedTab = sessionIdMapRef.current.get(tabSessionId);
    if (mappedTab && mappedTab !== tabSessionId) {
      notificationHub.invalidateControlRequestsForSession(mappedTab, "已发起新一轮对话");
    }

    const liveSid =
      sessionsRef.current.find((s) => s.id === tabSessionId)?.claudeSessionId?.trim() ??
      sessionIdMapRef.current.get(tabSessionId)?.trim() ??
      resumeClaudeSid?.trim() ??
      null;

    const entry = streamingProcessByTabRef.current.get(tabSessionId);
    const isFollowUp = Boolean(entry && liveSid && entry.claudeSessionId?.trim() === liveSid);

    if (isFollowUp && liveSid) {
      // 长驻进程的 `--append-system-prompt` 在 spawn 时固定；回复语言改动后，
      // 后续轮次用前缀补一遍，保证设置即时生效。
      const languagePromise = ensureSessionDisplayLanguageLoaded().catch(() => null);
      let detachFollowUp: (() => void) | null = null;
      const followInv = crypto.randomUUID();
      if (rt) {
        detachClaudeInvocationStreamsForTab(tabSessionId);
        try {
          detachFollowUp = await attachClaudeSessionStreamForTurn(
            liveSid,
            tabSessionId,
            rt,
            turnNonce,
            () => {
              claudeInvocationInflightRef.current.delete(followInv);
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
          claudeInvocationInflightRef.current.set(followInv, {
            tabId: tabSessionId,
            detach: detachFollowUp,
          });
        } catch (error) {
          throw streamListenerRegistrationError(error);
        }
      }
      try {
        await params.beforeSpawn?.();
        assertCanSpawn(tabSessionId, signal);
      } catch (error) {
        detachFollowUp?.();
        claudeInvocationInflightRef.current.delete(followInv);
        throw error;
      }
      try {
        const followUpPrompt = applySessionDisplayLanguageToPrompt(
          await languagePromise,
          applyPageDevelopmentVerificationToPrompt(prompt, "claude"),
        );
        touchStreamingProcessActivity(
          streamingProcessActivityByTabRef.current,
          tabSessionId,
        );
        assertCanSpawn(tabSessionId, signal);
        await sendStreamingUserMessage(liveSid, followUpPrompt);
        return;
      } catch (err) {
        detachFollowUp?.();
        claudeInvocationInflightRef.current.delete(followInv);
        const errText = err instanceof Error ? err.message : String(err);
        const stdinGone = errText.includes("没有可写 stdin") || errText.includes("stdin");
        const conversationMissing = isClaudeConversationMissingError(err);
        if (!stdinGone && !conversationMissing) {
          deleteStreamingProcessEntry(
            streamingProcessByTabRef.current,
            streamingProcessActivityByTabRef.current,
            tabSessionId,
          );
          throw err;
        }
        // 长驻子进程可能已退出，或 Claude 侧会话已清理（No conversation found）；
        // 回退为新一轮 spawn，避免用户手动重发。
      }
    }

    if (liveSid) {
      await closeStreamingSession(liveSid).catch(() => {
        /* 旧进程可能已退出 */
      });
    }
    deleteStreamingProcessEntry(
      streamingProcessByTabRef.current,
      streamingProcessActivityByTabRef.current,
      tabSessionId,
    );

    const extrasPromise = resolveSpawnExtrasForClaudePrompt(tabSessionId, prompt).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let detach: (() => void) | null = null;
    const inv = crypto.randomUUID();
    if (rt) {
      detachClaudeInvocationStreamsForTab(tabSessionId);
      try {
        detach = await attachClaudeInvocationStream(
          inv,
          tabSessionId,
          rt,
          turnNonce,
          () => {
            claudeInvocationInflightRef.current.delete(inv);
          },
          (tabId, bound) => expectedTurnNonceByTabIdRef.current.get(tabId) ?? bound,
          keepInvocationStreamAfterTurnComplete,
        );
        claudeInvocationInflightRef.current.set(inv, { tabId: tabSessionId, detach });
      } catch (error) {
        throw streamListenerRegistrationError(error);
      }
    }
    try {
      assertCanSpawn(tabSessionId, signal);
    } catch (error) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw error;
    }
    const invocationKey = detach ? inv : undefined;

    const sk = invokeConc?.concurrencyScopeKey;
    const lim = invokeConc?.concurrencyLimit;
    const extrasResult = await extrasPromise;
    if (!extrasResult.ok) {
      detach?.();
      claudeInvocationInflightRef.current.delete(inv);
      throw extrasResult.error;
    }
    const cliExtras = extrasResult.value;

    try {
      await params.beforeSpawn?.();
      assertCanSpawn(tabSessionId, signal);
      await reclaimStreamingProcessesBeforeSpawn();
      assertCanSpawn(tabSessionId, signal);
      await spawnStreamingSession({
        repositoryPath,
        initialPrompt: applyPageDevelopmentVerificationToPrompt(prompt, "claude"),
        model: modelArg,
        sessionIdToResume: liveSid,
        invocationKey,
        concurrencyScopeKey: sk,
        concurrencyLimit: lim,
        cliExtras,
      });
      assertCanSpawn(tabSessionId, signal);
      setStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        tabSessionId,
        liveSid,
      );
    } catch (e) {
      detach?.();
      deleteStreamingProcessEntry(
        streamingProcessByTabRef.current,
        streamingProcessActivityByTabRef.current,
        tabSessionId,
      );
      throw e;
    }
  };

  const invokeClaudeTurn = async (params: ClaudeTurnInvokeParams) => {
    const session = sessionsRef.current.find((s) => s.id === params.tabSessionId);
    const resolver = claudeSessionsOptionsRef.current?.resolveExecutionEngineRef?.current;
    const engine: SessionExecutionEngine =
      session && resolver ? resolver(session) : getCachedDefaultExecutionEngine();
    const multiRepoScopeResolver = claudeSessionsOptionsRef.current?.resolveMultiRepoScopeRef?.current;
    const multiRepoScope = session && multiRepoScopeResolver ? multiRepoScopeResolver(session) : null;
    const effectiveRepositoryPath = multiRepoScope?.cwd?.trim() || params.repositoryPath;
    const effectiveParams =
      effectiveRepositoryPath !== params.repositoryPath
        ? { ...params, repositoryPath: effectiveRepositoryPath }
        : params;

    if (engine !== "claude") await params.beforeSpawn?.();
    // Claude 走 `--append-system-prompt` + `--add-dir` 注入回复语言、仓库 Harness 与多仓范围；其余引擎按原生 systemContext 或运行时前缀注入。
    const collabBinding = getCollabSessionBinding(params.tabSessionId);
    const groupContext = collabBinding?.extras.appendSystemPrompt ?? null;
    const multiRepoContext = engine !== "claude" ? (multiRepoScope?.systemContext ?? null) : null;
    const collabIsolation = collabBinding ? {
      scopeId: collabBinding.kind === "attempt" ? collabBinding.attemptId : `${collabBinding.agentId}:${collabBinding.originSessionId}`,
      mcpConfigPath: collabBinding.extras.mcpConfigPath,
      allowedTools: collabBinding.extras.allowedTools,
      readOnly: !!collabBinding.extras.disallowedTools,
    } : undefined;
    const evolvingBlock =
      engine !== "claude" && !collabBinding && !session?.isSide && !session?.groupExecution
        ? (
            await resolveEvolvingHarnessContextForTurn({
              repositoryPath: effectiveRepositoryPath,
              sessionId: params.tabSessionId,
              turnKey: String(params.turnNonce),
              userPrompt: params.prompt,
              engine,
            }).catch(() => ({ promptBlock: null, injectedAssets: [] }))
          ).promptBlock
        : null;
    const effectiveSystemContext = [groupContext, multiRepoContext, evolvingBlock]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join("\n\n") || null;
    // 非 Claude 引擎在调用层携带运行上下文，会话中保留用户原文。
    const runtimePrompt = effectiveSystemContext
      ? `${effectiveSystemContext}\n\n${params.prompt}`
      : params.prompt;
    const enginePrompt =
      engine === "claude" || (effectiveSystemContext && (engine === "codex" || engine === "codex-rpc"))
        ? params.prompt
        : applySessionDisplayLanguageToPrompt(
            await ensureSessionDisplayLanguageLoaded().catch(() => null),
            runtimePrompt,
          );
    // Interactive Codex sessions use app-server so Tab can steer the active turn.
    // Keep the exec runner available for explicit oneshot/background invocations.
    if (engine === "codex" || engine === "codex-rpc") {
      const contextExecutionEngine =
        params.codexContextExecutionEngine ?? (session && resolver ? resolver(session) : "claude");
      const codexResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveCodexResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current, {
              requireUuid: true,
            });
      await runCodexRpcOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        systemContext: effectiveSystemContext || undefined,
        addDirs: multiRepoScope?.addDirs,
        collabIsolation,
        modelArg: params.modelArg,
        contextExecutionEngine,
        codexResumeSessionId,
      });
      return;
    }
    if (engine === "cursor") {
      const cursorAgentId = session
        ? resolveCursorResumeAgentId(session, params.tabSessionId, sessionIdMapRef.current)
        : null;
      await runCursorOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        cursorAgentId,
        cursorAttachments: params.cursorAttachments,
      });
      return;
    }
    if (engine === "opencode") {
      const opencodeResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveOpencodeResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      // OpenCode 路径：上下文引擎固定为 opencode，避免误用 Claude 档案模型。
      await runOpencodeOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        contextExecutionEngine: "opencode",
        opencodeResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (engine === "deepseek") {
      const deepseekResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveDeepseekResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      await runDeepseekOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        deepseekResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (engine === "codebuddy") {
      const codebuddyResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveCodebuddyResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      await runCodebuddyOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        codebuddyResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (engine === "gemini") {
      const geminiResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveGeminiResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      await runGeminiOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        geminiResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (engine === "qoder") {
      const qoderResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveQoderResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      await runQoderOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        qoderResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (engine === "antigravity") {
      const antigravityResumeSessionId =
        params.forceNewClaudeConversation || !session
          ? null
          : resolveAntigravityResumeSessionId(session, params.tabSessionId, sessionIdMapRef.current);
      await runAntigravityOneshotWithInvocation({
        tabSessionId: params.tabSessionId,
        turnNonce: params.turnNonce,
        repositoryPath: effectiveRepositoryPath,
        prompt: enginePrompt,
        modelArg: params.modelArg,
        antigravityResumeSessionId,
        forceNewClaudeConversation: params.forceNewClaudeConversation,
      });
      return;
    }
    if (sessionUsesStreamingConnection(session, defaultConnectionKindRef.current)) {
      await runClaudeStreamingWithInvocation(effectiveParams);
    } else {
      await runClaudeOneshotWithInvocation(effectiveParams);
    }
  };

  return {
    runClaudeOneshotWithInvocation,
    runCodexOneshotWithInvocation,
    runCodexRpcOneshotWithInvocation,
    runOpencodeOneshotWithInvocation,
    runGeminiOneshotWithInvocation,
    runQoderOneshotWithInvocation,
    runAntigravityOneshotWithInvocation,
    runDeepseekOneshotWithInvocation,
    runCodebuddyOneshotWithInvocation,
    runCursorOneshotWithInvocation,
    runClaudeStreamingWithInvocation,
    invokeClaudeTurn,
  };
}
