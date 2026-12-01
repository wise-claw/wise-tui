import type { ClaudeMessage, ClaudeSession, PermissionRequest, QuestionRequest, ToolUsePart } from "../types";
import type { WisePetState } from "../components/MascotPet/WisePetSprite";

export const WISE_MASCOT_SESSION_STATE_EVENT = "wise-mascot-session-state";
export const WISE_MASCOT_REQUEST_STATE_EVENT = "wise-mascot-request-state";
export const WISE_MASCOT_SELECT_SESSION_EVENT = "wise-mascot-select-session";
export const WISE_MASCOT_CANCEL_SESSION_EVENT = "wise-mascot-cancel-session";
export const WISE_MASCOT_RESPOND_PERMISSION_EVENT = "wise-mascot-respond-permission";
export const WISE_MASCOT_RESPOND_QUESTION_EVENT = "wise-mascot-respond-question";
export const WISE_MASCOT_SUBMIT_PROMPT_EVENT = "wise-mascot-submit-prompt";
export const WISE_MASCOT_SUBMIT_RESULT_EVENT = "wise-mascot-submit-result";
export const WISE_MASCOT_NEW_SESSION_EVENT = "wise-mascot-new-session";
export const WISE_MASCOT_OPEN_NOTIFICATIONS_EVENT = "wise-mascot-open-notifications";
export const WISE_MASCOT_VISIBILITY_EVENT = "wise-mascot-visibility";

export type WiseMascotPermissionResponse = "allow_once" | "allow_always" | "deny";

export interface WiseMascotSubmitResult {
  sessionId: string;
  ok: boolean;
  queued: boolean;
  error?: string;
}

export type WiseMascotSessionPhase =
  | "permission"
  | "question"
  | "tool"
  | "thinking"
  | "streaming"
  | "connecting"
  | "completed"
  | "error"
  | "cancelled"
  | "idle";

export interface WiseMascotPermissionSummary {
  id: string;
  tool: string;
  description: string;
}

export interface WiseMascotQuestionOption {
  value: string;
  label: string;
}

export interface WiseMascotQuestionSummary {
  id: string;
  text: string;
  options: WiseMascotQuestionOption[];
  multiSelect: boolean;
}

export interface WiseMascotSessionItem {
  sessionId: string;
  title: string;
  repositoryName: string;
  status: ClaudeSession["status"];
  phase: WiseMascotSessionPhase;
  activityLabel: string;
  previewText: string;
  toolCount: number;
  startedAt: number | null;
  completedAt: number | null;
  isActive: boolean;
  permission: WiseMascotPermissionSummary | null;
  question: WiseMascotQuestionSummary | null;
}

export interface WiseMascotRecentEvent {
  kind: "completed" | "error" | "cancelled";
  sessionId: string;
  title: string;
  summary: string;
  previewText?: string;
  at: number;
}

export interface WiseMascotSessionSnapshot {
  petState: WisePetState;
  activeSessionId: string | null;
  activeRepositoryName: string | null;
  runningCount: number;
  pendingPermissionCount: number;
  pendingQuestionCount: number;
  errorCount: number;
  primarySession: WiseMascotSessionItem | null;
  sessions: WiseMascotSessionItem[];
  recentEvent: WiseMascotRecentEvent | null;
  updatedAt: number;
}

export interface MascotSessionControlLookup {
  getPendingPermission: (sessionId: string) => PermissionRequest | null;
  getPendingQuestion: (sessionId: string) => QuestionRequest | null;
}

export const MASCOT_RECENT_EVENT_TTL_MS = 5500;
const MAX_SNAPSHOT_SESSIONS = 4;

