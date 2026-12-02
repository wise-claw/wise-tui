import type {
  BotAvatarStyle,
  BotBackgroundTask,
  BotRosterItem,
  CollabAgentGroup,
  CollabAgentProfile,
} from "../../types/collaboration";
import type { AgentAutomation } from "../../services/collaboration/agentAutomations";
import { formatAutomationIntervalLabel } from "../Collaboration/agents/globalAgentWorkspaceState";

export type BotRosterFilter = "all" | "running" | "approval" | "unread";

export type BotWorkbenchSelection =
  | { kind: "bot"; agentId: string }
  | { kind: "team"; groupId: string }
  | null;

export const BOT_TEAM_ACCENT_COLORS = [
  "#4f46e5",
  "#0284c7",
  "#0d9488",
  "#d97706",
  "#ec4899",
  "#7c3aed",
] as const;

export function filterBotTeams(
  teams: readonly CollabAgentGroup[],
  opts: { query?: string; filter?: BotRosterFilter },
): CollabAgentGroup[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const filter = opts.filter ?? "all";
  return teams.filter((team) => {
    if (team.archivedAt) return false;
    if (filter === "running") {
      const activeMembers =
        team.runningMemberCount ??
        team.members.filter((m) => m.taskState === "running" || m.taskState === "ready").length;
      if (activeMembers <= 0) return false;
    } else if (filter === "approval" || filter === "unread") {
      // Teams do not hold individual approval queues directly; hide when strictly filtering approvals/unread unless query matches.
      if (filter === "approval") return false;
    }
    if (!q) return true;
    return (
      team.name.toLowerCase().includes(q) ||
      (team.description ?? "").toLowerCase().includes(q) ||
      (team.latestMessagePreview ?? "").toLowerCase().includes(q) ||
      team.members.some(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          (m.roleBadge ?? "").toLowerCase().includes(q),
      )
    );
  });
}

export function indexTeamsByAgentId(
  teams: readonly CollabAgentGroup[],
): Map<string, CollabAgentGroup[]> {
  const map = new Map<string, CollabAgentGroup[]>();
  for (const team of teams) {
    if (team.archivedAt) continue;
    for (const member of team.members) {
      const list = map.get(member.agentId);
      if (list) list.push(team);
      else map.set(member.agentId, [team]);
    }
  }
  return map;
}

export function resolveInitialWorkbenchSelection(
  roster: readonly BotRosterItem[],
  teams: readonly CollabAgentGroup[],
  requestedBotId: string | null | undefined,
  current: BotWorkbenchSelection,
): BotWorkbenchSelection {
  if (requestedBotId && roster.some((r) => r.agent.id === requestedBotId)) {
    return { kind: "bot", agentId: requestedBotId };
  }
  if (current) {
    if (current.kind === "team" && teams.some((t) => !t.archivedAt && t.id === current.groupId)) {
      return current;
    }
    if (current.kind === "bot" && roster.some((r) => r.agent.id === current.agentId)) {
      return current;
    }
  }
  const activeTeam = teams.find((t) => !t.archivedAt);
  if (roster[0]) {
    return { kind: "bot", agentId: roster[0].agent.id };
  }
  if (activeTeam) {
    return { kind: "team", groupId: activeTeam.id };
  }
  return null;
}

export const BOT_AVATAR_STYLE_OPTIONS: { value: BotAvatarStyle; label: string }[] = [
  { value: "pixel", label: "像素搭档" },
  { value: "blob", label: "灵动气泡" },
  { value: "mascot", label: "桌宠伙伴" },
  { value: "spark", label: "星芒探索" },
  { value: "orb", label: "光球智核" },
];

export interface EngineBadgeInfo {
  label: string;
  short: string;
  color: string;
}

