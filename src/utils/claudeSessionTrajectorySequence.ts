import type { ClaudeMessage, MessagePart, TextPart, ToolUsePart } from "../types";
import type { ClaudeLlmProxyRecord } from "../services/claudeLlmProxy";
import type { FccTraceEntry } from "../types/fccTrace";
import type { OpencodeGoProxyTraceEntry } from "../types/opencodeGoProxyTrace";
import {
  enrichSequenceEventsWithObservedHttp,
  INFERRED_HTTP_DETAIL_PLACEHOLDER,
  llmProxyHttpDetail,
  llmProxyHttpSubtitle,
  opencodeGoProxyTraceHttpDetail,
  opencodeGoProxyTraceHttpSubtitle,
} from "./sequenceEventHttpEnrichment";
import { parseSessionTraceJsonl, mergeSessionTraceEvents, traceToolKind } from "./sessionTraceJsonl";
import { isToolOnlyUserMessage, userMessagePlainTextForDisplay } from "./claudeChatMessageDisplay";
import { isSkillToolPart, skillToolDisplayName } from "./skillToolPart";

export const TRAJECTORY_LANE_IDS = ["user", "claude_code", "model"] as const;
export type TrajectoryLaneId = (typeof TRAJECTORY_LANE_IDS)[number];

export type SequenceEventKind =
  | "user_input"
  | "thinking"
  | "assistant_text"
  | "api_request"
  | "tool_use"
  | "tool_result"
  | "system"
  | "hook"
  | "skill"
  | "mcp"
  | "subagent"
  | "jsonl_other";

export type SequenceActivityCategory =
  | "thinking"
  | "command"
  | "file"
  | "hook"
  | "skill"
  | "mcp"
  | "subagent"
  | "model"
  | "other";

export interface SequenceEvent {
  id: string;
  /** 单调递增，用于稳定排序 */
  order: number;
  timestamp: number;
  kind: SequenceEventKind;
  fromLane: TrajectoryLaneId;
  toLane: TrajectoryLaneId;
  label: string;
  subtitle?: string;
  /** 悬停/下钻用全文 */
  detail?: string;
  /** 原始 JSON 行（磁盘补充） */
  rawJsonlLine?: string;
  messageId?: number;
  timestampEstimated?: boolean;
  toolUseId?: string;
  toolName?: string;
  status?: string;
  payload?: unknown;
  jsonlLineNo?: number;
  /** 用于重试检测（工具名 + 输入稳定序列化） */
  toolFingerprint?: string;
  flags: {
    /** 与此前同类工具调用参数高度相似 */
    retry?: boolean;
    /** 处于高密度工具往返区段 */
    loopDense?: boolean;
    /** 与上一条事件间隔过长 */
    longGap?: boolean;
    /** 关键节点（轮次首条、错误、首条工具链） */
    key?: boolean;
    /** FCC / LLM 代理等真实 HTTP 观测（非工具结果后的推断占位） */
    observedHttp?: boolean;
  };
  /** 子代理 Task 工具下钻 */
  drilldown?: {
    type: "subagent_task";
    toolPart: ToolUsePart;
    messageId: number;
  };
}

/** 供缩略轴着色：思考 / 命令 / 文件 / Hooks / Skills / MCP / Subagent 等 */
export function sequenceEventActivityCategory(ev: SequenceEvent): SequenceActivityCategory {
  if (ev.kind === "thinking") return "thinking";
  if (ev.kind === "hook") return "hook";
  if (ev.kind === "skill") return "skill";
  if (ev.kind === "mcp") return "mcp";
  if (ev.kind === "subagent") return "subagent";
  if (ev.kind === "assistant_text" || ev.kind === "api_request") return "model";
  if (ev.kind === "tool_use" || ev.kind === "tool_result") {
    const t = `${ev.subtitle ?? ""} ${ev.label}`.toLowerCase();
    if (/(bash|exec|command|终端|shell)/i.test(t)) return "command";
    if (/(read|write|edit|glob|grep|文件|目录)/i.test(t)) return "file";
    if (/mcp|plugin/i.test(t)) return "mcp";
    if (/task|子\s*agent|subagent/i.test(t)) return "subagent";
    return "other";
  }
  return "other";
}

