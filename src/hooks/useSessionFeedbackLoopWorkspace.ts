import { sessionAnalysisTraceSinceMs } from "../services/sessionAnalysisTranscript";
import { message } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClaudeSession } from "../types";
import {
  getClaudeSessionsSnapshot,
  useClaudeSessionLiveSnapshot,
} from "../stores/claudeSessionsLiveStore";
import { useSessionAnalysisTranscript } from "./useSessionAnalysisTranscript";
import { useFccSessionTraces } from "./useFccSessionTraces";
import { useOpencodeGoSessionTraces } from "./useOpencodeGoSessionTraces";
import { getLlmProxyStore } from "../stores/claudeLlmProxyStore";
import { resolveSessionExecutionEngine } from "../utils/sessionExecutionEngine";
import { getSessionContextMetrics } from "../services/claudeSessionContext";
import { aggregateSessionLinkRecords } from "../utils/sessionLinkFilters";
import { filterLlmProxyRecordsForDisplay } from "../utils/llmProxyTrafficDisplay";
import { buildSessionLinkPipeline } from "../utils/sessionLinkPipeline";
import {
  computeSessionInsights,
  filterJsonlLinesForUsageScan,
} from "../utils/sessionInsights";
import { useSessionFeedbackLoopSetting } from "../components/DefaultConfigPanel/useSessionFeedbackLoopSetting";
import { useRepositoryUsageBaseline } from "./useRepositoryUsageBaseline";
import { useSessionFeedbackLoop } from "./useSessionFeedbackLoop";
import { useSessionFeedbackLoopDispatchCompletion } from "./useSessionFeedbackLoopDispatchCompletion";
import { loadSessionFeedbackLoopState } from "../services/sessionFeedbackLoopStore";
import {
  shouldTrackSessionLinkForFeedbackLoop,
  type FeedbackLoopPhase,
} from "../utils/sessionFeedbackLoop";
import type { FeedbackLoopDispatchKind } from "../utils/sessionFeedbackLoopDispatch";
import type { UseSessionFeedbackLoopResult } from "./useSessionFeedbackLoop";
import type { SessionInsightsResult } from "../utils/sessionInsights";


export interface UseSessionFeedbackLoopWorkspaceInput {
  session: ClaudeSession | null;
  /** 反馈神经网抽屉是否打开 */
  drawerOpen: boolean;
  onDispatchSessionFeedbackLoop?: (input: {
    anchorSessionId: string;
    prompt: string;
    kind: FeedbackLoopDispatchKind;
    cycleIndex?: number;
  }) => void | Promise<void>;
  getClaudeSessions?: () => readonly ClaudeSession[];
}

export interface UseSessionFeedbackLoopWorkspaceResult {
  setting: ReturnType<typeof useSessionFeedbackLoopSetting>;
  loop: UseSessionFeedbackLoopResult;
  insights: SessionInsightsResult | null;
  linkDataLoading: boolean;
  linkDataError: string | null;
  refreshLinkData: () => void;
}

const EMPTY_MESSAGES: ClaudeSession["messages"] = [];
const EMPTY_PROXY_RECORDS: ReturnType<typeof filterLlmProxyRecordsForDisplay> = [];
const EMPTY_PIPELINE: ReturnType<typeof buildSessionLinkPipeline> = {
  records: [],
  trajectory: {
    turns: [],
    nodes: [],
    edges: [],
    totalTurns: 0,
    totalToolCalls: 0,
    totalThinkingBlocks: 0,
    totalTextBlocks: 0,
    totalErrorResults: 0,
  },
} as unknown as ReturnType<typeof buildSessionLinkPipeline>;
const EMPTY_TURN_METRICS: ReturnType<typeof aggregateSessionLinkRecords> = {
  turnMetrics: [],
  stageCounts: {},
  levelCounts: {},
  totalCount: 0,
} as unknown as ReturnType<typeof aggregateSessionLinkRecords>;
const EMPTY_JSONL_USAGE_LINES: ReturnType<typeof filterJsonlLinesForUsageScan> = [];

