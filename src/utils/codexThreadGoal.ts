import type { CodexThreadGoal, CodexThreadGoalStatus } from "../services/codexRpc";

const STATUS_LABELS: Record<CodexThreadGoalStatus, string> = {
  active: "进行中",
  paused: "已暂停",
  blocked: "受阻（等待输入）",
  usageLimited: "用量受限",
  budgetLimited: "预算受限",
  complete: "已完成",
};

export function codexGoalStatusLabel(status: string, sessionRunning = true): string {
  if (status === "active" && !sessionRunning) return "待继续";
  return STATUS_LABELS[status as CodexThreadGoalStatus] ?? status;
}

/** 目标是否仍在推进（用于 chip 配色与「继续」按钮可用性）。 */
export function isCodexGoalAdvancing(status: string, sessionRunning: boolean): boolean {
  return status === "active" && sessionRunning;
}

export function formatCodexGoalTokens(goal: CodexThreadGoal): string {
  const used = goal.tokensUsed.toLocaleString("en-US");
  if (goal.tokenBudget == null) return `${used} tokens（预算不限）`;
  const budget = goal.tokenBudget.toLocaleString("en-US");
  const percent =
    goal.tokenBudget > 0 ? Math.min(100, Math.round((goal.tokensUsed / goal.tokenBudget) * 100)) : 0;
  return `${used} / ${budget} tokens（${percent}%）`;
}

export function formatCodexGoalDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}