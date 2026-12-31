import type { WorkspaceTodoQuadrant } from "../../types/workspaceTodos";

export interface WorkspaceTodoEditorDraftSnapshot {
  title: string;
  quadrant: WorkspaceTodoQuadrant;
  dueLocal: string;
  body: string;
  hydrated: boolean;
  /** Baseline values when editing started, used to compute `isDirty` across fullscreen remounts. */
  baselineTitle: string;
  baselineQuadrant: WorkspaceTodoQuadrant;
  baselineDueLocal: string;
  baselineBody: string;
}

export interface DueDatePreset {
  label: string;
  value: string;
  timestamp: number;
}

const FALLBACK_TITLE_MAX_LEN = 80;

export function dueAtToLocalInput(dueAt: number | null): string {
  if (dueAt == null) return "";
  const date = new Date(dueAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function localInputToDueAt(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function stripImagesFromMarkdown(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<img\b[^>]*>/gi, " ");
}

/**
 * 从 Markdown 正文首行提取兜底标题：跳过图片与空行，剥离常见排版符号，截断至 80 字。
 */
export function deriveFallbackTitleFromMarkdown(markdown: string): string {
  if (!markdown) return "无标题";
  const withoutImages = stripImagesFromMarkdown(markdown);
  for (const rawLine of withoutImages.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/^>\s*/, "")
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|~~|`)/g, "")
      .replace(/\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      return cleaned.slice(0, FALLBACK_TITLE_MAX_LEN);
    }
  }
  return "无标题";
}

/**
 * 统计正文可见字符数：忽略图片语法（避免 base64 data URL 虚高）与空白字符。
 */
export function countEditorCharacters(markdown: string): number {
  if (!markdown) return 0;
  return stripImagesFromMarkdown(markdown).replace(/\s+/g, "").length;
}

function atLocalTime(base: Date, dayOffset: number, hours: number, minutes = 0): number {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hours, minutes, 0, 0);
  return d.getTime();
}

/**
 * 生成 4 个按时间升序排列、去重后的快捷截止时间预设。
 */
export function buildDueDatePresets(nowMs = Date.now()): DueDatePreset[] {
  const now = new Date(nowMs);
  const day = now.getDay(); // 0=Sun, 1=Mon, ..., 5=Fri, 6=Sat
  const candidates: Array<{ label: string; timestamp: number }> = [];

  const today18 = atLocalTime(now, 0, 18);
  const today22 = atLocalTime(now, 0, 22);
  if (nowMs < today18) {
    candidates.push({ label: "今天 18:00", timestamp: today18 });
  } else if (nowMs < today22) {
    candidates.push({ label: "今晚 22:00", timestamp: today22 });
  }

  candidates.push({ label: "明天 10:00", timestamp: atLocalTime(now, 1, 10) });

  if (nowMs >= today22) {
    candidates.push({ label: "明天 18:00", timestamp: atLocalTime(now, 1, 18) });
  }

  const isNextWeekFriday = day === 6 || day === 0 || (day === 5 && nowMs >= today18);
  const daysToFriday =
    day === 5 && nowMs >= today18 ? 7 : (5 - day + 7) % 7;
  if (daysToFriday > 0 || nowMs < today18) {
    candidates.push({
      label: isNextWeekFriday ? "下周五 18:00" : "本周五 18:00",
      timestamp: atLocalTime(now, daysToFriday, 18),
    });
  }

  const daysToNextMonday = day === 0 ? 1 : 8 - day;
  candidates.push({
    label: "下周一 10:00",
    timestamp: atLocalTime(now, daysToNextMonday, 10),
  });

  // 兜底候选，确保任何星期与时刻（如周日深夜）都能凑足 4 个不重复预设。
  candidates.push({ label: "后天 10:00", timestamp: atLocalTime(now, 2, 10) });
  candidates.push({ label: "下周五 18:00", timestamp: atLocalTime(now, daysToNextMonday + 4, 18) });

  const seen = new Set<number>();
  const presets: DueDatePreset[] = [];
  for (const item of candidates) {
    if (item.timestamp <= nowMs || seen.has(item.timestamp)) continue;
    seen.add(item.timestamp);
    presets.push({
      label: item.label,
      value: dueAtToLocalInput(item.timestamp),
      timestamp: item.timestamp,
    });
  }

  presets.sort((a, b) => a.timestamp - b.timestamp);
  return presets.slice(0, 4);
}