function stableToolKey(name: string, input: Record<string, unknown>): string {
  try {
    return `${name.trim().toLowerCase()}::${JSON.stringify(input)}`;
  } catch {
    return `${name.trim().toLowerCase()}::`;
  }
}

function isSubagentTaskPart(part: ToolUsePart): boolean {
  const n = part.name.trim().toLowerCase();
  if (n === "task" || n.includes("subagent")) return true;
  const input = part.input && typeof part.input === "object" && !Array.isArray(part.input)
    ? (part.input as Record<string, unknown>)
    : null;
  const desc = input?.description;
  return typeof desc === "string" && /subagent|子\s*代理/i.test(desc);
}

function isMcpToolPart(part: ToolUsePart): boolean {
  const n = part.name.trim().toLowerCase();
  if (n.startsWith("mcp__") || n.includes("mcp_") || n === "mcp" || /\bmcp\b/i.test(part.name)) {
    return true;
  }
  const server =
    part.input && typeof part.input === "object" && !Array.isArray(part.input)
      ? (part.input as Record<string, unknown>).server
      : undefined;
  return typeof server === "string" && server.trim().length > 0;
}

type ClassifiedToolKind = "skill" | "mcp" | "subagent" | "tool_use";

function classifyToolUsePart(part: ToolUsePart): ClassifiedToolKind {
  if (isSkillToolPart(part) || traceToolKind(part.name, part.input) === "skill") return "skill";
  if (isSubagentTaskPart(part) || traceToolKind(part.name, part.input) === "subagent") return "subagent";
  if (isMcpToolPart(part) || traceToolKind(part.name, part.input) === "mcp") return "mcp";
  return "tool_use";
}

const TOOL_USE_LABELS: Record<ClassifiedToolKind, string> = {
  skill: "SKILL",
  mcp: "MCP",
  subagent: "SUBAGENT",
  tool_use: "TOOL",
};

function toolUseSubtitle(part: ToolUsePart, kind: ClassifiedToolKind): string {
  if (kind === "skill") {
    return skillToolDisplayName(part);
  }
  if (kind === "mcp") {
    const server =
      part.input && typeof part.input === "object" && !Array.isArray(part.input)
        ? (part.input as Record<string, unknown>).server
        : undefined;
    if (typeof server === "string" && server.trim()) {
      return `${server.trim()} · ${part.name}`;
    }
    return part.name.replace(/^mcp__?/i, "").replace(/__/g, " / ") || part.name;
  }
  if (kind === "subagent") {
    const input = part.input as Record<string, unknown>;
    const desc =
      (typeof input.description === "string" && input.description.trim()) ||
      (typeof input.prompt === "string" && input.prompt.trim()) ||
      "";
    return desc ? `${part.name} · ${desc.slice(0, 64)}${desc.length > 64 ? "…" : ""}` : `${part.name} · Task`;
  }
  return part.name;
}

function lanesForToolUseKind(kind: ClassifiedToolKind): {
  fromLane: TrajectoryLaneId;
  toLane: TrajectoryLaneId;
} {
  if (kind === "skill" || kind === "mcp" || kind === "subagent") {
    return { fromLane: "claude_code", toLane: "claude_code" };
  }
  return { fromLane: "model", toLane: "claude_code" };
}

