export interface WorkspaceTodoItem {
  id: string;
  title: string;
  completed: boolean;
  dueAt: number | null;
  /** 富文本正文（Markdown，含本地图片路径）。空串表示无正文。 */
  notes: string;
  /** 四象限：重要维度。 */
  important: boolean;
  /** 四象限：紧急维度。 */
  urgent: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceTodosPayloadV1 {
  version: 1;
  items: WorkspaceTodoItem[];
}

/** 艾森豪威尔四象限。do=重要且紧急；schedule=重要不紧急；delegate=紧急不重要；eliminate=不重要不紧急。 */
export type WorkspaceTodoQuadrant = "do" | "schedule" | "delegate" | "eliminate";

export interface WorkspaceTodoQuadrantMeta {
  key: WorkspaceTodoQuadrant;
  label: string;
  action: string;
  hint: string;
  important: boolean;
  urgent: boolean;
}

/** 看板顺序：左上 do、右上 schedule、左下 delegate、右下 eliminate。 */
export const WORKSPACE_TODO_QUADRANTS: readonly WorkspaceTodoQuadrantMeta[] = [
  { key: "do", label: "重要且紧急", action: "立即做", hint: "危机与截止任务，优先处理", important: true, urgent: true },
  { key: "schedule", label: "重要不紧急", action: "计划做", hint: "目标与成长，安排时间专注推进", important: true, urgent: false },
  { key: "delegate", label: "紧急不重要", action: "委派做", hint: "干扰与琐事，尽量委派或快速完成", important: false, urgent: true },
  { key: "eliminate", label: "不重要不紧急", action: "减少做", hint: "消遣与低价值，尽量精简或稍后", important: false, urgent: false },
];

const QUADRANT_BY_KEY = new Map(WORKSPACE_TODO_QUADRANTS.map((meta) => [meta.key, meta]));

export function workspaceTodoQuadrantMeta(quadrant: WorkspaceTodoQuadrant): WorkspaceTodoQuadrantMeta {
  return QUADRANT_BY_KEY.get(quadrant) ?? QUADRANT_BY_KEY.get("schedule")!;
}

export function resolveWorkspaceTodoQuadrant(
  item: Pick<WorkspaceTodoItem, "important" | "urgent">,
): WorkspaceTodoQuadrant {
  if (item.important && item.urgent) return "do";
  if (item.important) return "schedule";
  if (item.urgent) return "delegate";
  return "eliminate";
}

export function workspaceTodoQuadrantFlags(
  quadrant: WorkspaceTodoQuadrant,
): { important: boolean; urgent: boolean } {
  const meta = workspaceTodoQuadrantMeta(quadrant);
  return { important: meta.important, urgent: meta.urgent };
}

export function createWorkspaceTodoId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `wtodo_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createWorkspaceTodoItem(
  title: string,
  now = Date.now(),
  quadrant: WorkspaceTodoQuadrant = "schedule",
): WorkspaceTodoItem {
  const trimmed = title.trim();
  const flags = workspaceTodoQuadrantFlags(quadrant);
  return {
    id: createWorkspaceTodoId(),
    title: trimmed || "无标题",
    completed: false,
    dueAt: null,
    notes: "",
    important: flags.important,
    urgent: flags.urgent,
    sortOrder: now,
    createdAt: now,
    updatedAt: now,
  };
}

function normalizeItem(raw: unknown): WorkspaceTodoItem | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<WorkspaceTodoItem>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) return null;
  const titleRaw = typeof row.title === "string" ? row.title.trim() : "";
  const createdAt =
    typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : Date.now();
  const updatedAt =
    typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
  const dueAt =
    typeof row.dueAt === "number" && Number.isFinite(row.dueAt) && row.dueAt > 0 ? row.dueAt : null;
  const sortOrder =
    typeof row.sortOrder === "number" && Number.isFinite(row.sortOrder) ? row.sortOrder : createdAt;
  return {
    id,
    title: titleRaw || "无标题",
    completed: row.completed === true,
    dueAt,
    notes: typeof row.notes === "string" ? row.notes : "",
    important: typeof row.important === "boolean" ? row.important : true,
    urgent: row.urgent === true,
    sortOrder,
    createdAt,
    updatedAt,
  };
}

export function parseWorkspaceTodosPayload(raw: string | null | undefined): WorkspaceTodosPayloadV1 {
  if (!raw?.trim()) {
    return { version: 1, items: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspaceTodosPayloadV1>;
    if (!Array.isArray(parsed.items)) {
      return { version: 1, items: [] };
    }
    const items: WorkspaceTodoItem[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.items) {
      const item = normalizeItem(entry);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return { version: 1, items: sortWorkspaceTodoItems(items) };
  } catch {
    return { version: 1, items: [] };
  }
}

export function sortWorkspaceTodoItems(items: WorkspaceTodoItem[]): WorkspaceTodoItem[] {
  return [...items].sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return b.updatedAt - a.updatedAt;
  });
}

export function mergeWorkspaceTodosPayload(items: WorkspaceTodoItem[]): WorkspaceTodosPayloadV1 {
  return { version: 1, items: sortWorkspaceTodoItems(items) };
}

export function formatWorkspaceTodoDueLabel(dueAt: number): string {
  const date = new Date(dueAt);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `今天 ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow =
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate();
  if (isTomorrow) {
    return `明天 ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  }
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function isWorkspaceTodoOverdue(item: WorkspaceTodoItem, nowMs = Date.now()): boolean {
  if (item.completed || item.dueAt == null) return false;
  return item.dueAt < nowMs;
}
