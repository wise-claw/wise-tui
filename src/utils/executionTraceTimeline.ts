import type { SessionLinkRecord } from "../types/sessionLink";
import {
  asTraceObject,
  buildSessionTraceTurns,
  type SessionTraceNode,
  type SessionTraceTurn,
  type TraceNodeKind,
  type TraceNodeStatus,
} from "./sessionTracePresentation";

/**
 * 执行轨迹横轴视图模式（对齐 DeepSeek 开发者工具）：
 * - `duration`（时长）：按真实时间戳与持续时长等比排布三泳道色块
 * - `turn`（轮次）：按对话轮次均分横向区间，突出每轮的输入/模型/工具节奏
 * - `call`（调用）：按执行顺序等宽排布每个事件，便于点击极短步与排查顺序
 */
export type ExecutionTraceAxisMode = "duration" | "turn" | "call";

export type ExecutionTraceLane = "input" | "model" | "tool";

export type ExecutionTraceBadgeKind =
  | "context"
  | "user"
  | "assistant"
  | "reasoning"
  | "http"
  | "tool"
  | "meta";

export interface ExecutionTraceItem {
  id: string;
  index: number;
  turnIndex: number;
  isFirstInTurn: boolean;
  lane: ExecutionTraceLane;
  badgeKind: ExecutionTraceBadgeKind;
  badgeLabel: string;
  /** 工具名称（仅工具类节点有值，如 `bash`、`read`、`edit`） */
  toolName?: string;
  /** 工具单行 JSON 参数摘要（如 `{"file_path": "nav-a.md"}`） */
  argsPreview?: string;
  /** 工具单行返回结果摘要（渲染在 `→` 右侧） */
  resultPreview?: string;
  /** 非工具节点的单行文本摘要 */
  textPreview: string;
  startMs: number;
  endMs: number;
  durationMs?: number;
  status: TraceNodeStatus;
  searchHaystack: string;
  node: SessionTraceNode;
}

export interface ExecutionTraceSwimlaneBlock {
  item: ExecutionTraceItem;
  lane: ExecutionTraceLane;
  badgeKind: ExecutionTraceBadgeKind;
  /** 百分比左偏移 `[0, 100)` */
  leftPct: number;
  /** 百分比宽度 `(0, 100]` */
  widthPct: number;
}

export interface ExecutionTraceTurnMarker {
  turnIndex: number;
  leftPct: number;
  widthPct: number;
  itemCount: number;
  durationMs: number;
}

export interface ExecutionTraceModel {
  items: ExecutionTraceItem[];
  turns: SessionTraceTurn[];
  turnCount: number;
  callCount: number;
  toolCount: number;
  errorCount: number;
  minStartMs: number;
  maxEndMs: number;
  totalDurationMs: number;
}

const BADGE_LABELS: Record<ExecutionTraceBadgeKind, string> = {
  context: "上下文",
  user: "用户",
  assistant: "助手",
  reasoning: "思考",
  http: "请求",
  tool: "工具",
  meta: "协议",
};

