import type { ClaudeMessage, ClaudeSession } from "../types";
import { peekSessionTurn } from "../stores/sessionTurnStore";

const active = (session?: ClaudeSession) => session?.status === "running" || session?.status === "connecting";

function isToolOnlyUserMessageBasic(msg: ClaudeMessage): boolean {
  if (msg.role !== "user") return false;
  if (msg.content && msg.content.trim().length > 0) return false;
  return Array.isArray(msg.parts) && msg.parts.length > 0 && msg.parts.every((part) => part.type === "tool_use");
}

function stampTurnTimingOnLatestAssistant(
  messages: ClaudeSession["messages"],
  frozenTiming: { startedAt: number; completedAt: number },
): ClaudeSession["messages"] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  let targetIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === "assistant") {
      targetIndex = i;
      break;
    }
    if (msg.role === "user" && !isToolOnlyUserMessageBasic(msg)) {
      break;
    }
  }
  if (targetIndex < 0) return messages;
  const target = messages[targetIndex]!;
  if (
    target.turnTiming &&
    target.turnTiming.startedAt === frozenTiming.startedAt &&
    target.turnTiming.completedAt === frozenTiming.completedAt
  ) {
    return messages;
  }
  const nextMessages = [...messages];
  nextMessages[targetIndex] = {
    ...target,
    completedAt: Math.max(target.completedAt ?? target.timestamp ?? 0, frozenTiming.completedAt),
    turnTiming: frozenTiming,
  };
  return nextMessages;
}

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
    const frozenTiming = { ...timing, completedAt: Math.max(now, timing.startedAt) };
    const stampedMessages = stampTurnTimingOnLatestAssistant(next.messages, frozenTiming);
    return {
      ...next,
      ...(stampedMessages !== next.messages ? { messages: stampedMessages } : {}),
      turnTiming: frozenTiming,
    };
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