function collectTextParts(parts: MessagePart[] | undefined, kind: "text" | "reasoning"): string {
  if (!parts?.length) return "";
  if (kind === "text") {
    return parts
      .filter((p): p is TextPart => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
  }
  return parts
    .filter((p): p is { type: "reasoning"; text: string } => p.type === "reasoning" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function toolParts(parts: MessagePart[] | undefined): ToolUsePart[] {
  if (!parts?.length) return [];
  return parts.filter((p): p is ToolUsePart => p.type === "tool_use");
}

/**
 * 从磁盘 JSONL 提取完整分析事件，保留正文、工具结果与所有原始协议。
 * 与聊天消息的截断、折叠路径独立。
 */
export function parseTrajectoryJsonlSupplemental(lines: readonly string[]): SequenceEvent[] {
  return parseSessionTraceJsonl(lines);
}

/**
 * 由当前内存中的 `ClaudeMessage[]` 构建序列图事件（与消息列表同源）。
 */
export function buildSequenceEventsFromMessages(messages: readonly ClaudeMessage[]): SequenceEvent[] {
  const events: SequenceEvent[] = [];
  let order = 0;

  let msgPayload: unknown;
  const push = (ev: Omit<SequenceEvent, "order" | "flags"> & { flags?: SequenceEvent["flags"] }) => {
    order += 1;
    events.push({
      ...ev,
      order,
      flags: ev.flags ?? {},
      payload: ev.payload ?? msgPayload,
    });
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const prev = i > 0 ? messages[i - 1]! : null;
    const ts = msg.timestamp;
    msgPayload = msg;

    if (msg.role === "system") {
      const raw =
        msg.parts?.filter((p): p is TextPart => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n") ?? msg.content;
      push({
        id: `sys-${msg.id}`,
        timestamp: ts,
        kind: "system",
        fromLane: "claude_code",
        toLane: "claude_code",
        label: "SYSTEM",
        subtitle: raw.trim().slice(0, 120) || undefined,
        detail: raw,
        messageId: msg.id,
        flags: { key: true },
      });
      continue;
    }

    if (msg.role === "user") {
      if (isToolOnlyUserMessage(msg)) {
        for (const part of toolParts(msg.parts)) {
          const err = part.status === "error" || Boolean(part.error?.trim());
          const body = (part.error?.trim() ? part.error : part.output) ?? "";
          push({
            id: `tr-${msg.id}-${part.id}`,
            timestamp: ts,
            kind: "tool_result",
            fromLane: "claude_code",
            toLane: "model",
            label: "TOOL_RESULT",
            subtitle: part.name ? `${part.name} · ${part.id}` : part.id,
            detail: body.trim() || undefined,
            messageId: msg.id,
            toolUseId: part.id,
            toolName: part.name,
            status: part.status,
            payload: part,
            toolFingerprint: stableToolKey(part.name || "tool_result", { tool_use_id: part.id }),
            flags: { key: err },
          });
        }
      } else {
        const text = userMessagePlainTextForDisplay(msg);
        push({
          id: `usr-${msg.id}`,
          timestamp: ts,
          kind: "user_input",
          fromLane: "user",
          toLane: "claude_code",
          label: "USER",
          subtitle: text.length > 100 ? `${text.slice(0, 100)}…` : text || undefined,
          detail: text,
          messageId: msg.id,
          flags: { key: true },
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const prevIsUser = prev !== null && prev.role === "user";
      if (prevIsUser) {
        const prevIsToolUser = isToolOnlyUserMessage(prev!);
        push({
          id: `api-${msg.id}`,
          timestamp: ts - 0.5,
          kind: "api_request",
          fromLane: "claude_code",
          toLane: "model",
          label: "REQUEST",
          subtitle: prevIsToolUser ? "携带工具结果发起模型请求" : "发起模型请求",
          detail: undefined,
          messageId: msg.id,
          flags: { key: true },
        });
      }

      const reasoning = collectTextParts(msg.parts, "reasoning");
      if (reasoning.trim()) {
        push({
          id: `think-${msg.id}`,
          timestamp: ts,
          kind: "thinking",
          fromLane: "model",
          toLane: "model",
          label: "THINKING",
          subtitle: reasoning.length > 96 ? `${reasoning.slice(0, 96)}…` : reasoning,
          detail: reasoning,
          messageId: msg.id,
          flags: {},
        });
      }

      const text = collectTextParts(msg.parts, "text") || (msg.content ?? "").trim();
      if (text) {
        push({
          id: `asst-${msg.id}`,
          timestamp: ts,
          kind: "assistant_text",
          fromLane: "model",
          toLane: "claude_code",
          label: "ASSISTANT",
          subtitle: text.length > 120 ? `${text.slice(0, 120)}…` : text,
          detail: text,
          messageId: msg.id,
          flags: {},
        });
      }

      for (const part of toolParts(msg.parts)) {
        const inputStr = (() => {
          try {
            return JSON.stringify(part.input, null, 2);
          } catch {
            return String(part.input);
          }
        })();
        const detailParts = [`input:\n${inputStr}`];
        if (part.output?.trim()) detailParts.push(`output:\n${part.output}`);
        if (part.error?.trim()) detailParts.push(`error:\n${part.error}`);
        const detail = detailParts.join("\n\n---\n\n");

        const toolKind = classifyToolUsePart(part);
        const lanes = lanesForToolUseKind(toolKind);
        const eventKind: SequenceEventKind =
          toolKind === "tool_use" ? "tool_use" : toolKind;
        push({
          id: `tu-${msg.id}-${part.id}`,
          timestamp: ts,
          kind: eventKind,
          fromLane: lanes.fromLane,
          toLane: lanes.toLane,
          label: TOOL_USE_LABELS[toolKind],
          subtitle: toolUseSubtitle(part, toolKind),
          detail,
          messageId: msg.id,
          toolUseId: part.id,
          toolName: part.name,
          status: part.status,
          payload: part,
          toolFingerprint: stableToolKey(part.name, part.input as Record<string, unknown>),
          drilldown:
            toolKind === "subagent"
              ? { type: "subagent_task", toolPart: part, messageId: msg.id }
              : undefined,
          flags: { key: toolKind === "subagent" || toolKind === "mcp" },
        });
      }
    }
  }

  return events;
}

export function mergeSequenceEventsByTime(a: readonly SequenceEvent[], b: readonly SequenceEvent[]): SequenceEvent[] {
  const merged = [...a, ...b];
  merged.sort((x, y) => {
    if (x.timestamp !== y.timestamp) return x.timestamp - y.timestamp;
    return x.order - y.order;
  });
  return annotateSequenceEvents(merged);
}

/** 将 OpenCode Go 代理 HTTP trace 转为模型泳道「接口」事件（`observedHttp`）。 */
export function buildSequenceEventsFromOpencodeGoProxyTraces(
  entries: readonly OpencodeGoProxyTraceEntry[],
): SequenceEvent[] {
  const events: SequenceEvent[] = [];
  let order = 1_500_000;
  for (const entry of entries) {
    order += 1;
    events.push({
      id: `opencode-go-api-${entry.id}`,
      order,
      timestamp: entry.timestampMs,
      kind: "api_request",
      fromLane: "claude_code",
      toLane: "model",
      label: "REQUEST",
      subtitle: opencodeGoProxyTraceHttpSubtitle(entry),
      payload: entry,
      detail: opencodeGoProxyTraceHttpDetail(entry) || undefined,
      flags: { key: true, observedHttp: true },
    });
  }
  return events;
}

/** 将 FCC HTTP trace 转为模型泳道「接口」事件（`observedHttp`）。 */
export function buildSequenceEventsFromFccTraces(entries: readonly FccTraceEntry[]): SequenceEvent[] {
  const events: SequenceEvent[] = [];
  let order = 2_000_000;
  for (const entry of entries) {
    order += 1;
    const method = (entry.method?.trim() || "POST").toUpperCase();
    const path = entry.path?.trim() || "/v1/messages";
    const status = entry.statusCode != null ? String(entry.statusCode) : "";
    const duration = entry.durationMs != null ? `${entry.durationMs}ms` : "";
    const model = entry.model?.trim() ?? "";
    const subtitleParts = [
      `${method} ${path}`,
      status || undefined,
      duration || undefined,
      model ? `model: ${model}` : undefined,
    ].filter(Boolean) as string[];
    const detail = [
      model ? `model: ${model}` : "",
      entry.anthropicRequestId?.trim() ? `request-id: ${entry.anthropicRequestId}` : "",
      entry.requestPreview?.trim() ? `request:\n${entry.requestPreview}` : "",
      entry.responsePreview?.trim() ? `response:\n${entry.responsePreview}` : "",
    ]
      .filter(Boolean)
      .join("\n\n---\n\n");

    events.push({
      id: `fcc-api-${entry.id}`,
      order,
      timestamp: entry.timestampMs,
      kind: "api_request",
      fromLane: "claude_code",
      toLane: "model",
      label: "REQUEST",
      subtitle: subtitleParts.join(" · ") || "FCC HTTP",
      payload: entry,
      detail: detail || undefined,
      flags: { key: true, observedHttp: true },
    });
  }
  return events;
}

/** 同时间窗已有真实 HTTP 时移除推断的 `api_request` 占位。 */
export function suppressInferredApiRequestsWhenObserved(events: readonly SequenceEvent[]): SequenceEvent[] {
  const observedTs: number[] = [];
  for (const e of events) {
    if (e.kind === "api_request" && e.flags.observedHttp) {
      observedTs.push(e.timestamp);
    }
  }
  if (observedTs.length === 0) return [...events];
  const windowMs = 120_000;
  return events.filter((e) => {
    if (e.kind !== "api_request" || e.flags.observedHttp) return true;
    return !observedTs.some((t) => Math.abs(e.timestamp - t) <= windowMs);
  });
}

export interface BuildTrajectorySequenceOptions {
  opencodeGoProxyTraces?: readonly OpencodeGoProxyTraceEntry[];
  fccTraces?: readonly FccTraceEntry[];
  llmProxyRecords?: readonly ClaudeLlmProxyRecord[];
}

export function annotateSequenceEvents(events: readonly SequenceEvent[]): SequenceEvent[] {
  const copy = events.map((e) => ({ ...e, flags: { ...e.flags } }));
  const toolKeyHistory = new Map<string, number>();
  let toolExchangeStreak = 0;

  for (let i = 0; i < copy.length; i += 1) {
    const ev = copy[i]!;
    const prev = i > 0 ? copy[i - 1]! : null;
    if (prev) {
      const delta = ev.timestamp - prev.timestamp;
      if (Number.isFinite(delta) && delta > 60_000) {
        ev.flags.longGap = true;
      }
    }

    if (ev.kind === "tool_use" || ev.kind === "tool_result") {
      toolExchangeStreak += 1;
    } else if (
      ev.kind === "api_request" ||
      ev.kind === "user_input" ||
      ev.kind === "assistant_text" ||
      ev.kind === "thinking" ||
      ev.kind === "system" ||
      ev.kind === "hook" ||
      ev.kind === "skill" ||
      ev.kind === "mcp" ||
      ev.kind === "subagent" ||
      ev.kind === "jsonl_other"
    ) {
      toolExchangeStreak = 0;
    }

    if (ev.kind === "tool_use" && ev.toolFingerprint) {
      const prevIdx = toolKeyHistory.get(ev.toolFingerprint);
      if (prevIdx !== undefined && i - prevIdx < 40) {
        ev.flags.retry = true;
      }
      toolKeyHistory.set(ev.toolFingerprint, i);
    }

    if (toolExchangeStreak >= 6) {
      ev.flags.loopDense = true;
    }
  }

  return copy;
}

/** 合并内存消息与磁盘 JSONL / FCC trace 后统一标注（对外主入口）。 */
export function buildTrajectorySequenceModel(
  messages: readonly ClaudeMessage[],
  supplementalLines?: readonly string[] | null,
  options?: BuildTrajectorySequenceOptions,
): SequenceEvent[] {
  let events = buildSequenceEventsFromMessages(messages);
  if (supplementalLines?.length) {
    events = annotateSequenceEvents(mergeSessionTraceEvents(events, parseTrajectoryJsonlSupplemental(supplementalLines)));
  } else {
    events = annotateSequenceEvents(events);
  }
  const opencode = options?.opencodeGoProxyTraces ?? [];
  const fcc = options?.fccTraces ?? [];
  const llm = options?.llmProxyRecords ?? [];
  if (opencode.length > 0 || fcc.length > 0 || llm.length > 0) {
    const enriched = enrichSequenceEventsWithObservedHttp(events, {
      opencodeGoProxyTraces: opencode.length > 0 ? opencode : undefined,
      fccTraces: fcc.length > 0 ? fcc : undefined,
      llmProxyRecords: llm.length > 0 ? llm : undefined,
    });
    events = enriched.events;
    if (enriched.unusedOpencodeGoProxyTraces.length > 0) {
      events = mergeSequenceEventsByTime(
        events,
        buildSequenceEventsFromOpencodeGoProxyTraces(enriched.unusedOpencodeGoProxyTraces),
      );
    }
    if (enriched.unusedFccTraces.length > 0) {
      events = mergeSequenceEventsByTime(events, buildSequenceEventsFromFccTraces(enriched.unusedFccTraces));
    }
    if (enriched.unusedLlmProxyRecords.length > 0) {
      events = mergeSequenceEventsByTime(events, enriched.unusedLlmProxyRecords.map((record, index) => ({
        id: `llm-api-${record.id}`, order: 3_000_000 + index, timestamp: record.timestampMs,
        kind: "api_request" as const, fromLane: "claude_code" as const, toLane: "model" as const,
        label: "REQUEST", subtitle: llmProxyHttpSubtitle(record), detail: llmProxyHttpDetail(record),
        payload: record, flags: { observedHttp: true, key: true },
      })));
    }
    events = suppressInferredApiRequestsWhenObserved(events);
  }

  events.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
  events = events.map((e) => {
    if (e.kind !== "api_request" || e.flags.observedHttp || e.detail?.trim()) return e;
    return {
      ...e,
      detail: INFERRED_HTTP_DETAIL_PLACEHOLDER,
    };
  });

  return events;
}

/** 与 {@link buildSessionLinkRecords} 相同的轮次划分：每个 `user_input` 开启新轮次。 */
export function sequenceEventTurnIndex(ev: SequenceEvent, turnCounter: { value: number }): number {
  if (ev.kind === "user_input") {
    turnCounter.value += 1;
  }
  return ev.kind === "user_input" ? turnCounter.value : Math.max(1, turnCounter.value);
}

/** 提取单轮对话的序列图事件（含该轮内的工具、Hook、HTTP 等）。 */
export function filterSequenceEventsForTurn(
  events: readonly SequenceEvent[],
  turnIndex: number,
): SequenceEvent[] {
  if (turnIndex < 1) return [];
  const counter = { value: 0 };
  return events.filter((ev) => sequenceEventTurnIndex(ev, counter) === turnIndex);
}

/**
 * 提取一段连续轮次区间的序列图事件，闭区间 [fromTurn, toTurn]。
 * - `fromTurn` / `toTurn` 必须 >= 1；当 `toTurn < fromTurn` 或 `toTurn < 1` 时返回空。
 * - 单轮等价于 `filterSequenceEventsForTurn(events, n)`，可用 `(n, n)` 调用。
 */
export function filterSequenceEventsForTurnRange(
  events: readonly SequenceEvent[],
  fromTurn: number,
  toTurn: number,
): SequenceEvent[] {
  if (!Number.isFinite(fromTurn) || !Number.isFinite(toTurn)) return [];
  if (toTurn < 1 || fromTurn < 1) return [];
  if (toTurn < fromTurn) return [];
  const counter = { value: 0 };
  return events.filter((ev) => {
    const idx = sequenceEventTurnIndex(ev, counter);
    return idx >= fromTurn && idx <= toTurn;
  });
}