export function classifyTraceNodeLaneAndBadge(kind: TraceNodeKind): {
  lane: ExecutionTraceLane;
  badgeKind: ExecutionTraceBadgeKind;
  badgeLabel: string;
} {
  switch (kind) {
    case "input":
      return { lane: "input", badgeKind: "user", badgeLabel: BADGE_LABELS.user };
    case "context":
    case "model_input":
      return { lane: "input", badgeKind: "context", badgeLabel: BADGE_LABELS.context };
    case "runtime":
      return { lane: "input", badgeKind: "meta", badgeLabel: BADGE_LABELS.meta };
    case "model_output":
      return { lane: "model", badgeKind: "assistant", badgeLabel: BADGE_LABELS.assistant };
    case "reasoning":
      return { lane: "model", badgeKind: "reasoning", badgeLabel: BADGE_LABELS.reasoning };
    case "http":
      return { lane: "model", badgeKind: "http", badgeLabel: BADGE_LABELS.http };
    case "tool":
    case "skill":
    case "mcp":
    case "subagent":
      return { lane: "tool", badgeKind: "tool", badgeLabel: BADGE_LABELS.tool };
  }
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function truncateInline(raw: string, maxLen: number): string {
  const clean = collapseWhitespace(raw);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/** 格式化工具参数为紧凑单行 JSON（对齐 DeepSeek 轨迹行中的 `{"command": "..."}` 风格）。 */
export function formatCompactToolArgs(input: unknown, fallbackDescription: string): string {
  if (input === undefined || input === null) {
    return truncateInline(fallbackDescription, 120);
  }
  if (typeof input === "string") {
    return truncateInline(input, 120);
  }
  try {
    const compact = JSON.stringify(input);
    if (!compact || compact === "{}") {
      return truncateInline(fallbackDescription, 120);
    }
    return truncateInline(compact, 140);
  } catch {
    return truncateInline(fallbackDescription, 120);
  }
}

/** 提取工具返回结果的紧凑摘要（展示在 `→` 右侧）。 */
export function formatCompactToolResult(node: SessionTraceNode): string | undefined {
  const args = asTraceObject(node.input);
  const output = node.output?.trim();
  if (!output) {
    // 读文件类工具若暂未捕获独立返回文本，展示目标文件名作轻量提示
    const fp = args.file_path ?? args.path;
    if (typeof fp === "string" && fp.trim()) {
      const base = fp.trim().split(/[\\/]/).pop() ?? fp.trim();
      return base;
    }
    return undefined;
  }
  // 优先取首条有意义的非空行
  const firstLine =
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? output;
  return truncateInline(firstLine, 72);
}

function normalizeToolDisplayName(node: SessionTraceNode): string {
  const raw = node.title.trim();
  if (!raw) return "tool";
  return raw;
}

function buildTextPreview(node: SessionTraceNode, badgeKind: ExecutionTraceBadgeKind): string {
  if (badgeKind === "context") {
    const primary = node.records.find((r) => r.kind !== "tool_result") ?? node.records[0];
    if (primary?.layer === "model_input") {
      const body = asTraceObject(primary.payload);
      const parts: string[] = [];
      if (typeof body.model === "string" && body.model.trim()) parts.push(`模型 ${body.model.trim()}`);
      const msgs = body.messages ?? body.input ?? body.contents;
      if (Array.isArray(msgs)) parts.push(`${msgs.length} 条消息`);
      if (Array.isArray(body.tools)) parts.push(`${body.tools.length} 个工具定义`);
      if (parts.length > 0) {
        return `当前运行时上下文：${parts.join("、")}`;
      }
    }
    return truncateInline(node.description || node.preview || "当前运行时上下文快照", 160);
  }
  if (badgeKind === "http") {
    return truncateInline(
      node.status === "inferred"
        ? `模型请求（未捕获正文）· ${node.description || node.title}`
        : node.description || node.preview || node.title,
      160,
    );
  }
  return truncateInline(node.preview || node.description || node.title, 180);
}

/**
 * 将 `SessionLinkRecord[]` 归并为扁平、按时间/轮次有序的执行轨迹模型。
 */
export function buildExecutionTraceModel(
  records: readonly SessionLinkRecord[],
  options?: { includeRuntime?: boolean },
): ExecutionTraceModel {
  const includeRuntime = options?.includeRuntime ?? false;
  const turns = buildSessionTraceTurns(records);
  const items: ExecutionTraceItem[] = [];

  let minStartMs = Infinity;
  let maxEndMs = -Infinity;
  let toolCount = 0;
  let errorCount = 0;

  for (const turn of turns) {
    let firstInTurn = true;
    for (const node of turn.nodes) {
      if (!includeRuntime && node.kind === "runtime") continue;

      const { lane, badgeKind, badgeLabel } = classifyTraceNodeLaneAndBadge(node.kind);
      const isTool = lane === "tool";
      const toolName = isTool ? normalizeToolDisplayName(node) : undefined;
      const argsPreview = isTool ? formatCompactToolArgs(node.input, node.description) : undefined;
      const resultPreview = isTool ? formatCompactToolResult(node) : undefined;
      const textPreview = isTool
        ? `${toolName} ${argsPreview ?? ""}${resultPreview ? ` → ${resultPreview}` : ""}`.trim()
        : buildTextPreview(node, badgeKind);

      const startMs = Number.isFinite(node.startMs) && node.startMs > 0 ? node.startMs : 0;
      const endMs =
        node.durationMs != null && node.durationMs > 0
          ? startMs + node.durationMs
          : Math.max(startMs, Number.isFinite(node.endMs) ? node.endMs : startMs);

      if (startMs > 0) {
        minStartMs = Math.min(minStartMs, startMs);
        maxEndMs = Math.max(maxEndMs, endMs);
      }

      if (isTool) toolCount += 1;
      if (node.status === "error") errorCount += 1;

      const haystackParts = [
        `第 ${turn.turnIndex} 轮`,
        badgeLabel,
        node.title,
        toolName ?? "",
        argsPreview ?? "",
        resultPreview ?? "",
        textPreview,
        node.description,
        node.output ?? "",
        ...node.records.map((r) => `${r.summary} ${r.toolName ?? ""} ${r.toolUseId ?? ""}`),
      ];

      items.push({
        id: node.id,
        index: items.length,
        turnIndex: turn.turnIndex,
        isFirstInTurn: firstInTurn,
        lane,
        badgeKind,
        badgeLabel,
        toolName,
        argsPreview,
        resultPreview,
        textPreview,
        startMs,
        endMs,
        durationMs: node.durationMs,
        status: node.status,
        searchHaystack: haystackParts.join(" ").toLowerCase(),
        node,
      });
      firstInTurn = false;
    }
  }

  const safeMin = Number.isFinite(minStartMs) ? minStartMs : 0;
  const safeMax = Number.isFinite(maxEndMs) ? Math.max(safeMin, maxEndMs) : safeMin;

  return {
    items,
    turns,
    turnCount: turns.length,
    callCount: items.length,
    toolCount,
    errorCount,
    minStartMs: safeMin,
    maxEndMs: safeMax,
    totalDurationMs: Math.max(0, safeMax - safeMin),
  };
}

/**
 * 根据当前横轴模式（时长 / 轮次 / 调用）计算三泳道缩略图上每个色块的横向位置与宽度。
 */
export function computeSwimlaneLayout(
  model: ExecutionTraceModel,
  mode: ExecutionTraceAxisMode,
): {
  blocks: ExecutionTraceSwimlaneBlock[];
  turnMarkers: ExecutionTraceTurnMarker[];
} {
  const { items, minStartMs, maxEndMs, totalDurationMs } = model;
  if (items.length === 0) {
    return { blocks: [], turnMarkers: [] };
  }

  const blocks: ExecutionTraceSwimlaneBlock[] = [];
  const turnMarkers: ExecutionTraceTurnMarker[] = [];

  if (mode === "call") {
    const stepPct = 100 / items.length;
    const blockWidth = Math.max(1.1, Math.min(stepPct * 0.78, 8));
    const turnGroups = new Map<number, { startIdx: number; endIdx: number; durationMs: number }>();

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const leftPct = Math.min(100 - blockWidth, i * stepPct + (stepPct - blockWidth) * 0.2);
      blocks.push({
        item,
        lane: item.lane,
        badgeKind: item.badgeKind,
        leftPct,
        widthPct: blockWidth,
      });
      const existing = turnGroups.get(item.turnIndex);
      if (!existing) {
        turnGroups.set(item.turnIndex, {
          startIdx: i,
          endIdx: i,
          durationMs: item.durationMs ?? 0,
        });
      } else {
        existing.endIdx = i;
        existing.durationMs += item.durationMs ?? 0;
      }
    }

    for (const [turnIndex, g] of turnGroups.entries()) {
      turnMarkers.push({
        turnIndex,
        leftPct: g.startIdx * stepPct,
        widthPct: (g.endIdx - g.startIdx + 1) * stepPct,
        itemCount: g.endIdx - g.startIdx + 1,
        durationMs: g.durationMs,
      });
    }
    return { blocks, turnMarkers };
  }

  if (mode === "turn") {
    const byTurn = new Map<number, ExecutionTraceItem[]>();
    for (const item of items) {
      const list = byTurn.get(item.turnIndex) ?? [];
      list.push(item);
      byTurn.set(item.turnIndex, list);
    }
    const turnEntries = [...byTurn.entries()].sort(([a], [b]) => a - b);
    const turnWidth = 100 / Math.max(1, turnEntries.length);

    turnEntries.forEach(([turnIndex, turnItems], tIdx) => {
      const turnLeft = tIdx * turnWidth;
      const innerPad = Math.min(1.2, turnWidth * 0.06);
      const usableWidth = Math.max(1, turnWidth - innerPad * 2);
      const slotWidth = usableWidth / Math.max(1, turnItems.length);
      const blockWidth = Math.max(1.0, Math.min(slotWidth * 0.78, 7));

      let tStart = Infinity;
      let tEnd = -Infinity;
      turnItems.forEach((item, i) => {
        if (item.startMs > 0) {
          tStart = Math.min(tStart, item.startMs);
          tEnd = Math.max(tEnd, item.endMs);
        }
        const leftPct = Math.min(
          turnLeft + turnWidth - blockWidth,
          turnLeft + innerPad + i * slotWidth,
        );
        blocks.push({
          item,
          lane: item.lane,
          badgeKind: item.badgeKind,
          leftPct,
          widthPct: blockWidth,
        });
      });

      turnMarkers.push({
        turnIndex,
        leftPct: turnLeft,
        widthPct: turnWidth,
        itemCount: turnItems.length,
        durationMs: Number.isFinite(tStart) && Number.isFinite(tEnd) ? Math.max(0, tEnd - tStart) : 0,
      });
    });
    return { blocks, turnMarkers };
  }

  // `duration`（时长）模式：按真实时间轴等比排布；若时间戳缺失或全部相同则平滑回退到顺序排布
  if (totalDurationMs <= 0 || maxEndMs <= minStartMs) {
    return computeSwimlaneLayout(model, "call");
  }

  const minWidthPct = 1.35;
  const turnBounds = new Map<number, { startMs: number; endMs: number; count: number }>();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const itemStart = item.startMs > 0 ? item.startMs : minStartMs + (i / items.length) * totalDurationMs;
    const rawDuration =
      item.durationMs != null && item.durationMs > 0
        ? item.durationMs
        : Math.max(0, item.endMs - itemStart);
    const nextStart =
      i + 1 < items.length && items[i + 1]!.startMs > itemStart
        ? items[i + 1]!.startMs
        : maxEndMs;
    // 无显式 duration 的节点（如助手输出/用户输入）用至下一步的间隔做视觉参考（上限 12% 避免遮挡）
    const inferredSpanMs =
      rawDuration > 0 ? rawDuration : Math.min(Math.max(0, nextStart - itemStart), totalDurationMs * 0.12);

    const rawLeft = ((itemStart - minStartMs) / totalDurationMs) * 100;
    const rawWidth = (inferredSpanMs / totalDurationMs) * 100;
    const widthPct = Math.max(minWidthPct, Math.min(rawWidth, 100 - rawLeft));
    const leftPct = Math.max(0, Math.min(100 - widthPct, rawLeft));

    blocks.push({
      item,
      lane: item.lane,
      badgeKind: item.badgeKind,
      leftPct,
      widthPct,
    });

    const b = turnBounds.get(item.turnIndex);
    if (!b) {
      turnBounds.set(item.turnIndex, {
        startMs: itemStart,
        endMs: Math.max(itemStart, item.endMs),
        count: 1,
      });
    } else {
      b.startMs = Math.min(b.startMs, itemStart);
      b.endMs = Math.max(b.endMs, item.endMs);
      b.count += 1;
    }
  }

  for (const [turnIndex, b] of [...turnBounds.entries()].sort(([a], [b]) => a - b)) {
    const leftPct = Math.max(0, Math.min(100, ((b.startMs - minStartMs) / totalDurationMs) * 100));
    const rightPct = Math.max(leftPct, Math.min(100, ((b.endMs - minStartMs) / totalDurationMs) * 100));
    turnMarkers.push({
      turnIndex,
      leftPct,
      widthPct: Math.max(1, rightPct - leftPct),
      itemCount: b.count,
      durationMs: Math.max(0, b.endMs - b.startMs),
    });
  }

  return { blocks, turnMarkers };
}

export function filterExecutionTraceItems(
  items: readonly ExecutionTraceItem[],
  options: {
    query: string;
    toolsOnly?: boolean;
    errorsOnly?: boolean;
    laneFilter?: ExecutionTraceLane | "all";
  },
): ExecutionTraceItem[] {
  const q = options.query.trim().toLowerCase();
  return items.filter((item) => {
    if (options.toolsOnly && item.lane !== "tool") return false;
    if (options.errorsOnly && item.status !== "error") return false;
    if (options.laneFilter && options.laneFilter !== "all" && item.lane !== options.laneFilter) {
      return false;
    }
    if (q && !item.searchHaystack.includes(q)) return false;
    return true;
  });
}
