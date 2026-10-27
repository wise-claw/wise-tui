import type { SequenceEvent, SequenceEventKind } from "./claudeSessionTrajectorySequence";
import { unwrapClaudeStreamLineRoot } from "../notifications/streamIngest";

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function json(value: unknown): string { return JSON.stringify(value, null, 2) ?? ""; }
function timestamp(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}
function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return json(content);
  return content.map(value => {
    const block = object(value);
    return string(block.text ?? block.thinking) || json(value);
  }).join("\n");
}

export function traceToolKind(name: string, input: unknown): SequenceEventKind {
  if (/^(skill|use_skill)$/i.test(name) || /(?:^|[._])skill$/i.test(name)) return "skill";
  const args = object(input);
  // Reading an actual SKILL.md is a skill load, unlike a catalog of available skills.
  if (/^(read|read_file)$/i.test(name) && /(?:^|[/\\])SKILL\.md$/i.test(string(args.file_path ?? args.path))) return "skill";
  const command = string(args.command ?? args.cmd);
  if (/bash|exec_command|shell|commandexecution|run_command/i.test(name)
    && /(?:^|[;&|\n])\s*(?:cat|head|tail|sed|Get-Content)\s+[^\n]*SKILL\.md(?:[\s"';]|$)/i.test(command)) return "skill";
  if (/^mcp(?:__|\b)|mcp_|^[\w.-]+:[\w.-]+$/i.test(name) || typeof args.server === "string") return "mcp";
  if (/^(task|agent|spawn_agent)$/i.test(name) || /subagent/i.test(name)) return "subagent";
  return "tool_use";
}

/** Lossless analysis path: never use chat display truncation/coalescing here. */
export function parseSessionTraceJsonl(lines: readonly string[]): SequenceEvent[] {
  const events: SequenceEvent[] = [];
  let lastTs = 0;
  // Leading init rows often omit timestamps. Anchor them to the first known
  // record instead of creating a decades-long first turn or using wall-clock time.
  for (const raw of lines) {
    try {
      const root = object(JSON.parse(raw));
      const row = unwrapClaudeStreamLineRoot(root);
      const first = timestamp(row.timestamp ?? root.timestamp, NaN);
      if (Number.isFinite(first)) { lastTs = first; break; }
    } catch { /* malformed rows remain visible below */ }
  }
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    if (!raw.trim()) continue;
    let root: Record<string, unknown>;
    try { root = object(JSON.parse(raw)); } catch {
      events.push({ id: `jl-invalid-${index + 1}`, order: index * 1000, timestamp: lastTs,
        timestampEstimated: true, kind: "jsonl_other", fromLane: "claude_code", toLane: "claude_code",
        label: "日志解析失败", subtitle: `第 ${index + 1} 行 · 保留原文`, detail: raw,
        rawJsonlLine: raw, jsonlLineNo: index + 1, status: "error", flags: { key: true } });
      continue;
    }
    const row = unwrapClaudeStreamLineRoot(root);
    const directTs = timestamp(row.timestamp ?? root.timestamp, NaN);
    lastTs = Number.isFinite(directTs) ? directTs : lastTs;
    const type = string(row.type);
    const subtype = string(row.subtype);
    const message = object(row.message);
    let partIndex = 0;
    const push = (kind: SequenceEventKind, label: string, summary: string, detail: string, extra: Partial<SequenceEvent> = {}) => {
      events.push({ id: `jl-${index + 1}-${partIndex}`, order: index * 1000 + partIndex++, timestamp: lastTs,
        kind, label, subtitle: summary.slice(0, 160), detail, rawJsonlLine: raw,
        jsonlLineNo: index + 1, payload: root, timestampEstimated: !Number.isFinite(directTs),
        fromLane: kind === "user_input" ? "user" : kind === "assistant_text" || kind === "thinking" || kind === "tool_use" ? "model" : "claude_code",
        toLane: kind === "tool_result" ? "model" : "claude_code", flags: {}, ...extra });
    };
    const native = object(row.payload);
    if (type === "response_item") {
      const itemType = string(native.type);
      const name = string(native.name);
      const toolId = string(native.call_id ?? native.id);
      if (itemType === "function_call" || itemType === "custom_tool_call") {
        let args: unknown = native.arguments ?? native.input;
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* custom tool plain input */ } }
        push(traceToolKind(name, args), "TOOL", name, `input:\n${typeof args === "string" ? args : json(args)}`,
          { toolUseId: toolId, toolName: name });
      } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        push("tool_result", "TOOL_RESULT", `工具结果 · ${toolId}`, text(native.output), { toolUseId: toolId, status: "completed" });
      } else if (itemType === "message") {
        const role = string(native.role);
        const detail = text(native.content);
        push(role === "assistant" ? "assistant_text" : "system", role === "assistant" ? "ASSISTANT" : "模型输入上下文", `${role} · ${detail}`, detail);
      } else {
        push("jsonl_other", "原始模型协议", `response_item · ${itemType}`, json(root));
      }
    } else if (type === "event_msg" && (native.type === "user_message" || (native.type === "item_completed" && object(native.item).type === "UserMessage"))) {
      const detail = native.type === "user_message" ? string(native.message) : text(object(native.item).content);
      push("user_input", "USER", detail, detail, { flags: { key: true } });
    } else if (type === "event_msg" && native.type === "item_completed" && object(native.item).type === "AgentMessage") {
      const detail = text(object(native.item).content);
      push("assistant_text", "ASSISTANT", detail, detail);
    } else if ((type === "user" || type === "assistant") && message.content != null) {
      const content = message.content;
      const blocks = Array.isArray(content) ? content.map(object) : [{ type: "text", text: content }];
      const context = row.isMeta === true || row.isCompactSummary === true || message.role === "system" || message.role === "developer";
      if (type === "user") {
        const input = blocks.filter(block => block.type !== "tool_result");
        if (input.length) push(context ? "system" : "user_input", context ? "上下文注入" : "USER", text(input), text(input), { flags: { key: true } });
      }
      for (const block of blocks) {
        const blockType = string(block.type);
        const toolId = string(block.id ?? block.tool_use_id);
        const name = string(block.name);
        if (blockType === "tool_use") {
          const kind = traceToolKind(name, block.input);
          const input = object(block.input);
          push(kind, kind.toUpperCase(), kind === "skill" ? `${name} · ${string(input.skill ?? input.file_path ?? input.path)}` : name,
            `input:\n${json(block.input)}${block.output !== undefined ? `\n\n---\n\noutput:\n${text(block.output)}` : ""}${block.error !== undefined ? `\n\n---\n\nerror:\n${text(block.error)}` : ""}`,
            { toolUseId: toolId, toolName: name, status: string(block.status) || undefined,
              toolFingerprint: `${name.toLowerCase()}::${JSON.stringify(block.input)}` });
        } else if (blockType === "tool_result") {
          push("tool_result", "TOOL_RESULT", `${name || "工具结果"} · ${toolId}`, text(block.content),
            { toolUseId: toolId, toolName: name || undefined, status: block.is_error === true ? "error" : "completed", flags: { key: block.is_error === true } });
        } else if (type === "assistant") {
          const kind = blockType === "thinking" || blockType === "reasoning" ? "thinking" : "assistant_text";
          const detail = string(block.thinking ?? block.text) || json(block);
          push(kind, kind === "thinking" ? "THINKING" : "ASSISTANT", detail, detail);
        }
      }
      // Empty message snapshots still carry usage, model, stop reason, etc.
      if (!partIndex) push("jsonl_other", type, type, json(root));
    } else if (type === "system" && /hook/i.test(subtype)) {
      const name = string(row.hook_name ?? row.hook_event ?? row.hookEvent ?? row.event) || "hook";
      push("hook", "HOOK", `${name} · ${subtype === "hook_started" ? "启动" : string(row.outcome) || subtype}`, json(root), { status: string(row.outcome) || undefined });
    } else {
      const wire = object(row.message);
      const params = object(wire.params);
      const item = object(params.item ?? native.item);
      const method = string(row.method ?? wire.method);
      const descriptor = `${type} ${subtype} ${method} ${string(item.type)}`;
      const kind: SequenceEventKind = /skill/i.test(descriptor) ? "skill"
        : /mcp/i.test(descriptor) ? "mcp" : "jsonl_other";
      const status = type === "wise_trace_gap" ? "error" : string(item.status) || (wire.error ? "error" : undefined);
      push(kind, type === "system" && subtype === "init" ? "会话初始化" : type || "原始协议",
        [type, subtype, method || (wire.id != null ? `RPC 响应 #${wire.id}` : ""), string(row.direction), string(item.server), string(item.tool)].filter(Boolean).join(" · "), json(root), { status });
      if (type === "system" && subtype === "init") {
        for (const entry of Array.isArray(row.mcp_servers) ? row.mcp_servers : []) {
          const server = object(entry);
          push("mcp", "MCP", `MCP 连接 · ${string(server.name)} · ${string(server.status)}`, json(entry), { status: string(server.status) || undefined });
        }
        for (const entry of Array.isArray(row.skills) ? row.skills : []) {
          push("skill", "SKILL", `可用 Skill · ${typeof entry === "string" ? entry : string(object(entry).name)}`, json(entry));
        }
      }
    }
  }
  return events;
}

