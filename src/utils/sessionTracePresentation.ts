import type { SessionLinkRecord } from "../types/sessionLink";

export type TraceNodeKind = "input" | "model_input" | "model_output" | "reasoning" | "tool" | "skill" | "mcp" | "subagent" | "http" | "context" | "runtime";
export type TraceNodeStatus = "error" | "running" | "completed" | "recorded" | "inferred";
export interface SessionTraceNode {
  id: string;
  turnIndex: number;
  kind: TraceNodeKind;
  title: string;
  description: string;
  preview: string;
  input?: unknown;
  output?: string;
  status: TraceNodeStatus;
  startMs: number;
  endMs: number;
  durationMs?: number;
  records: SessionLinkRecord[];
}
export interface SessionTraceTurn {
  turnIndex: number;
  prompt: string;
  startMs: number;
  endMs: number;
  nodes: SessionTraceNode[];
  recordCount: number;
  toolCount: number;
  errorCount: number;
  modelInputCount: number;
  modelOutputCount: number;
}
export const TRACE_KIND_LABELS: Record<TraceNodeKind, string> = {
  input: "用户输入", model_input: "模型输入", model_output: "模型输出", reasoning: "推理摘要",
  tool: "工具执行", skill: "Skill", mcp: "MCP", subagent: "子代理", http: "模型请求", context: "上下文", runtime: "运行时协议",
};
export const TRACE_STATUS_LABELS: Record<TraceNodeStatus, string> = {
  error: "失败", running: "执行中", completed: "已完成", recorded: "已记录", inferred: "未观测",
};
export function asTraceObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function stringify(value: unknown): string { return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? ""; }
function parse(value: unknown): unknown { if (typeof value !== "string") return value; try { return JSON.parse(value); } catch { return value; } }
function toolBlock(record: SessionLinkRecord): Record<string, unknown> {
  const payload = asTraceObject(record.payload);
  const memory = asTraceObject(payload.memory);
  if (memory.type === "tool_use") return memory;
  if (payload.type === "tool_use") return payload;
  const root = asTraceObject(payload.disk ?? payload);
  const message = asTraceObject(root.message);
  if (Array.isArray(message.content)) {
    const found = message.content.map(asTraceObject).find(block => block.type === "tool_use" && block.id === record.toolUseId);
    if (found) return found;
  }
  const native = asTraceObject(root.payload);
  if (["function_call", "custom_tool_call"].includes(string(native.type))) return { ...native, input: parse(native.arguments ?? native.input) };
  const item = asTraceObject(asTraceObject(message.params).item);
  if (item.arguments !== undefined) return { ...item, input: item.arguments };
  return {};
}
export function traceToolInput(record: SessionLinkRecord): unknown {
  const block = toolBlock(record);
  if (block.input !== undefined) return block.input;
  const match = record.detail?.match(/^input:\s*\n([\s\S]*?)(?:\n\n---\n\n|$)/);
  return match ? parse(match[1]) : undefined;
}
function embeddedOutput(record: SessionLinkRecord): string {
  const block = toolBlock(record);
  if (block.output !== undefined || block.error !== undefined) return [block.output, block.error].filter(value => value !== undefined).map(stringify).join("\n");
  const match = record.detail?.match(/(?:^|\n\n---\n\n)(?:output|error):\s*\n([\s\S]*)$/);
  return match?.[1] ?? "";
}
export function traceNodeKind(record: SessionLinkRecord): TraceNodeKind {
  if (record.layer === "input") return "input";
  if (record.layer === "model_input") return "model_input";
  if (record.kind === "assistant_text") return "model_output";
  if (record.kind === "thinking") return "reasoning";
  if (["tool", "skill", "mcp", "subagent"].includes(record.layer) && record.toolUseId) return record.layer as TraceNodeKind;
  if (record.layer === "http" || record.layer === "fcc_upstream") return "http";
  if (record.kind === "system" || record.layer === "skill" || record.layer === "mcp" || record.layer === "hook") return "context";
  return "runtime";
}
function status(records: readonly SessionLinkRecord[]): TraceNodeStatus {
  if (records.some(record => ["error", "failed", "errored"].includes(record.status ?? ""))) return "error";
  if (records.some(record => record.kind === "tool_result" || ["completed", "success", "succeeded"].includes(record.status ?? ""))) return "completed";
  if (records.some(record => ["running", "pending", "inprogress", "in_progress"].includes(record.status ?? ""))) return "running";
  if (records.every(record => !record.observed)) return "inferred";
  return "recorded";
}
function toolDescription(input: unknown): string {
  if (typeof input === "string") return input;
  const args = asTraceObject(input);
  const command = args.command ?? args.cmd;
  if (Array.isArray(command)) return command.map(String).join(" ");
  for (const field of ["command", "cmd", "file_path", "path", "skill", "description", "query", "prompt", "pattern", "url"]) {
    if (typeof args[field] === "string" && args[field]) return args[field] as string;
  }
  const patch = string(args.patch ?? args.input);
  const file = patch.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/);
  return file?.[1] ?? (patch || Object.keys(args).map(key => `${key}: ${stringify(args[key])}`).join(" · "));
}
function timeRange(records: readonly SessionLinkRecord[]): { startMs: number; endMs: number } {
  let startMs = Infinity, endMs = -Infinity;
  for (const record of records) {
    if (!Number.isFinite(record.timestampMs)) continue;
    startMs = Math.min(startMs, record.timestampMs); endMs = Math.max(endMs, record.timestampMs);
  }
  return { startMs: Number.isFinite(startMs) ? startMs : 0, endMs: Number.isFinite(endMs) ? endMs : 0 };
}
function makeNode(records: SessionLinkRecord[], id: string): SessionTraceNode {
  const record = records.find(record => record.kind !== "tool_result") ?? records[0]!;
  const kind = traceNodeKind(record);
  const tool = Boolean(record.toolUseId);
  const inputRecord = records.find(record => record.kind !== "tool_result" && traceToolInput(record) !== undefined);
  const input = inputRecord ? traceToolInput(inputRecord) : undefined;
  const outputs = records.filter(record => record.kind === "tool_result").map(record => record.detail ?? "");
  if (!outputs.length) outputs.push(...records.map(embeddedOutput).filter(Boolean));
  const output = [...new Set(outputs.filter(Boolean))].join("\n\n");
  const { startMs, endMs } = timeRange(records);
  const result = records.find(record => record.kind === "tool_result" && !record.timestampEstimated && record.timestampMs > startMs);
  const startRecord = records.find(entry => entry.timestampMs === startMs);
  const durationMs = result && !startRecord?.timestampEstimated ? result.timestampMs - startMs : undefined;
  const description = tool ? toolDescription(input) : record.summary;
  return { id, turnIndex: record.turnIndex, kind, title: tool ? record.toolName || record.summary.split(" · ")[0]! : TRACE_KIND_LABELS[kind],
    description: description.slice(0, 600), preview: (tool ? output || description : record.detail ?? record.summary).slice(0, 900),
    input, output: output || undefined, startMs, endMs, durationMs, status: status(records), records };
}

