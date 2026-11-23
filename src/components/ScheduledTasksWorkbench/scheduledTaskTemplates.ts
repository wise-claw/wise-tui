import { CronExpressionParser } from "cron-parser";
import type { RepositoryScheduledClaudeTask, ScheduledTaskRunRecord } from "../../types";
import type { UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import type { AutomationPauseState } from "../../services/automationPauseStore";
import { describeCronExpression } from "../../services/collaboration/cronPresets";
import { resolveScheduledTaskExecutionKind, type ScheduledTaskExecutionKind } from "../../utils/scheduledTaskExecution";
import { resolveScheduledTaskLastKind } from "../../utils/scheduledTaskReliability";

export interface ScheduledTaskStarterTemplate {
  id: string;
  title: string;
  summary: string;
  cronExpression: string;
  executionKind: ScheduledTaskExecutionKind;
  contentMarkdown: string;
}

export const SCHEDULED_TASK_STARTER_TEMPLATES: ScheduledTaskStarterTemplate[] = [
  {
    id: "daily-health-check",
    title: "每日代码巡检",
    summary: "每天 09:00 检查最近提交、未提交变更与潜在风险",
    cronExpression: "0 9 * * 1-5",
    executionKind: "claude",
    contentMarkdown:
      "请检查当前仓库最近 24 小时的 git 提交记录与未提交改动，梳理潜在缺陷、遗留 TODO 或风险点，并输出简明巡检清单。",
  },
  {
    id: "daily-report",
    title: "工作日日报汇总",
    summary: "工作日 18:00 根据当日提交自动起草工作日报",
    cronExpression: "0 18 * * 1-5",
    executionKind: "claude",
    contentMarkdown:
      "请汇总当前仓库今日的 git 提交记录与主要改动，按「已完成 / 进行中 / 明日计划」格式起草一份精炼的工作日报。",
  },
  {
    id: "nightly-test-script",
    title: "定时构建与测试",
    summary: "每天 08:30 在仓库目录执行自动化测试脚本",
    cronExpression: "30 8 * * 1-5",
    executionKind: "script",
    contentMarkdown: "bun test",
  },
  {
    id: "weekly-deps-audit",
    title: "每周依赖与文档检查",
    summary: "每周一 10:00 检查过期依赖与 README 同步情况",
    cronExpression: "0 10 * * 1",
    executionKind: "claude",
    contentMarkdown:
      "请检查当前仓库的核心依赖版本、过期配置及 README 文档与代码现状是否存在不一致，列出优先处理建议。",
  },
];

export type DirectoryTaskStatusFilter = "all" | "enabled" | "paused" | "failed";
export type DirectoryTaskKindFilter = "all" | ScheduledTaskExecutionKind | "workflow";

export interface DirectoryTaskFilters {
  query: string;
  status: DirectoryTaskStatusFilter;
  kind: DirectoryTaskKindFilter;
  repositoryPath: string;
}

export type PauseReason = "disabled" | "global" | "repo" | null;

export function resolveTaskPauseReason(
  entry: UnifiedScheduledTask,
  pauseState: AutomationPauseState,
): PauseReason {
  if (!entry.task.enabled) return "disabled";
  if (pauseState.global) return "global";
  if (pauseState.repositoryPaths.includes(entry.repositoryPath)) return "repo";
  return null;
}

export function computeUpcomingRunTimestamps(
  cronExpression: string,
  count = 3,
  now: Date = new Date(),
): number[] {
  const trimmed = cronExpression.trim();
  if (!trimmed || count <= 0) return [];
  try {
    const interval = CronExpressionParser.parse(trimmed, { currentDate: now });
    const results: number[] = [];
    for (let i = 0; i < count; i += 1) {
      results.push(interval.next().getTime());
    }
    return results;
  } catch {
    return [];
  }
}

export function computeNextRunTimestamp(cronExpression: string, now: Date = new Date()): number | null {
  const list = computeUpcomingRunTimestamps(cronExpression, 1, now);
  return list.length > 0 ? list[0]! : null;
}

export function formatRelativeTimeFromNow(targetMs: number, nowMs: number = Date.now()): string {
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "即将执行";
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "不足 1 分钟后";
  if (totalMinutes < 60) return `${totalMinutes} 分钟后`;
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (hours < 24) {
    return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分钟后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

export function formatNextRunLabel(
  cronExpression: string,
  pauseReason: PauseReason,
  now: Date = new Date(),
): string {
  if (pauseReason === "global") return "全局暂停";
  if (pauseReason === "repo") return "仓级暂停";
  if (pauseReason === "disabled") return "未启用";
  const nextMs = computeNextRunTimestamp(cronExpression, now);
  if (nextMs == null) return "周期无效";
  return new Date(nextMs).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatNextRunRelativeHint(
  cronExpression: string,
  pauseReason: PauseReason,
  now: Date = new Date(),
): string | null {
  if (pauseReason !== null) return null;
  const nextMs = computeNextRunTimestamp(cronExpression, now);
  if (nextMs == null) return null;
  return formatRelativeTimeFromNow(nextMs, now.getTime());
}

export function filterDirectoryScheduledTasks(
  tasks: readonly UnifiedScheduledTask[],
  filters: DirectoryTaskFilters,
  pauseState: AutomationPauseState,
): UnifiedScheduledTask[] {
  const q = filters.query.trim().toLowerCase();
  return tasks.filter((entry) => {
    if (filters.repositoryPath !== "all" && entry.repositoryPath !== filters.repositoryPath) {
      return false;
    }
    const kind = resolveScheduledTaskExecutionKind(entry.task);
    if (filters.kind === "workflow") {
      if (kind !== "claude" || !entry.task.workflowId?.trim()) {
        return false;
      }
    } else if (filters.kind !== "all" && kind !== filters.kind) {
      return false;
    }
    const pauseReason = resolveTaskPauseReason(entry, pauseState);
    if (filters.status === "enabled" && pauseReason !== null) {
      return false;
    }
    if (filters.status === "paused" && pauseReason === null) {
      return false;
    }
    if (filters.status === "failed") {
      const lastKind = entry.task.lastExecutedAt ? resolveScheduledTaskLastKind(entry.task) : null;
      if (lastKind !== "failed" && lastKind !== "retrying") {
        return false;
      }
    }
    if (!q) return true;
    return [
      entry.task.title,
      entry.task.cronExpression,
      describeCronExpression(entry.task.cronExpression),
      entry.task.contentMarkdown,
      entry.task.scriptFilePath ?? "",
      entry.repositoryName,
      entry.repositoryPath,
    ].some((value) => value.toLowerCase().includes(q));
  });
}

export interface DirectoryTasksSummary {
  total: number;
  active: number;
  paused: number;
  failed: number;
  earliestNextRun: { title: string; nextRunAt: number } | null;
}

export function summarizeDirectoryScheduledTasks(
  tasks: readonly UnifiedScheduledTask[],
  pauseState: AutomationPauseState,
  now: Date = new Date(),
): DirectoryTasksSummary {
  let active = 0;
  let paused = 0;
  let failed = 0;
  let earliestNextRun: { title: string; nextRunAt: number } | null = null;

  for (const entry of tasks) {
    const pauseReason = resolveTaskPauseReason(entry, pauseState);
    if (pauseReason === null) {
      active += 1;
      const nextMs = computeNextRunTimestamp(entry.task.cronExpression, now);
      if (nextMs != null && (!earliestNextRun || nextMs < earliestNextRun.nextRunAt)) {
        earliestNextRun = { title: entry.task.title || "未命名任务", nextRunAt: nextMs };
      }
    } else {
      paused += 1;
    }
    if (entry.task.lastExecutedAt) {
      const lastKind = resolveScheduledTaskLastKind(entry.task);
      if (lastKind === "failed" || lastKind === "retrying") {
        failed += 1;
      }
    }
  }

  return {
    total: tasks.length,
    active,
    paused,
    failed,
    earliestNextRun,
  };
}

export function summarizeRecentRuns(runs: readonly ScheduledTaskRunRecord[]): {
  total: number;
  ok: number;
  abnormal: number;
  manual: number;
} {
  let ok = 0;
  let abnormal = 0;
  let manual = 0;
  for (const run of runs) {
    if (run.kind === "ok") ok += 1;
    else abnormal += 1;
    if (run.trigger === "manual") manual += 1;
  }
  return { total: runs.length, ok, abnormal, manual };
}

export function buildDuplicateDraft(
  task: RepositoryScheduledClaudeTask,
): Partial<RepositoryScheduledClaudeTask> {
  return {
    title: `${task.title.trim() || "未命名任务"}（副本）`,
    cronExpression: task.cronExpression,
    executionKind: resolveScheduledTaskExecutionKind(task),
    executionEngine: task.executionEngine,
    model: task.model,
    contentMarkdown: task.contentMarkdown,
    scriptFilePath: task.scriptFilePath,
    workflowId: task.workflowId,
    enabled: false,
  };
}

const WEEKDAY_CN_MAP: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

function parseChineseHourMinute(text: string): { hour: number; minute: number } | null {
  const colonMatch = /(?:早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(text);
  if (colonMatch) {
    let hour = Number(colonMatch[1]);
    const minute = Number(colonMatch[2]);
    if (/下午|晚上/.test(colonMatch[0]) && hour >= 1 && hour < 12) hour += 12;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return { hour, minute };
  }
  const dianMatch = /(?:早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*点\s*(?:(半)|(\d{1,2})\s*分?)?/.exec(text);
  if (dianMatch) {
    let hour = Number(dianMatch[1]);
    const minute = dianMatch[2] ? 30 : dianMatch[3] ? Number(dianMatch[3]) : 0;
    if (/下午|晚上/.test(dianMatch[0]) && hour >= 1 && hour < 12) hour += 12;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return { hour, minute };
  }
  return null;
}

/**
 * 从一句自然语言描述中自动识别常见定时周期，减少用户手动下拉选择。
 */
export function inferQuickScheduleFromText(
  text: string,
): { cronExpression: string; label: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const minInterval = /每\s*(\d{1,2})\s*分钟/.exec(trimmed);
  if (minInterval) {
    const step = Number(minInterval[1]);
    if (step >= 1 && step <= 59) {
      const expr = `*/${step} * * * *`;
      return { cronExpression: expr, label: describeCronExpression(expr) };
    }
  }
  if (/每半小时/.test(trimmed)) {
    return { cronExpression: "*/30 * * * *", label: describeCronExpression("*/30 * * * *") };
  }
  if (/每小时|每1小时/.test(trimmed)) {
    return { cronExpression: "0 * * * *", label: describeCronExpression("0 * * * *") };
  }

  const time = parseChineseHourMinute(trimmed);
  const weeklyMatch = /每周([一二三四五六日天])/.exec(trimmed);
  if (weeklyMatch) {
    const dow = WEEKDAY_CN_MAP[weeklyMatch[1]!] ?? 1;
    const { hour, minute } = time ?? { hour: 10, minute: 0 };
    const expr = `${minute} ${hour} * * ${dow}`;
    return { cronExpression: expr, label: describeCronExpression(expr) };
  }
  if (/工作日/.test(trimmed)) {
    const { hour, minute } = time ?? { hour: 9, minute: 0 };
    const expr = `${minute} ${hour} * * 1-5`;
    return { cronExpression: expr, label: describeCronExpression(expr) };
  }
  if (/每天|每日/.test(trimmed) || time) {
    const { hour, minute } = time ?? { hour: 9, minute: 0 };
    const expr = `${minute} ${hour} * * *`;
    return { cronExpression: expr, label: describeCronExpression(expr) };
  }
  return null;
}

/**
 * 当用户未单独填写标题时，从执行内容首行自动提炼简短标题。
 */
export function deriveQuickTaskTitle(content: string, maxLength = 24): string {
  const firstLine = content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  if (!firstLine) return "未命名任务";
  const cleaned = firstLine
    .replace(/^(?:每天|每日|工作日|每周[一二三四五六日天]|每小时|每\s*\d+\s*分钟|每半小时)\s*/u, "")
    .replace(/^(?:(?:早上|上午|中午|下午|晚上)?\s*\d{1,2}\s*(?:[:：]\s*\d{1,2}|点(?:\s*半|\s*\d{1,2}\s*分?)?))\s*/u, "")
    .replace(/^(?:请|帮我|自动)?\s*/u, "")
    .trim();
  const base = cleaned || firstLine;
  return base.length > maxLength ? `${base.slice(0, maxLength - 1)}…` : base;
}