export function engineDisplayBadge(engineId: string | null | undefined): EngineBadgeInfo {
  const normalized = (engineId || "claude").trim().toLowerCase();
  switch (normalized) {
    case "codex":
    case "codex-rpc":
      return { label: "Codex", short: "CX", color: "#10a37f" };
    case "antigravity":
      return { label: "Antigravity", short: "AG", color: "#6366f1" };
    case "cursor":
      return { label: "Cursor", short: "CR", color: "#0ea5e9" };
    case "deepseek":
      return { label: "DeepSeek", short: "DS", color: "#2563eb" };
    case "codebuddy":
      return { label: "CodeBuddy", short: "CB", color: "#10b981" };
    case "opencode":
      return { label: "OpenCode", short: "OC", color: "#f97316" };
    case "qoder":
      return { label: "Qoder", short: "QD", color: "#8b5cf6" };
    default:
      return { label: "Claude Code", short: "CC", color: "#d97757" };
  }
}

export function filterBotRoster(
  items: readonly BotRosterItem[],
  opts: { query?: string; filter?: BotRosterFilter },
): BotRosterItem[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const filter = opts.filter ?? "all";
  return items.filter((item) => {
    if (filter === "running" && item.runningTaskCount + item.runningBgTaskCount <= 0) {
      return false;
    }
    if (filter === "approval" && item.pendingApprovalCount <= 0) {
      return false;
    }
    if (filter === "unread" && !item.hasUnread) {
      return false;
    }
    if (!q) return true;
    return (
      item.agent.name.toLowerCase().includes(q) ||
      item.agent.description.toLowerCase().includes(q) ||
      item.roleBadge.toLowerCase().includes(q) ||
      item.latestPreview.toLowerCase().includes(q) ||
      item.agent.engineId.toLowerCase().includes(q)
    );
  });
}

export function partitionBotRoster(items: readonly BotRosterItem[]): {
  pinned: BotRosterItem[];
  regular: BotRosterItem[];
} {
  const pinned: BotRosterItem[] = [];
  const regular: BotRosterItem[] = [];
  for (const item of items) {
    if (item.pinned) pinned.push(item);
    else regular.push(item);
  }
  return { pinned, regular };
}

export function partitionBackgroundTasks(tasks: readonly BotBackgroundTask[]): {
  active: BotBackgroundTask[];
  delivered: BotBackgroundTask[];
  failedOrCancelled: BotBackgroundTask[];
} {
  const active: BotBackgroundTask[] = [];
  const delivered: BotBackgroundTask[] = [];
  const failedOrCancelled: BotBackgroundTask[] = [];
  for (const task of tasks) {
    if (task.status === "queued" || task.status === "running") {
      active.push(task);
    } else if (task.status === "completed") {
      delivered.push(task);
    } else {
      failedOrCancelled.push(task);
    }
  }
  return { active, delivered, failedOrCancelled };
}

export function resolveInitialBotId(
  roster: readonly BotRosterItem[],
  requestedBotId: string | null | undefined,
  currentSelectedId: string | null,
): string | null {
  if (requestedBotId && roster.some((r) => r.agent.id === requestedBotId)) {
    return requestedBotId;
  }
  if (currentSelectedId && roster.some((r) => r.agent.id === currentSelectedId)) {
    return currentSelectedId;
  }
  return roster[0]?.agent.id ?? null;
}