/** Presentation grouping only: every original record stays inspectable/exportable. */
export function buildSessionTraceTurns(records: readonly SessionLinkRecord[]): SessionTraceTurn[] {
  const turns = new Map<number, SessionLinkRecord[]>();
  for (const record of records) { const list = turns.get(record.turnIndex) ?? []; list.push(record); turns.set(record.turnIndex, list); }
  return [...turns.entries()].sort(([a], [b]) => a - b).map(([turnIndex, rows]) => {
    const groups = new Map<string, SessionLinkRecord[]>();
    for (const record of rows) {
      const key = record.toolUseId && ["tool", "skill", "mcp", "subagent"].includes(record.layer) ? `tool:${record.toolUseId}` : record.id;
      const list = groups.get(key) ?? []; list.push(record); groups.set(key, list);
    }
    const nodes = [...groups.entries()].map(([id, group]) => makeNode(group, `${turnIndex}:${id}`)).sort((a, b) => a.startMs - b.startMs);
    return { turnIndex, prompt: rows.find(record => record.layer === "input")?.detail ?? rows.find(record => record.layer === "input")?.summary ?? "会话初始化与上下文",
      ...timeRange(rows),
      nodes, recordCount: rows.length, toolCount: nodes.filter(node => ["tool", "skill", "mcp", "subagent"].includes(node.kind)).length,
      errorCount: nodes.filter(node => node.status === "error").length, modelInputCount: nodes.filter(node => node.kind === "model_input").length,
      modelOutputCount: nodes.filter(node => node.kind === "model_output").length };
  });
}
export function traceDuration(ms: number | undefined): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${(ms % 60000 / 1000).toFixed(0)}s`;
}
export function traceTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间未记录";
  const date = new Date(ms);
  return `${date.toLocaleTimeString("zh-CN", { hour12: false })}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}
