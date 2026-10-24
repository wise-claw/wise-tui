import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { shouldDeferAdaptivePollTick, startAdaptiveInterval } from "../utils/adaptivePoll";

type RuntimeStatus = "running" | "ready" | "resident" | "disconnected";

/** 后端进程连接独立于对话是否生成；切换会话时不沿用上一会话的连接状态。 */
export function useCodexRuntimeStatus(sessionId: string, enabled: boolean, busy: boolean): string {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; status: RuntimeStatus } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let inFlight = false;
    const publish = (status: RuntimeStatus) => {
      if (disposed) return;
      setSnapshot((previous) => previous?.sessionId === sessionId && previous.status === status
        ? previous : { sessionId, status });
    };
    const refresh = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const status = await invoke<RuntimeStatus>("get_codex_rpc_runtime_status", { sessionId });
        publish(status);
      } catch {
        publish("disconnected");
      } finally {
        inFlight = false;
      }
    };
    // 初次查询仍优先响应切换；后台和正在输入时由下一拍/恢复可见补查。
    if ((typeof document === "undefined" || document.visibilityState === "visible") &&
        !shouldDeferAdaptivePollTick()) void refresh();
    const stop = startAdaptiveInterval(refresh, 2000, 2000);
    return () => { disposed = true; stop(); };
  }, [sessionId, enabled, busy]);
  const status = snapshot?.sessionId === sessionId ? snapshot.status : "disconnected";
  if (busy) return status === "running" ? "运行中" : "连接中";
  return status === "resident" ? "常驻待命" : status === "ready" ? "待命" : status === "running" ? "运行中" : "未连接";
}
