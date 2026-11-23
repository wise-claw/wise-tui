import type { ClaudeMessage, ClaudeSession } from "../../../types";
import type { CollabAgentProfile, CollabAttempt, CollabRequirementSnapshot } from "../../../types/collaboration";
import { findGlobalBotTemplate } from "../../../services/collaboration/botTemplates";

export interface GlobalAgentConversationState {
  hiddenRunIds: string[];
  conversationSinceMs: number | null;
}

export interface GlobalAgentAutomationMeta {
  id: string;
  name: string;
  triggerKind: "interval" | "event" | string;
}

export interface GlobalAgentFailedRun {
  requirementId: string;
  body: string;
  reason: string;
  timestamp: number;
}

export interface GlobalAgentTimelineResult {
  messages: ClaudeMessage[];
  isActive: boolean;
  activeRun: CollabRequirementSnapshot | null;
  activeAttempt: CollabAttempt | null;
  latestFailedRun: GlobalAgentFailedRun | null;
}

const ACTIVE_ATTEMPT_STATES = new Set(["claimed", "running", "stop_requested", "stop_pending"]);
const ACTIVE_TASK_STATES = new Set(["ready", "running", "checking"]);

export function conversationStorageKey(agentId: string): string {
  return `wise.globalAgent.conversation.${agentId}`;
}

export function legacyHiddenRunsStorageKey(agentId: string): string {
  return `wise.globalAgent.hiddenRuns.${agentId}`;
}

export function parseGlobalAgentConversationState(
  raw: string | null,
  legacyHiddenRaw?: string | null,
): GlobalAgentConversationState {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<GlobalAgentConversationState>;
      const hiddenRunIds = Array.isArray(parsed.hiddenRunIds)
        ? parsed.hiddenRunIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      const conversationSinceMs =
        typeof parsed.conversationSinceMs === "number" && Number.isFinite(parsed.conversationSinceMs)
          ? parsed.conversationSinceMs
          : null;
      return { hiddenRunIds, conversationSinceMs };
    } catch {
      // fall through to legacy or empty state
    }
  }
  if (legacyHiddenRaw) {
    try {
      const legacy = JSON.parse(legacyHiddenRaw) as unknown;
      if (Array.isArray(legacy)) {
        return {
          hiddenRunIds: legacy.filter((id): id is string => typeof id === "string" && id.length > 0),
          conversationSinceMs: null,
        };
      }
    } catch {
      // ignore malformed storage
    }
  }
  return { hiddenRunIds: [], conversationSinceMs: null };
}

export function extractAutomationMeta(run: CollabRequirementSnapshot): GlobalAgentAutomationMeta | null {
  for (const task of run.tasks) {
    const raw = task.spec?.automation;
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id : "";
      const name = typeof record.name === "string" ? record.name : run.requirement.title;
      const triggerKind = typeof record.triggerKind === "string" ? record.triggerKind : "interval";
      if (id || name) {
        return { id, name, triggerKind };
      }
    }
  }
  return null;
}

export function isRunActive(run: CollabRequirementSnapshot, liveSessions: ClaudeSession[]): boolean {
  if (run.requirement.controlStatus === "cancelled" || run.requirement.controlStatus === "paused") {
    return false;
  }
  for (const attempt of run.attempts) {
    if (ACTIVE_ATTEMPT_STATES.has(attempt.state)) {
      return true;
    }
    if (attempt.sessionId) {
      const live = liveSessions.find((s) => s.id === attempt.sessionId || s.claudeSessionId === attempt.sessionId);
      if (live && (live.status === "running" || live.status === "connecting")) {
        return true;
      }
    }
  }
  return run.tasks.some((t) => t.active && ACTIVE_TASK_STATES.has(t.state));
}

function extractAttemptReply(attempt: CollabAttempt): string | null {
  const result = attempt.resultJson as { reply?: unknown } | null;
  if (typeof result?.reply === "string" && result.reply.trim()) {
    return result.reply;
  }
  const reported = attempt.reported as { summary?: unknown } | null;
  if (typeof reported?.summary === "string" && reported.summary.trim()) {
    return reported.summary;
  }
  return null;
}

function extractAttemptFailureReason(attempt: CollabAttempt): string | null {
  const result = attempt.resultJson as { failureReason?: unknown; message?: unknown } | null;
  if (typeof result?.failureReason === "string" && result.failureReason.trim()) {
    return result.failureReason.trim();
  }
  if (typeof result?.message === "string" && result.message.trim()) {
    return result.message.trim();
  }
  if (attempt.result === "stopped") {
    return "已停止本次执行";
  }
  if (attempt.result === "blocked") {
    return "任务等待外部条件或补充信息";
  }
  if (attempt.result === "failed") {
    return "执行未完成";
  }
  return null;
}

