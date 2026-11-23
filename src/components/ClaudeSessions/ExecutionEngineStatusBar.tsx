import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../../types";
import { formatSessionTurnElapsed } from "../../utils/sessionTurnTiming";
import { getLiveEngineRate, subscribeLiveEngineRate } from "../../stores/executionEngineMetricsStore";
import { EMPTY_ENGINE_QUOTA, readCodexQuota, type EngineQuota, type QuotaWindow } from "../../services/executionEngineQuota";
import { getClaudeCodeUsageSnapshot } from "../../services/claudeCodeUsage";
import { formatContextTokenCount } from "../../services/claudeContextBreakdown";
import { getSessionContextMetrics, contextPercentToneClassName, getContextPercentTone } from "../../services/claudeSessionContext";
import { useContextBreakdown } from "../../hooks/useContextBreakdown";
import { useWiseComposerFooterChromeVisibility } from "../../hooks/useWiseComposerFooterChromeVisibility";
import { ContextCompactProgressRing } from "../ClaudeChatInput/ContextCompactProgressRing";
import { SessionErrorLogEntry } from "./SessionErrorLogEntry";
import { SessionUserMessagesEntry } from "./SessionUserMessagesEntry";
import "./ExecutionEngineStatusBar.css";

const percent = (window: QuotaWindow | null) => window ? `${Math.round(window.remaining)}%` : "—";
const time = (stamp: number | null) => stamp ? new Date(stamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const resetHint = (window: QuotaWindow | null) => window?.resetsAt ? `重置时间：${new Date(window.resetsAt).toLocaleString("zh-CN")}` : "该执行环境暂未提供此窗口额度";

function SessionTurnTimer({ timing }: { timing: ClaudeSession["turnTiming"] }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!timing || timing.completedAt !== null) return;
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        stop();
        return;
      }
      setNow(Date.now());
      if (timer === null) {
        timer = window.setInterval(() => setNow(Date.now()), 1000);
      }
    };
    start();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else {
        start();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [timing?.startedAt, timing?.completedAt]);
  const isRunning = Boolean(timing && timing.completedAt === null);
  return <span className={`app-engine-status__duration${isRunning ? " app-engine-status__duration--live" : !timing ? " app-engine-status__item--empty" : ""}`} title="发送消息后开始计时，停止或本轮问答结束时冻结">
    本次用时 <b>{timing ? formatSessionTurnElapsed((timing.completedAt ?? now) - timing.startedAt) : "—"}</b>
  </span>;
}

function SessionContext({ session }: { session: ClaudeSession }) {
  const { breakdown, loading, ensureBreakdown } = useContextBreakdown(session);
  const visibility = useWiseComposerFooterChromeVisibility();
  const metrics = useMemo(() => getSessionContextMetrics(session), [session]);
  if (!visibility.showComposerFooterContextRing) return null;
  return <ContextCompactProgressRing percent={metrics.ctxPercent}
    toneClassName={contextPercentToneClassName(getContextPercentTone(metrics.ctxPercent))}
    data-ui-anchor="session-context-ring-btn" breakdown={breakdown} breakdownLoading={loading}
    onBreakdownOpen={() => { void ensureBreakdown(); }} />;
}

function UnavailableSessionContext() {
  const visibility = useWiseComposerFooterChromeVisibility();
  return visibility.showComposerFooterContextRing ? <span title="暂无本次执行的上下文数据">上下文 <b>—</b></span> : null;
}

function localDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const RATE_TITLE = "最近 3 秒可见流式文本的估算速率（按 UTF-8 字节数估算 token，不含隐藏推理）";

/** 实时速率标签：流式新鲜时显示实测值，过期/回合结束后回显上次实测值并标记为旧。 */
export function LiveRateLabel({ rate }: { rate?: { tokensPerSecond: number; updatedAt: number } }) {
  const isFresh = rate != null && Date.now() - rate.updatedAt < 3000;
  // 新鲜度只在 3s 窗口到点翻转：一次性 timeout 取代每秒重渲整条状态栏。
  const [, setWindowExpired] = useState(0);
  const updatedAt = rate?.updatedAt;
  useEffect(() => {
    if (updatedAt === undefined) return;
    const remaining = updatedAt + 3000 - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setWindowExpired((value) => value + 1), remaining);
    return () => window.clearTimeout(timer);
  }, [updatedAt]);
  return <span className={rate ? undefined : "app-engine-status__item--empty"} title={rate && !isFresh ? "当前无新增流式输出，回显上次实测速率（按 UTF-8 字节数估算 token，不含隐藏推理）" : RATE_TITLE}>实时 <b className={rate && !isFresh ? "app-engine-status__rate app-engine-status__rate--stale" : "app-engine-status__rate"}>{rate ? `约 ${rate.tokensPerSecond.toFixed(1)} tok/s${isFresh ? "" : "（旧）"}` : "—"}</b></span>;
}

const noopUnsubscribe = (): void => {};
const noopSubscribe = (): (() => void) => noopUnsubscribe;
const getUndefinedRate = (): undefined => undefined;

const SessionLiveRateLabel = memo(function SessionLiveRateLabel({ sessionId }: { sessionId?: string }) {
  const subscribe = useCallback(
    (listener: () => void) => (sessionId ? subscribeLiveEngineRate(sessionId, listener) : noopUnsubscribe),
    [sessionId],
  );
  const getSnapshot = useCallback(
    () => (sessionId ? getLiveEngineRate(sessionId) : undefined),
    [sessionId],
  );
  const rate = useSyncExternalStore(
    sessionId ? subscribe : noopSubscribe,
    sessionId ? getSnapshot : getUndefinedRate,
    getUndefinedRate,
  );
  return <LiveRateLabel rate={rate} />;
});