/** Disk preserves every record; matching memory entries only provide live, not-yet-durable data. */
export function mergeSessionTraceEvents(memory: readonly SequenceEvent[], disk: readonly SequenceEvent[]): SequenceEvent[] {
  const inputs = new Map<string, SequenceEvent[]>();
  disk = disk.map(event => {
    if (event.kind !== "user_input") return { ...event };
    const key = event.detail?.trim() ?? "";
    const previous = inputs.get(key) ?? [];
    const native = object(event.payload).type === "event_msg";
    const duplicate = previous.some(other => (object(other.payload).type === "event_msg") !== native && Math.abs(other.timestamp - event.timestamp) < 2000);
    previous.push(event); inputs.set(key, previous);
    return duplicate ? { ...event, kind: "jsonl_other" as const, label: "输入协议快照" } : { ...event };
  });
  const tools = new Map<string, SequenceEvent[]>();
  const texts = new Map<string, SequenceEvent[]>();
  for (const event of disk) {
    const key = event.toolUseId ? `${event.kind === "tool_result" ? "result" : "call"}:${event.toolUseId}` : `${event.kind}:${event.detail?.trim()}`;
    const map = event.toolUseId ? tools : texts;
    const list = map.get(key) ?? [];
    list.push(event); map.set(key, list);
  }
  const kept = memory.filter(event => {
    if (event.kind === "api_request") return true;
    const key = event.toolUseId ? `${event.kind === "tool_result" ? "result" : "call"}:${event.toolUseId}` : `${event.kind}:${event.detail?.trim()}`;
    const matches = (event.toolUseId ? tools : texts).get(key);
    const match = matches?.find(candidate => event.toolUseId || Math.abs(candidate.timestamp - event.timestamp) < 2000);
    if (!match) return true;
    match.drilldown ??= event.drilldown;
    match.messageId ??= event.messageId;
    // Folded memory tools can include results absent from their original call row.
    const part = object(event.payload);
    if (event.toolUseId && (part.output !== undefined || part.error !== undefined) && !tools.has(`result:${event.toolUseId}`)) {
      match.detail = `${match.detail ?? ""}${part.output !== undefined ? `\n\n---\n\noutput:\n${String(part.output)}` : ""}${part.error !== undefined ? `\n\n---\n\nerror:\n${String(part.error)}` : ""}`;
      match.payload = { disk: match.payload, memory: event.payload };
      match.status = event.status;
    }
    return false;
  });
  return [...disk, ...kept].sort((a, b) => a.timestamp - b.timestamp || (a.rawJsonlLine ? 0 : 1) - (b.rawJsonlLine ? 0 : 1) || a.order - b.order);
}
