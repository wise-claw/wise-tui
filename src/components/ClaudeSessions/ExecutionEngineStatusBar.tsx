import { useEffect, useState, useSyncExternalStore } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../../types";
import { formatSessionTurnElapsed } from "../../utils/sessionTurnTiming";
import { getEngineMetrics, subscribeEngineMetrics, type EngineMetric } from "../../stores/executionEngineMetricsStore";
import { EMPTY_ENGINE_QUOTA, readCodexQuota, type EngineQuota, type QuotaWindow } from "../../services/executionEngineQuota";
import "./ExecutionEngineStatusBar.css";

const rate = (metric?: EngineMetric) => metric && metric.elapsedMs > 0 ? `${(metric.outputTokens * 1000 / metric.elapsedMs).toFixed(1)} tok/s` : "—";
const percent = (window: QuotaWindow | null) => window ? `${Math.round(window.remaining)}%` : "—";
const time = (stamp: number | null) => stamp ? new Date(stamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const resetHint = (window: QuotaWindow | null) => window?.resetsAt ? `重置时间：${new Date(window.resetsAt).toLocaleString("zh-CN")}` : "该执行环境暂未提供此窗口额度";

function SessionTurnTimer({ timing }: { timing: ClaudeSession["turnTiming"] }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!timing || timing.completedAt !== null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [timing?.startedAt, timing?.completedAt]);
  return <span className="app-engine-status__duration" title="发送消息后开始计时，停止或本轮问答结束时冻结">
    本次用时 <b>{timing ? formatSessionTurnElapsed((timing.completedAt ?? now) - timing.startedAt) : "—"}</b>
  </span>;
}

export function ExecutionEngineStatusBar({ engine, turnTiming }: { engine: SessionExecutionEngine; turnTiming?: ClaudeSession["turnTiming"] }) {
  const metrics = useSyncExternalStore(subscribeEngineMetrics, getEngineMetrics, getEngineMetrics);
  const selected = engine;
  const [quota, setQuota] = useState<EngineQuota>(EMPTY_ENGINE_QUOTA);
  useEffect(() => {
    if (engine !== "codex" && engine !== "codex-rpc") return;
    let disposed = false;
    const update = () => {
      if (document.visibilityState === "hidden") return;
      void readCodexQuota().then(value => { if (!disposed) setQuota(value); });
    };
    update();
    const timer = window.setInterval(update, 60_000);
    document.addEventListener("visibilitychange", update);
    return () => { disposed = true; clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [engine]);
  const selectedQuota = selected === "codex-rpc" || selected === "codex" ? quota : EMPTY_ENGINE_QUOTA;
  const selectedMetric = metrics[selected];
  return (
    <div className="app-engine-status" role="region" aria-label="执行环境速率与额度">
      <SessionTurnTimer timing={turnTiming} />
      <span title={`每次模型请求返回用量后更新：输出 token ÷ 回合耗时（包含工具等待） · ${selectedMetric?.samples ?? 0} 个回合 · 速率更新 ${time(selectedMetric?.updatedAt ?? null)}`}>平均 <b>{rate(selectedMetric)}</b></span>
      <span title={resetHint(selectedQuota.fiveHour)}>5小时可用 <b>{percent(selectedQuota.fiveHour)}</b></span>
      <span title={resetHint(selectedQuota.weekly)}>周可用 <b>{percent(selectedQuota.weekly)}</b></span>
      <span title={`${resetHint(selectedQuota.fiveHour)}${selectedQuota.unavailable && selectedQuota.updatedAt ? "（暂未刷新，显示上次获取的数据）" : ""}`} className="app-engine-status__updated">5小时重置 {time(selectedQuota.fiveHour?.resetsAt ?? null)}{selectedQuota.unavailable && selectedQuota.updatedAt ? "（旧）" : ""}</span>
    </div>
  );
}
