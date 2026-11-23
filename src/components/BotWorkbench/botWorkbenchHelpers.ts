import type {
  BotAvatarStyle,
  BotBackgroundTask,
  BotRosterItem,
} from "../../types/collaboration";

export type BotRosterFilter = "all" | "running" | "approval" | "unread";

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
    case "gemini":
      return { label: "Gemini", short: "GM", color: "#4285f4" };
    case "antigravity":
      return { label: "Antigravity", short: "AG", color: "#6366f1" };
    case "cursor":
      return { label: "Cursor", short: "CR", color: "#0ea5e9" };
    case "deepseek":
      return { label: "DeepSeek", short: "DS", color: "#2563eb" };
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