function truncateLabel(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function resolveMascotSessionTitle(session: Pick<ClaudeSession, "repositoryName" | "threadName" | "repositoryPath" | "id">): string {
  const threadName = session.threadName?.trim();
  if (threadName) return truncateLabel(threadName, 18);
  const repoName = session.repositoryName?.trim();
  if (repoName) return truncateLabel(repoName, 18);
  const pathTail = session.repositoryPath
    ?.split(/[/\\]/)
    .filter(Boolean)
    .pop()
    ?.trim();
  if (pathTail) return truncateLabel(pathTail, 18);
  return truncateLabel(session.id, 12) || "会话";
}

function formatFriendlyToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "工具";
  const lower = trimmed.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "execute_command" || lower === "run_command") {
    return "执行命令";
  }
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    return "读取文件";
  }
  if (lower === "edit" || lower === "write" || lower === "multiedit" || lower === "replace_file_content") {
    return "编辑代码";
  }
  if (lower === "grep" || lower === "glob" || lower === "find_by_name" || lower === "grep_search") {
    return "搜索代码";
  }
  if (lower === "webfetch" || lower === "websearch" || lower === "web_search") {
    return "检索网页";
  }
  if (lower === "agent" || lower === "task" || lower === "subagent") {
    return "子代理协作";
  }
  if (lower === "todowrite") {
    return "更新任务";
  }
  return truncateLabel(trimmed, 14);
}

function extractCurrentTurnMessages(messages: readonly ClaudeMessage[]): ClaudeMessage[] {
  if (messages.length === 0) return [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  return lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages.slice(-4);
}

function resolveRepositoryLabel(session: Pick<ClaudeSession, "repositoryName" | "repositoryPath">): string {
  const repoName = session.repositoryName?.trim();
  if (repoName) return truncateLabel(repoName, 16);
  const pathTail = session.repositoryPath
    ?.split(/[/\\]/)
    .filter(Boolean)
    .pop()
    ?.trim();
  return pathTail ? truncateLabel(pathTail, 16) : "";
}

function stripMarkdownForPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#>*_~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTurnToolStats(messages: readonly ClaudeMessage[]): {
  toolCount: number;
  activeTool: ToolUsePart | null;
  lastTool: ToolUsePart | null;
  latestNonToolKind: "reasoning" | "text" | null;
  latestTextPreview: string;
  latestReasoningPreview: string;
} {
  const turnMsgs = extractCurrentTurnMessages(messages);
  let toolCount = 0;
  let activeTool: ToolUsePart | null = null;
  let lastTool: ToolUsePart | null = null;
  let latestNonToolKind: "reasoning" | "text" | null = null;
  let latestTextRaw = "";
  let latestReasoningRaw = "";

  for (const msg of turnMsgs) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.parts ?? []) {
      if (part.type === "tool_use") {
        toolCount += 1;
        lastTool = part;
        if (part.status === "running" || part.status === "pending") {
          activeTool = part;
        }
      } else if (part.type === "reasoning" && part.text.trim()) {
        latestNonToolKind = "reasoning";
        latestReasoningRaw = part.text;
      } else if (part.type === "text" && part.text.trim()) {
        latestNonToolKind = "text";
        latestTextRaw = part.text;
      }
    }
  }

  return {
    toolCount,
    activeTool,
    lastTool,
    latestNonToolKind,
    latestTextPreview: latestTextRaw ? truncateLabel(stripMarkdownForPreview(latestTextRaw), 56) : "",
    latestReasoningPreview: latestReasoningRaw ? truncateLabel(stripMarkdownForPreview(latestReasoningRaw), 48) : "",
  };
}