/**
 * Projects visible Global Agent runs + live streaming sessions into the chat message timeline,
 * active execution pointers (for instant streaming indicator and Cancel), and failure status.
 */
export function buildGlobalAgentTimeline(
  runs: CollabRequirementSnapshot[],
  liveSessions: ClaudeSession[],
): GlobalAgentTimelineResult {
  const messages: ClaudeMessage[] = [];
  let id = 0;
  let isActive = false;
  let activeRun: CollabRequirementSnapshot | null = null;
  let activeAttempt: CollabAttempt | null = null;
  let latestFailedRun: GlobalAgentFailedRun | null = null;

  for (const run of runs) {
    const autoMeta = extractAutomationMeta(run);
    const userContent = autoMeta
      ? `【${autoMeta.triggerKind === "event" ? "事件触发" : "定时任务"} · ${autoMeta.name}】\n${run.requirement.body}`
      : run.requirement.body;
    messages.push({
      id: ++id,
      role: "user",
      content: userContent,
      parts: [],
      timestamp: run.requirement.createdAt,
    });

    const sortedAttempts = [...run.attempts].sort((a, b) => a.createdAt - b.createdAt);
    const runActive = isRunActive(run, liveSessions);
    if (runActive) {
      isActive = true;
      activeRun = run;
      activeAttempt =
        [...sortedAttempts].reverse().find((a) => ACTIVE_ATTEMPT_STATES.has(a.state)) ??
        sortedAttempts[sortedAttempts.length - 1] ??
        null;
    }

    let renderedAssistant = false;
    // Prefer live streaming messages or the latest succeeded/replied attempt instead of duplicating retries.
    const reversedAttempts = [...sortedAttempts].reverse();
    const liveAttempt = reversedAttempts.find((a) => {
      if (!a.sessionId) return false;
      const live = liveSessions.find((s) => s.id === a.sessionId || s.claudeSessionId === a.sessionId);
      return Boolean(live && live.messages.some((m) => m.role === "assistant"));
    });

    if (liveAttempt?.sessionId) {
      const live = liveSessions.find((s) => s.id === liveAttempt.sessionId || s.claudeSessionId === liveAttempt.sessionId);
      const responses = live?.messages.filter((m) => m.role === "assistant") ?? [];
      for (const response of responses) {
        messages.push({ ...response, id: ++id });
        renderedAssistant = true;
      }
    }

    if (!renderedAssistant) {
      const repliedAttempt = reversedAttempts.find((a) => extractAttemptReply(a) !== null);
      if (repliedAttempt) {
        const reply = extractAttemptReply(repliedAttempt)!;
        messages.push({
          id: ++id,
          role: "assistant",
          content: reply,
          parts: [],
          timestamp: repliedAttempt.finishedAt ?? repliedAttempt.createdAt,
        });
        renderedAssistant = true;
      }
    }

    const latestAttempt = sortedAttempts[sortedAttempts.length - 1];
    const primaryTask = run.tasks.find((t) => t.active) ?? run.tasks[0];
    const runCancelled = run.requirement.controlStatus === "cancelled" || primaryTask?.state === "cancelled";
    const runFailed = !runActive && !runCancelled && (primaryTask?.state === "failed" || latestAttempt?.result === "failed" || latestAttempt?.result === "blocked");

    if (!renderedAssistant && runCancelled) {
      messages.push({
        id: ++id,
        role: "assistant",
        content: "_本次任务已停止。_",
        parts: [],
        timestamp: latestAttempt?.finishedAt ?? run.requirement.updatedAt,
      });
    } else if (!renderedAssistant && runFailed) {
      const reason =
        (latestAttempt ? extractAttemptFailureReason(latestAttempt) : null) ??
        "执行失败，请重试或查看任务详情";
      messages.push({
        id: ++id,
        role: "assistant",
        content: `> 执行未完成：${reason}`,
        parts: [],
        timestamp: latestAttempt?.finishedAt ?? run.requirement.updatedAt,
      });
      latestFailedRun = {
        requirementId: run.requirement.id,
        body: run.requirement.body,
        reason,
        timestamp: latestAttempt?.finishedAt ?? run.requirement.updatedAt,
      };
    } else if (runFailed && latestAttempt) {
      const reason = extractAttemptFailureReason(latestAttempt) ?? "执行未完成";
      latestFailedRun = {
        requirementId: run.requirement.id,
        body: run.requirement.body,
        reason,
        timestamp: latestAttempt.finishedAt ?? run.requirement.updatedAt,
      };
    }
  }

  return { messages, isActive, activeRun, activeAttempt, latestFailedRun };
}

