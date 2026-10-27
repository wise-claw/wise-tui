import type { ModelInputScope, SessionLinkRecord } from "../types/sessionLink";
import { parseHttpTraceDetailSections } from "./formatHttpBodyJson";

export const MODEL_INPUT_SCOPE_LABELS: Record<ModelInputScope, string> = {
  model_request: "模型请求正文",
  agent_request: "发给 Agent 的输入",
  context_fragment: "日志上下文片段",
  visible_context: "当前轮次可见输入（未抓取模型请求）",
};

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parseBody(body: string): unknown {
  try { return JSON.parse(body); } catch { return body; }
}
function sourceInput(record: SessionLinkRecord): { scope: ModelInputScope; payload: unknown; truncated?: boolean } | null {
  const payload = object(record.payload);
  if (record.layer === "http" && record.observed) {
    const body = payload.requestBodyPreview ?? payload.requestPreview;
    const raw = typeof body === "string" ? body : parseHttpTraceDetailSections(record.detail ?? "").find(section => section.kind === "request")?.content;
    if (raw?.trim()) return { scope: "model_request", payload: parseBody(raw), truncated: payload.requestTruncated === true || /…\[truncated\]|\[body truncated\]|…$/.test(raw) };
    return null;
  }
  if (payload.type === "wise_rpc") {
    const message = object(payload.message);
    if (payload.direction === "client_to_agent" && message.method === "turn/start") {
      return { scope: "agent_request", payload: message.params };
    }
    if (payload.direction === "client_to_agent" && ["thread/start", "thread/resume"].includes(String(message.method))) {
      const params = object(message.params);
      if (params.baseInstructions != null || params.developerInstructions != null) return { scope: "context_fragment", payload: params };
    }
  }
  const native = object(payload.payload);
  if (payload.type === "response_item" && native.type === "message" && native.role !== "assistant") {
    return { scope: "context_fragment", payload: native };
  }
  if (payload.type === "session_meta" && (native.base_instructions != null || native.developer_instructions != null)) {
    return { scope: "context_fragment", payload: native };
  }
  if (payload.type === "turn_context") return { scope: "context_fragment", payload: native };
  if (record.kind === "system" && payload.type !== "system" && !record.rawJsonlLine) return { scope: "context_fragment", payload: record.payload ?? record.detail };
  return null;
}

/** Keep the original evidence; add explicit, discoverable input records beside it. */
export function appendSessionModelInputRecords(records: readonly SessionLinkRecord[]): SessionLinkRecord[] {
  const out: SessionLinkRecord[] = [];
  const turnsWithInput = new Set<number>();
  for (const record of records) {
    const input = sourceInput(record);
    if (input) {
      const actual = input.scope === "model_request" || input.scope === "agent_request";
      if (actual) turnsWithInput.add(record.turnIndex);
      const detail = typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload, null, 2);
      out.push({ ...record, id: `model-input-${record.id}`, layer: "model_input", kind: "model_input",
        summary: `${MODEL_INPUT_SCOPE_LABELS[input.scope]}${input.truncated ? " · 正文已截断" : ""}`,
        detail, payload: input.payload, inputScope: input.scope, inputTruncated: input.truncated,
        toolUseId: undefined, toolName: undefined, status: undefined });
    }
    out.push(record);
  }
  // Missing capture must be visible too. These are local evidence fragments, never
  // a fabricated request containing guessed system prompts/history/tool schemas.
  return out.flatMap(record => {
    if (record.layer !== "input" || turnsWithInput.has(record.turnIndex)) return [record];
    return [record, {
      id: `model-input-visible-${record.id}`, timestampMs: record.timestampMs, timestampEstimated: record.timestampEstimated,
      layer: "model_input" as const, kind: "model_input", turnIndex: record.turnIndex,
      summary: MODEL_INPUT_SCOPE_LABELS.visible_context,
      detail: record.detail ?? record.summary,
      payload: { userInput: record.payload ?? record.detail ?? record.summary,
        captureStatus: "未捕获此轮的模型 HTTP 请求正文；无法确认完整 system / instructions、历史消息、工具定义及模型参数。" },
      observed: false, source: record.source, inputScope: "visible_context" as const,
      messageId: record.messageId, rawJsonlLine: record.rawJsonlLine, refs: record.refs,
    }];
  });
}