// 多屏共享今日 token 与 Codex 额度轮询，避免 N 个窗格启动 N 份 60s 定时器与重复 IPC。
type SharedPollState<T> = {
  value: T;
  listeners: Set<() => void>;
  timer: number | null;
  visibilityHandler: (() => void) | null;
};

function createSharedSixtySecondStore<T>(
  initial: T,
  fetcher: () => Promise<T>,
) {
  const state: SharedPollState<T> = {
    value: initial,
    listeners: new Set(),
    timer: null,
    visibilityHandler: null,
  };
  let inFlight = false;
  const runFetch = () => {
    if (typeof document === "undefined" || document.visibilityState === "hidden" || inFlight) return;
    inFlight = true;
    void fetcher()
      .then((next) => {
        if (state.listeners.size === 0) return;
        state.value = next;
        state.listeners.forEach((listener) => listener());
      })
      .finally(() => {
        inFlight = false;
      });
  };
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    if (state.listeners.size === 1 && typeof document !== "undefined" && typeof window !== "undefined") {
      runFetch();
      state.timer = window.setInterval(runFetch, 60_000);
      state.visibilityHandler = () => { runFetch(); };
      document.addEventListener("visibilitychange", state.visibilityHandler);
    }
    return () => {
      state.listeners.delete(listener);
      if (state.listeners.size === 0) {
        if (state.timer !== null && typeof window !== "undefined") {
          window.clearInterval(state.timer);
          state.timer = null;
        }
        if (state.visibilityHandler && typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", state.visibilityHandler);
          state.visibilityHandler = null;
        }
      }
    };
  };
  const getSnapshot = () => state.value;
  return { subscribe, getSnapshot };
}

const todayTokensStore = createSharedSixtySecondStore<number | null>(null, async () => {
  try {
    const value = await getClaudeCodeUsageSnapshot();
    return value ? (value.day.buckets.find((bucket) => bucket.sortKey === localDateKey(new Date()))?.totalTokens ?? 0) : null;
  } catch {
    return null;
  }
});

const codexQuotaStore = createSharedSixtySecondStore<EngineQuota>(EMPTY_ENGINE_QUOTA, async () => {
  try {
    return await readCodexQuota();
  } catch {
    return EMPTY_ENGINE_QUOTA;
  }
});

const getEmptyEngineQuota = (): EngineQuota => EMPTY_ENGINE_QUOTA;

export function ExecutionEngineStatusBar({ engine, turnTiming, session, showUnavailableContext = false, hideQuotaWindows = false, onScrollToSessionMessageId, onReplayUserMessage, onOpenSession }: { engine: SessionExecutionEngine; turnTiming?: ClaudeSession["turnTiming"]; session?: ClaudeSession; showUnavailableContext?: boolean; hideQuotaWindows?: boolean; onScrollToSessionMessageId?: (messageId: number) => void; onReplayUserMessage?: (prompt: string) => void; onOpenSession?: (sessionId: string) => void }) {
  const selected = engine;
  const isCodex = selected === "codex-rpc" || selected === "codex";
  const todayTokens = useSyncExternalStore(
    todayTokensStore.subscribe,
    todayTokensStore.getSnapshot,
    todayTokensStore.getSnapshot,
  );
  const quota = useSyncExternalStore(
    isCodex ? codexQuotaStore.subscribe : noopSubscribe,
    isCodex ? codexQuotaStore.getSnapshot : getEmptyEngineQuota,
    getEmptyEngineQuota,
  );
  const selectedQuota = isCodex ? quota : EMPTY_ENGINE_QUOTA;
  return (
    <div className="app-engine-status" role="region" aria-label="执行环境速率与额度">
      {session && onScrollToSessionMessageId ? (
        <SessionUserMessagesEntry
          session={session}
          onScrollToMessage={onScrollToSessionMessageId}
          onReplayMessage={onReplayUserMessage}
        />
      ) : null}
      {session ? <SessionErrorLogEntry onOpenSession={onOpenSession} /> : null}
      <SessionTurnTimer timing={turnTiming} />
      {session ? <SessionContext session={session} /> : showUnavailableContext ? <UnavailableSessionContext /> : null}
      <span className="app-engine-status__daily" title={`本机各支持的 AI 工具当日落盘用量，包含输入、输出及缓存 token${todayTokens === null ? "" : `：${todayTokens.toLocaleString("zh-CN")}`}`}>今日 token <b>{todayTokens === null ? "—" : formatContextTokenCount(todayTokens)}</b></span>
      <SessionLiveRateLabel sessionId={session?.id} />
      {hideQuotaWindows ? null : (
        <>
          <span className={!selectedQuota.fiveHour ? (!isCodex ? "app-engine-status__quota--unsupported" : "app-engine-status__item--empty") : undefined} title={resetHint(selectedQuota.fiveHour)}>5小时可用 <b>{percent(selectedQuota.fiveHour)}</b></span>
          <span className={!selectedQuota.weekly ? (!isCodex ? "app-engine-status__quota--unsupported" : "app-engine-status__item--empty") : undefined} title={resetHint(selectedQuota.weekly)}>周可用 <b>{percent(selectedQuota.weekly)}</b></span>
          <span title={`${resetHint(selectedQuota.fiveHour)}${selectedQuota.unavailable && selectedQuota.updatedAt ? "（暂未刷新，显示上次获取的数据）" : ""}`} className={`app-engine-status__updated${!selectedQuota.fiveHour?.resetsAt ? (!isCodex ? " app-engine-status__quota--unsupported" : " app-engine-status__item--empty") : ""}`}>5小时重置 {time(selectedQuota.fiveHour?.resetsAt ?? null)}{selectedQuota.unavailable && selectedQuota.updatedAt ? "（旧）" : ""}</span>
        </>
      )}
    </div>
  );
}