export interface GlobalAgentStarterContext {
  localSkills?: { slug: string; name: string; description?: string }[];
  routines?: { id: string; name: string; prompt?: string; enabled?: boolean }[];
  boundRepositoryName?: string | null;
  memoryCount?: number;
  recentFiles?: { relativePath: string; name: string }[];
}

export function buildGlobalAgentStarterPrompts(
  agent: CollabAgentProfile | null,
  ctx?: GlobalAgentStarterContext,
): string[] {
  if (!agent) {
    return ["介绍一下你能做什么", "帮我整理今天的工作重点"];
  }
  const prompts: string[] = [];
  const pushUnique = (text: string) => {
    const clean = text.trim();
    if (clean && !prompts.includes(clean)) {
      prompts.push(clean);
    }
  };

  const name = agent.name.trim();
  const desc = agent.description.trim();
  const skills = agent.draft.skillBindings ?? [];
  const localSkills = ctx?.localSkills ?? [];
  const boundRepo = ctx?.boundRepositoryName?.trim() || "";
  const memoryCount = ctx?.memoryCount ?? 0;
  const recentFiles = (ctx?.recentFiles ?? []).filter(
    (f) => !["agent.json", "SOUL.md", "AGENTS.md"].includes(f.relativePath),
  );
  const template = findGlobalBotTemplate(agent.draft.templateId);

  // 1. Primary contextual opener: bound repo, recent file, template, or intro
  if (boundRepo) {
    if (name.includes("日报") || desc.includes("日报")) {
      pushUnique(`结合「${boundRepo}」近期提交与变更，生成今天的中文工作日报`);
    } else if (name.includes("周报") || desc.includes("周报")) {
      pushUnique(`结合「${boundRepo}」本周提交进展，梳理本周工作周报与下周计划`);
    } else {
      pushUnique(`梳理「${boundRepo}」当前重点变更、风险与下一步建议`);
    }
  } else if (recentFiles.length > 0) {
    const latest = recentFiles[0]!;
    pushUnique(`基于工作区文件 \`${latest.relativePath}\` 继续整理或更新`);
  } else if (template?.starterPrompts?.length) {
    pushUnique(template.starterPrompts[0]!);
  } else if (desc) {
    pushUnique("介绍一下你擅长处理的任务和当前配置");
  } else {
    pushUnique("介绍一下你能做什么");
  }

  // 2. Skill-driven or role-driven action
  if (localSkills.length > 0) {
    const topSkill = localSkills[0]!;
    pushUnique(`用「${topSkill.name || topSkill.slug}」技能帮我完成一次任务`);
  } else if (skills.length > 0) {
    const firstSkill = skills[0].label || skills[0].id;
    pushUnique(`用「${firstSkill}」技能帮我完成一次示例任务`);
  } else if (template?.starterPrompts && template.starterPrompts.length > 1) {
    pushUnique(template.starterPrompts[1]!);
  } else if (name.includes("日报") || desc.includes("日报")) {
    pushUnique("帮我生成今天的中文工作日报模板");
  } else if (name.includes("周报") || desc.includes("周报")) {
    pushUnique("帮我梳理本周工作进展与下周计划");
  } else {
    pushUnique("帮我整理今天的工作重点");
  }

  // 3. Memory onboarding only when the Bot has no saved memories yet
  if (prompts.length < 3) {
    if (agent.draft.memoryPolicy?.enabled && memoryCount === 0) {
      pushUnique("记住我的输出偏好：结论先行、条理清晰、用中文回复");
    } else if (template?.starterPrompts && template.starterPrompts.length > 2) {
      pushUnique(template.starterPrompts[2]!);
    } else if (localSkills.length === 0 && skills.length === 0) {
      pushUnique("在你的工作目录中帮我创建一个常用技能");
    } else {
      pushUnique("盘点当前工作区已有资料并给出下一步建议");
    }
  }

  return prompts.slice(0, 3);
}

export function formatAutomationIntervalLabel(minutes: number): string {
  const safe = Math.max(1, Math.round(minutes));
  if (safe % 1440 === 0) {
    return `每 ${safe / 1440} 天`;
  }
  if (safe % 60 === 0) {
    return `每 ${safe / 60} 小时`;
  }
  if (safe > 60) {
    const hours = Math.floor(safe / 60);
    const rem = safe % 60;
    return `每 ${hours} 小时 ${rem} 分钟`;
  }
  return `每 ${safe} 分钟`;
}

export function snapIntervalForUnitChange(currentMinutes: number, nextUnit: 1 | 60 | 1440): number {
  const safe = Math.max(1, Math.round(currentMinutes));
  const units = Math.max(1, Math.round(safe / nextUnit));
  return Math.min(525600, units * nextUnit);
}
