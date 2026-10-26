import type { ClaudeSession } from "../types";
import { peekSessionTurn } from "../stores/sessionTurnStore";

const active = (session?: ClaudeSession) => session?.status === "running" || session?.status === "connecting";

/** 在会话状态提交处计时，确保后台完成、停止和切换标签均不依赖组件是否挂载。 */
export function withSessionTurnTiming(previous: ClaudeSession | undefined, next: ClaudeSession, now: number): ClaudeSession {
  const timing = next.turnTiming ?? previous?.turnTiming;
  if (active(next)) {
    if (active(previous) && timing?.completedAt === null) return next.turnTiming ? next : { ...next, turnTiming: timing };
    // 临时 tab id 迁移时，沿用原会话携带的计时。
    if (!previous && next.turnTiming?.completedAt === null) return next;
    return { ...next, turnTiming: { startedAt: peekSessionTurn(next.id)?.startedAt ?? now, completedAt: null } };
  }
  if (timing?.completedAt === null) {
    return { ...next, turnTiming: { ...timing, completedAt: Math.max(now, timing.startedAt) } };
  }
  return timing && !next.turnTiming ? { ...next, turnTiming: timing } : next;
}

export function formatSessionTurnElapsed(durationMs: number): string {
  const seconds = Math.max(0, Math.floor(durationMs / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分${seconds % 60 ? `${seconds % 60}秒` : ""}`;
  return `${Math.floor(minutes / 60)}小时${minutes % 60 ? `${minutes % 60}分` : ""}${seconds % 60 ? `${seconds % 60}秒` : ""}`;
}