export function formatMascotDuration(startedAt: number | null, completedAt: number | null, now = Date.now()): string {
  if (!startedAt || startedAt <= 0) return "";
  const end = completedAt && completedAt >= startedAt ? completedAt : now;
  const sec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分`;
}

function buildSessionItem(
  session: ClaudeSession,
  activeSessionId: string | null,
  control: MascotSessionControlLookup,
  now: number,
): WiseMascotSessionItem {
  const title = resolveMascotSessionTitle(session);
  const repositoryName = resolveRepositoryLabel(session);
  const pendingPerm = control.getPendingPermission(session.id);
  const pendingQuestion = control.getPendingQuestion(session.id);
  const {
    toolCount,
    activeTool,
    lastTool,
    latestNonToolKind,
    latestTextPreview,
    latestReasoningPreview,
  } = extractTurnToolStats(session.messages ?? []);
  const startedAt = session.turnTiming?.startedAt ?? null;
  const completedAt = session.turnTiming?.completedAt ?? null;
  const isActive = session.id === activeSessionId;

  const permission: WiseMascotPermissionSummary | null = pendingPerm
    ? {
        id: pendingPerm.id,
        tool: truncateLabel(pendingPerm.tool || "工具", 18),
        description: truncateLabel(pendingPerm.description || pendingPerm.tool || "需要权限确认", 64),
      }
    : null;

  const question: WiseMascotQuestionSummary | null = pendingQuestion
    ? {
        id: pendingQuestion.id,
        text: truncateLabel(pendingQuestion.question || "等待你选择下一步", 64),
        options: (pendingQuestion.options ?? [])
          .filter((opt) => opt && typeof opt.value === "string" && opt.value.trim())
          .slice(0, 4)
          .map((opt) => ({
            value: opt.value.trim(),
            label: truncateLabel(opt.label?.trim() || opt.value.trim(), 20),
          })),
        multiSelect: Boolean(pendingQuestion.multiSelect),
      }
    : null;

  const base = {
    sessionId: session.id,
    title,
    repositoryName,
    status: session.status,
    toolCount,
    startedAt,
    completedAt,
    isActive,
  };

  if (permission) {
    return {
      ...base,
      phase: "permission",
      activityLabel: `权限待确认 · ${permission.tool}`,
      previewText: permission.description,
      permission,
      question,
    };
  }

  if (question) {
    return {
      ...base,
      phase: "question",
      activityLabel: "等待回答问题",
      previewText: question.text,
      permission: null,
      question,
    };
  }

  if (session.status === "connecting") {
    return {
      ...base,
      phase: "connecting",
      activityLabel: "连接中…",
      previewText: "",
      permission: null,
      question: null,
    };
  }

  if (session.status === "running") {
    const runningTool = activeTool ?? (latestNonToolKind === null ? lastTool : null);
    if (runningTool) {
      const friendly = formatFriendlyToolName(runningTool.name);
      const label = toolCount > 1 ? `第 ${toolCount} 步 · ${friendly}` : friendly;
      return {
        ...base,
        phase: "tool",
        activityLabel: label,
        previewText: latestTextPreview || latestReasoningPreview,
        permission: null,
        question: null,
      };
    }
    if (latestNonToolKind === "reasoning") {
      return {
        ...base,
        phase: "thinking",
        activityLabel: toolCount > 0 ? `思考中 · 已执行 ${toolCount} 步` : "思考中…",
        previewText: latestReasoningPreview,
        permission: null,
        question: null,
      };
    }
    if (latestNonToolKind === "text") {
      return {
        ...base,
        phase: "streaming",
        activityLabel: toolCount > 0 ? `生成回复 · ${toolCount} 步` : "正在回复…",
        previewText: latestTextPreview,
        permission: null,
        question: null,
      };
    }
    return {
      ...base,
      phase: "thinking",
      activityLabel: "执行中…",
      previewText: latestTextPreview || latestReasoningPreview,
      permission: null,
      question: null,
    };
  }

  if (session.status === "error") {
    return {
      ...base,
      phase: "error",
      activityLabel: "执行出错",
      previewText: latestTextPreview,
      permission: null,
      question: null,
    };
  }

  if (session.status === "cancelled") {
    return {
      ...base,
      phase: "cancelled",
      activityLabel: "已停止",
      previewText: latestTextPreview,
      permission: null,
      question: null,
    };
  }

  if (session.status === "completed") {
    const dur = formatMascotDuration(startedAt, completedAt, now);
    const label = dur ? `已完成 · ${dur}` : toolCount > 0 ? `已完成 · ${toolCount} 步` : "已完成";
    return {
      ...base,
      phase: "completed",
      activityLabel: label,
      previewText: latestTextPreview,
      permission: null,
      question: null,
    };
  }

  return {
    ...base,
    phase: "idle",
    activityLabel: "待命中",
    previewText: latestTextPreview,
    permission: null,
    question: null,
  };
}

function sessionPriorityScore(item: WiseMascotSessionItem, recentEventSessionId: string | null): number {
  let score = 0;
  if (item.phase === "permission") score += 1000;
  else if (item.phase === "question") score += 900;
  else if (item.status === "running" || item.status === "connecting") score += 600;
  else if (item.sessionId === recentEventSessionId && item.phase === "error") score += 450;
  else if (item.sessionId === recentEventSessionId && item.phase === "completed") score += 400;
  else if (item.phase === "error") score += 250;
  else if (item.isActive) score += 150;
  else if (item.phase === "completed") score += 80;

  if (item.isActive) score += 40;
  if (item.sessionId === recentEventSessionId) score += 25;
  return score;
}

export function buildWiseMascotSessionSnapshot(input: {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
  activeRepositoryName?: string | null;
  control: MascotSessionControlLookup;
  recentEvent: WiseMascotRecentEvent | null;
  now?: number;
}): WiseMascotSessionSnapshot {
  const now = input.now ?? Date.now();
  const activeRecentEvent =
    input.recentEvent && now - input.recentEvent.at <= MASCOT_RECENT_EVENT_TTL_MS
      ? input.recentEvent
      : null;

  const items = input.sessions.map((session) =>
    buildSessionItem(session, input.activeSessionId, input.control, now),
  );

  let runningCount = 0;
  let pendingPermissionCount = 0;
  let pendingQuestionCount = 0;
  let errorCount = 0;

  for (const item of items) {
    if (item.status === "running" || item.status === "connecting") runningCount += 1;
    if (item.permission) pendingPermissionCount += 1;
    if (item.question) pendingQuestionCount += 1;
    if (item.status === "error") errorCount += 1;
  }

  const recentSessionId = activeRecentEvent?.sessionId ?? null;
  const interesting = items
    .filter(
      (item) =>
        item.permission !== null ||
        item.question !== null ||
        item.status === "running" ||
        item.status === "connecting" ||
        item.sessionId === recentSessionId ||
        item.isActive,
    )
    .sort((a, b) => {
      const diff = sessionPriorityScore(b, recentSessionId) - sessionPriorityScore(a, recentSessionId);
      if (diff !== 0) return diff;
      return (b.startedAt ?? 0) - (a.startedAt ?? 0);
    })
    .slice(0, MAX_SNAPSHOT_SESSIONS);

  const primarySession = interesting[0] ?? null;

  let petState: WisePetState = "idle";
  if (pendingPermissionCount > 0 || pendingQuestionCount > 0) {
    petState = "permission";
  } else if (runningCount > 0) {
    petState = "working";
  } else if (activeRecentEvent?.kind === "error") {
    petState = "error";
  } else if (activeRecentEvent?.kind === "completed") {
    petState = "done";
  }

  const activeItem = items.find((item) => item.isActive) ?? null;
  const resolvedActiveRepoName =
    input.activeRepositoryName?.trim() || activeItem?.repositoryName || primarySession?.repositoryName || null;

  return {
    petState,
    activeSessionId: input.activeSessionId,
    activeRepositoryName: resolvedActiveRepoName ? truncateLabel(resolvedActiveRepoName, 18) : null,
    runningCount,
    pendingPermissionCount,
    pendingQuestionCount,
    errorCount,
    primarySession,
    sessions: interesting,
    recentEvent: activeRecentEvent,
    updatedAt: now,
  };
}

export function buildMascotRecentEventSummary(session: ClaudeSession, kind: WiseMascotRecentEvent["kind"], now = Date.now()): WiseMascotRecentEvent {
  const title = resolveMascotSessionTitle(session);
  const { toolCount, latestTextPreview } = extractTurnToolStats(session.messages ?? []);
  const dur = formatMascotDuration(
    session.turnTiming?.startedAt ?? null,
    session.turnTiming?.completedAt ?? now,
    now,
  );
  if (kind === "error") {
    return {
      kind,
      sessionId: session.id,
      title,
      summary: `${title} 执行出错`,
      previewText: latestTextPreview || undefined,
      at: now,
    };
  }
  if (kind === "cancelled") {
    return {
      kind,
      sessionId: session.id,
      title,
      summary: `${title} 已停止`,
      previewText: latestTextPreview || undefined,
      at: now,
    };
  }
  const detail = dur ? `用时 ${dur}` : toolCount > 0 ? `完成 ${toolCount} 步` : "已完成";
  return {
    kind: "completed",
    sessionId: session.id,
    title,
    summary: `${title} · ${detail}`,
    previewText: latestTextPreview || undefined,
    at: now,
  };
}

export function parseWiseMascotSelectSessionPayload(raw: unknown): { sessionId: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const sessionId = (raw as Record<string, unknown>).sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  return { sessionId: sessionId.trim() };
}

export function parseWiseMascotCancelSessionPayload(raw: unknown): { sessionId: string } | null {
  return parseWiseMascotSelectSessionPayload(raw);
}

export function parseWiseMascotRespondPermissionPayload(
  raw: unknown,
): { sessionId: string; response: WiseMascotPermissionResponse } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  const response = obj.response;
  if (!sessionId) return null;
  if (response !== "allow_once" && response !== "allow_always" && response !== "deny") {
    return null;
  }
  return { sessionId, response };
}

export function parseWiseMascotRespondQuestionPayload(
  raw: unknown,
): { sessionId: string; answers: string[]; customAnswer?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  if (!sessionId) return null;
  const rawAnswers = Array.isArray(obj.answers) ? obj.answers : [];
  const answers = rawAnswers
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
  const customAnswer =
    typeof obj.customAnswer === "string" && obj.customAnswer.trim()
      ? obj.customAnswer.trim()
      : undefined;
  if (answers.length === 0 && !customAnswer) return null;
  return { sessionId, answers, customAnswer };
}

export function parseWiseMascotSubmitPromptPayload(
  raw: unknown,
): { sessionId?: string; text: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const text = typeof obj.text === "string" ? obj.text.trim() : "";
  if (!text) return null;
  const sessionId =
    typeof obj.sessionId === "string" && obj.sessionId.trim()
      ? obj.sessionId.trim()
      : undefined;
  return { sessionId, text };
}

export function parseWiseMascotSubmitResultPayload(raw: unknown): WiseMascotSubmitResult | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
  if (!sessionId || typeof obj.ok !== "boolean") return null;
  return {
    sessionId,
    ok: obj.ok,
    queued: Boolean(obj.queued),
    error: typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : undefined,
  };
}

export function parseWiseMascotVisibilityPayload(raw: unknown): { visible: boolean } | null {
  if (!raw || typeof raw !== "object") return null;
  const visible = (raw as Record<string, unknown>).visible;
  if (typeof visible !== "boolean") return null;
  return { visible };
}

export function parseWiseMascotSessionSnapshot(raw: unknown): WiseMascotSessionSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const petState = obj.petState;
  if (
    petState !== "idle" &&
    petState !== "working" &&
    petState !== "permission" &&
    petState !== "done" &&
    petState !== "error" &&
    petState !== "sleep"
  ) {
    return null;
  }
  if (!Array.isArray(obj.sessions)) return null;
  return obj as unknown as WiseMascotSessionSnapshot;
}