export function useSessionFeedbackLoopWorkspace(
  input: UseSessionFeedbackLoopWorkspaceInput,
): UseSessionFeedbackLoopWorkspaceResult {
  const { session: baseSession, drawerOpen, onDispatchSessionFeedbackLoop, getClaudeSessions } = input;
  const feedbackLoopSetting = useSessionFeedbackLoopSetting();

  const baseSessionId = baseSession?.id?.trim() ?? "";

  const storedLoopPhase = useMemo((): FeedbackLoopPhase => {
    if (!baseSessionId) return "idle";
    return loadSessionFeedbackLoopState(baseSessionId)?.phase ?? "idle";
  }, [baseSessionId]);
  const [trackedLoopPhase, setTrackedLoopPhase] = useState<FeedbackLoopPhase>(storedLoopPhase);

  useEffect(() => {
    setTrackedLoopPhase(storedLoopPhase);
  }, [baseSessionId, storedLoopPhase]);

  const linkDataActive = shouldTrackSessionLinkForFeedbackLoop({
    drawerOpen,
    feedbackLoopEnabled: feedbackLoopSetting.enabled,
    autoStart: feedbackLoopSetting.autoStart,
    loopPhase: trackedLoopPhase,
  });

  // 仅在链路数据激活（抽屉打开、自动开启或闭环运行中）时订阅实时流式快照，
  // 避免流式输出期间每帧在空闲/关闭状态下触发整段会话历史重算。
  const session = useClaudeSessionLiveSnapshot(baseSession?.id, linkDataActive) ?? baseSession;
  const messages = session?.messages ?? EMPTY_MESSAGES;
  const repositoryPath = session?.repositoryPath?.trim() ?? "";
  const claudeSessionId = session?.claudeSessionId?.trim() ?? "";
  const sessionId = session?.id?.trim() ?? "";

  const transcript = useSessionAnalysisTranscript(session, linkDataActive);
  const { lines: jsonlLines, loading: jsonlLoading } = transcript;
  const proxyStore = getLlmProxyStore(session ? resolveSessionExecutionEngine(session, [], []) : "claude");
  const subscribeProxy = useCallback((listener: () => void) => linkDataActive ? proxyStore.subscribe(listener) : () => {}, [linkDataActive, proxyStore]);
  const proxySnap = useSyncExternalStore(subscribeProxy, proxyStore.getSnapshot, proxyStore.getSnapshot);

  useEffect(() => {
    if (!linkDataActive) return;
    const releaseRecords = proxyStore.retainRecords();
    const releaseStdoutIngest = proxyStore.retainStdoutIngest();
    void proxyStore.refresh(repositoryPath || undefined);
    return () => {
      releaseStdoutIngest();
      releaseRecords();
    };
  }, [linkDataActive, repositoryPath, proxyStore]);

  const traceSinceMs = sessionAnalysisTraceSinceMs(session);
  const { fccAligned, traces: fccTraces } = useFccSessionTraces({
    open: linkDataActive,
    sessionHint: claudeSessionId || undefined,
    sinceMs: traceSinceMs,
  });
  const { proxyAligned: opencodeAligned, traces: opencodeGoTraces } = useOpencodeGoSessionTraces({
    open: linkDataActive,
    sinceMs: traceSinceMs,
  });

  const llmProxyRecords = useMemo(
    () =>
      linkDataActive
        ? filterLlmProxyRecordsForDisplay(proxySnap.records, {
            hideStreamJsonWhenProxyActive:
              proxySnap.status?.listening === true && proxySnap.status?.running === true,
          })
        : EMPTY_PROXY_RECORDS,
    [linkDataActive, proxySnap.records, proxySnap.status?.listening, proxySnap.status?.running],
  );

  const linkPipeline = useMemo(
    () =>
      linkDataActive
        ? buildSessionLinkPipeline({
            messages,
            jsonlLines: jsonlLines ?? undefined,
            llmProxyRecords,
            fccTraces: fccAligned ? fccTraces : undefined,
            opencodeGoProxyTraces: opencodeAligned ? opencodeGoTraces : undefined,
          })
        : EMPTY_PIPELINE,
    [linkDataActive, messages, jsonlLines, llmProxyRecords, fccAligned, fccTraces, opencodeAligned, opencodeGoTraces],
  );

  const { turnMetrics } = useMemo(
    () => (linkDataActive ? aggregateSessionLinkRecords(linkPipeline.records) : EMPTY_TURN_METRICS),
    [linkDataActive, linkPipeline.records],
  );

  const jsonlUsageLines = useMemo(
    () => (linkDataActive ? filterJsonlLinesForUsageScan(jsonlLines) : EMPTY_JSONL_USAGE_LINES),
    [linkDataActive, jsonlLines],
  );

  const repositoryBaseline = useRepositoryUsageBaseline(session?.repositoryPath, linkDataActive);

  const loopInsights = useMemo(() => {
    if (!linkDataActive) return null;
    const contextMetrics = session ? getSessionContextMetrics(session) : null;
    return computeSessionInsights({
      linkRecords: linkPipeline.records,
      turnMetrics,
      llmProxyRecords,
      fccTraces: fccAligned ? fccTraces : undefined,
      opencodeGoProxyTraces: opencodeAligned ? opencodeGoTraces : undefined,
      jsonlUsageLines,
      llmProxyListening: proxySnap.status?.listening ?? false,
      contextMetrics,
      repositoryBaseline,
    });
  }, [
    linkDataActive,
    linkPipeline.records,
    turnMetrics,
    llmProxyRecords,
    fccAligned,
    fccTraces,
    opencodeAligned,
    opencodeGoTraces,
    jsonlUsageLines,
    proxySnap.status?.listening,
    session,
    repositoryBaseline,
  ]);

  const dispatchFeedbackLoopRef = useRef(onDispatchSessionFeedbackLoop);
  dispatchFeedbackLoopRef.current = onDispatchSessionFeedbackLoop;

  const dispatchFeedbackLoopPrompt = useCallback(
    async (prompt: string, kind: FeedbackLoopDispatchKind, cycleIndex?: number) => {
      const dispatch = dispatchFeedbackLoopRef.current;
      if (!dispatch || !session?.id) return;
      await dispatch({
        anchorSessionId: session.id,
        prompt,
        kind,
        cycleIndex,
      });
    },
    [session?.id],
  );

  const feedbackLoop = useSessionFeedbackLoop({
    sessionId: sessionId,
    enabled: feedbackLoopSetting.enabled,
    maxCycles: feedbackLoopSetting.maxCycles,
    autoStart: feedbackLoopSetting.autoStart,
    earlyStopConvergence: feedbackLoopSetting.earlyStopConvergence,
    autoSaveHabitsToComposer: feedbackLoopSetting.autoSaveHabitsToComposer,
    optimizeConfigArtifacts: feedbackLoopSetting.optimizeConfigArtifacts,
    autoApplyConfigPatches: feedbackLoopSetting.autoApplyConfigPatches,
    autoRollbackOnRegression: feedbackLoopSetting.autoRollbackOnRegression,
    autoVerifyAfterApply: feedbackLoopSetting.autoVerifyAfterApply,
    repositoryPath: session?.repositoryPath,
    insights: loopInsights,
    meta: session
      ? {
          repositoryName: session.repositoryName.trim() || undefined,
          claudeSessionId: session.claudeSessionId,
        }
      : undefined,
    onSendOptimizationPrompt: onDispatchSessionFeedbackLoop
      ? async (prompt, cycleIndex) => {
          await dispatchFeedbackLoopPrompt(prompt, "optimization", cycleIndex);
        }
      : undefined,
    onCycleComplete: (completed) => {
      const reason =
        completed.completionReason === "converged"
          ? "指标已收敛"
          : completed.completionReason === "max_cycles"
            ? "已达最大循环次数"
            : "循环结束";
      const habitsHint = [
        feedbackLoopSetting.autoSaveHabitsToComposer ? "习惯已写入常用语" : "",
        feedbackLoopSetting.injectHabitsToSystemPrompt ? "习惯将注入新会话 System Prompt" : "",
      ]
        .filter(Boolean)
        .join("，");
      message.success(`反馈神经网：${reason}${habitsHint ? `，${habitsHint}` : ""}`);
    },
  });

  useEffect(() => {
    setTrackedLoopPhase(feedbackLoop.state.phase);
  }, [feedbackLoop.state.phase]);

  const ingestConfigPatchRef = useRef(feedbackLoop.ingestConfigPatchAiResponse);
  ingestConfigPatchRef.current = feedbackLoop.ingestConfigPatchAiResponse;
  const ingestCycleWorkerRef = useRef(feedbackLoop.ingestCycleWorkerResponse);
  ingestCycleWorkerRef.current = feedbackLoop.ingestCycleWorkerResponse;
  const maybeAutoApplyConfigPatchesRef = useRef(feedbackLoop.maybeAutoApplyConfigPatches);
  maybeAutoApplyConfigPatchesRef.current = feedbackLoop.maybeAutoApplyConfigPatches;

  useSessionFeedbackLoopDispatchCompletion({
    anchorSessionId: sessionId,
    getSessions: getClaudeSessions ?? getClaudeSessionsSnapshot,
    onFailed: (record) => {
      if (record.kind === "optimization") feedbackLoop.stop();
      message.error("反馈神经网任务失败或已取消，请查看 worker 会话后重试");
    },
    onComplete: (record, responseText) => {
      if (record.kind === "optimization" && record.cycleIndex != null) {
        ingestCycleWorkerRef.current(record.cycleIndex, responseText);
      }
      if (record.kind === "config_patch" || record.kind === "optimization") {
        const count = ingestConfigPatchRef.current(responseText);
        if (count > 0) {
          message.success(`神经网 worker 已解析 ${count} 条配置补丁，可在抽屉中审阅`);
          // 自动写入：worker 解析出补丁后，若开启自动应用则立即落盘低风险补丁。
          void maybeAutoApplyConfigPatchesRef.current().then((applied) => {
            if (applied > 0) {
              message.success(`反馈神经网：已自动应用 ${applied} 条低风险补丁`);
            }
          });
        }
      }
    },
  });

  return {
    setting: feedbackLoopSetting,
    loop: feedbackLoop,
    insights: loopInsights,
    linkDataLoading: jsonlLoading && linkDataActive,
    linkDataError: transcript.error,
    refreshLinkData: transcript.refresh,
  };
}