export interface ModelInputSection { key: string; label: string; text: string }
function format(value: unknown): string { return typeof value === "string" ? value : JSON.stringify(value, null, 2); }

/** Unwrap known transcript envelopes only for reading; source payloads stay intact. */
function visibleInputContent(value: unknown): unknown {
  const root = object(value);
  if (root.type === "event_msg") {
    const payload = object(root.payload);
    if (payload.type === "user_message") return payload.message ?? value;
    if (payload.type === "item_completed") return object(payload.item).content ?? value;
  }
  if (root.type === "response_item") return object(root.payload).content ?? value;
  if (root.type === "user" || root.type === "assistant") return object(root.message).content ?? value;
  if (root.role === "user" || root.type === "UserMessage") return root.content || root.parts || value;
  return value;
}
function readableContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(readableContent).filter(Boolean).join("\n\n");
  const block = object(value);
  if ((block.type == null || ["text", "input_text", "output_text"].includes(String(block.type))) && typeof block.text === "string") {
    const extra = Object.fromEntries(Object.entries(block).filter(([key]) => key !== "type" && key !== "text"));
    return block.text + (Object.keys(extra).length ? `\n\n\`\`\`json\n${format(extra)}\n\`\`\`` : "");
  }
  if (typeof block.role === "string" && block.content !== undefined) {
    const roles: Record<string, string> = { user: "用户", assistant: "助手", system: "系统", developer: "开发者", tool: "工具" };
    const extra = Object.fromEntries(Object.entries(block).filter(([key]) => key !== "role" && key !== "content"));
    return `[${roles[block.role] ?? block.role}]\n${readableContent(block.content)}${Object.keys(extra).length ? `\n\n\`\`\`json\n${format(extra)}\n\`\`\`` : ""}`;
  }
  return format(value) ?? "";
}

/** Display original provider fields without rewriting them into a guessed schema. */
export function modelInputSections(record: SessionLinkRecord): ModelInputSection[] {
  const payload = object(record.payload);
  const groups: Array<{ key: string; label: string; fields: string[] }> = [
    { key: "instructions", label: "系统提示与指令", fields: ["system", "instructions", "base_instructions", "developer_instructions", "baseInstructions", "developerInstructions"] },
    { key: "messages", label: "消息与输入内容", fields: ["messages", "input", "contents", "content", "userInput"] },
    { key: "tools", label: "工具定义", fields: ["tools", "functions", "tool_choice", "function_call"] },
  ];
  const consumed = new Set<string>(record.inputScope === "visible_context" ? ["captureStatus"] : []);
  const sections: ModelInputSection[] = [];
  for (const group of groups) {
    const entries = group.fields.filter(field => payload[field] !== undefined);
    for (const field of entries) consumed.add(field);
    if (entries.length) sections.push({ key: group.key, label: group.label,
      text: entries.map(field => {
        const value = field === "userInput" ? visibleInputContent(payload[field]) : payload[field];
        const text = group.key === "messages" || group.key === "instructions" ? readableContent(value) : format(value);
        return entries.length === 1 ? text : `${field}:\n${text}`;
      }).join("\n\n") });
  }
  const rest = Object.fromEntries(Object.entries(payload).filter(([field]) => !consumed.has(field)));
  if (Object.keys(rest).length) sections.push({ key: "parameters", label: "模型参数与其他字段", text: format(rest) });
  if (!sections.length) sections.push({ key: "body", label: "输入正文", text: record.detail ?? format(record.payload) ?? "" });
  return sections;
}