export function formatRelativeBotTime(ts: number, now = Date.now()): string {
  if (!ts || ts <= 0) return "";
  const diffMs = Math.max(0, now - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const d = new Date(ts);
  const n = new Date(now);
  if (
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate()
  ) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  const diffDays = Math.floor(diffMs / 86_400_000);
  if (diffDays === 1) return "昨天";
  return d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function formatBgTaskElapsed(
  createdAt: number,
  updatedAt: number,
  status: BotBackgroundTask["status"],
  now = Date.now(),
): string {
  const end = status === "queued" || status === "running" ? now : updatedAt || now;
  const secs = Math.max(0, Math.floor((end - createdAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function buildBotDeliverableFollowupPrompt(task: BotBackgroundTask): string {
  const engine = engineDisplayBadge(task.engineId).label;
  const excerpt = (task.resultMarkdown || task.summary || "").trim().slice(0, 1500);
  return `请结合后台任务「${task.title}」（由 ${task.workerAgentName || engine} · ${engine} 完成）的回传成果继续推进或给出汇总建议：\n\n${excerpt}`;
}

export function summarizeBotRosterStats(items: readonly BotRosterItem[]): {
  total: number;
  running: number;
  pendingApprovals: number;
  unread: number;
} {
  let running = 0;
  let pendingApprovals = 0;
  let unread = 0;
  for (const item of items) {
    if (item.runningTaskCount + item.runningBgTaskCount > 0) running += 1;
    pendingApprovals += item.pendingApprovalCount;
    if (item.hasUnread) unread += 1;
  }
  return { total: items.length, running, pendingApprovals, unread };
}

export function extractBotPersonaSummary(
  agent: Pick<CollabAgentProfile, "description" | "draft"> | null | undefined,
): string {
  const desc = agent?.description?.trim();
  if (desc) return desc;
  const soul = agent?.draft?.soulMd?.trim() ?? "";
  if (soul) {
    for (const rawLine of soul.split(/\r?\n/)) {
      const line = rawLine
        .trim()
        .replace(/^#+\s*/, "")
        .replace(/^[-*]\s+/, "")
        .replace(/\*\*/g, "")
        .trim();
      if (!line || line === "身份" || line === "角色" || line.length < 6) continue;
      return line.length > 96 ? `${line.slice(0, 96)}…` : line;
    }
  }
  return "告诉我你想完成的目标，我会自动结合工作区文件、长期记忆与技能为你交付结果，高风险操作前会先征求你的确认。";
}

function formatCronHumanShort(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `定时 ${expr}`;
  const [minStr, hourStr, dom, month, dow] = parts;
  const min = Number(minStr);
  const hour = Number(hourStr);
  if (
    !Number.isInteger(min) ||
    !Number.isInteger(hour) ||
    min < 0 ||
    min > 59 ||
    hour < 0 ||
    hour > 23 ||
    dom !== "*" ||
    month !== "*"
  ) {
    return `定时 ${expr}`;
  }
  const timeText = `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  if (dow === "*") return `每天 ${timeText}`;
  if (dow === "1-5") return `工作日 ${timeText}`;
  if (dow === "0,6" || dow === "6,0") return `周末 ${timeText}`;
  return `定时 ${expr}`;
}

export function formatRoutineTriggerShort(
  routine: Pick<AgentAutomation, "triggerKind" | "scheduleExpr" | "intervalMinutes" | "eventName">,
): string {
  switch (routine.triggerKind) {
    case "cron":
      return routine.scheduleExpr ? formatCronHumanShort(routine.scheduleExpr) : "定时 Cron";
    case "webhook":
      return "Webhook";
    case "event":
      return routine.eventName ? `事件 · ${routine.eventName}` : "事件触发";
    default:
      return formatAutomationIntervalLabel(routine.intervalMinutes || 60);
  }
}

export function buildSaveReplyFilePath(
  threadTitle: string | null | undefined,
  botName: string | null | undefined,
  now = new Date(),
): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  const rawBase = (threadTitle && threadTitle !== "新对话" ? threadTitle : botName || "output").trim();
  const safeBase =
    rawBase
      .replace(/[\\/:*?"<>|\r\n]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "output";
  return `outputs/${yyyy}-${mm}-${dd}-${hh}${min}-${safeBase}.md`;
}

export function buildBrowserPageCitePrompt(url: string, title?: string | null): string {
  const cleanUrl = url.trim();
  if (!cleanUrl) return "";
  const cleanTitle = (title ?? "").trim();
  if (cleanTitle && cleanTitle !== cleanUrl) {
    return `请参考我当前打开的网页「${cleanTitle}」（${cleanUrl}）：`;
  }
  return `请参考我当前打开的网页 ${cleanUrl}：`;
}

export function extractMemoryDraftFromReply(replyText: string | null | undefined): string {
  const raw = (replyText ?? "").trim();
  if (!raw) return "";
  const lines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/^[-*>]\s+/, "")
      .replace(/`+/g, "")
      .trim();
    if (!cleaned || cleaned.startsWith("```") || cleaned.startsWith("---")) continue;
    lines.push(cleaned);
    if (lines.join("；").length >= 160 || lines.length >= 2) break;
  }
  const joined = lines.join("；");
  return joined.length > 220 ? `${joined.slice(0, 220)}…` : joined;
}
