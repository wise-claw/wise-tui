import type { ClaudeMessage, MessagePart, TextPart, ToolUseDiagnostics, ToolUsePart } from "../types";
import {
  coalesceConsecutiveAssistantMessages,
  foldToolResultUserMessagesIntoAssistant,
} from "../services/claudeStreamAssembler";
import { assistantTextJoinedFromParts } from "./assistantTextParts";
import { normalizeClaudeUserMessageForDisplay, extractCommandNameBlock } from "./userMessageImportantInput";

/**
 * JSONL 行时间戳。缺省时用 `fallback`（通常为上一行已知时间），**禁止**回落 `Date.now()`：
 * Codex RPC 等引擎的 assistant 行常无 timestamp，若每次 hydrate 都写成「现在」，
 * 侧栏按更新时间排序会把刚点开的会话顶到最前，表现为「点击会话就跳」。
 */
function parseTimestamp(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string") {
    const d = Date.parse(v);
    if (!Number.isNaN(d) && d > 0) return d;
  }
  return fallback;
}

function isWriteToolName(name: unknown): name is string {
  return typeof name === "string" && name.trim().toLowerCase() === "write";
}

/**
 * 流式 part 的稳定来源 id（与 `services/claudeStreamParser.ts` 的同名解析一致）：
 * Codex RPC 落盘写 `stream_id`，老格式可能写 `item_id`。
 */
function streamPartIdFromBlock(block: Record<string, unknown>): string | undefined {
  const value = block.stream_id ?? block.streamId ?? block.item_id ?? block.itemId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Same predicate as the live stream parser; reused so JSONL reloads keep the diagnostic. */
function describeWriteInputDefect(input: unknown): {
  suspected: boolean;
  rawInput?: Record<string, unknown>;
} {
  if (input === null || input === undefined) return { suspected: true };
  if (typeof input !== "object" || Array.isArray(input)) return { suspected: false };
  const obj = input as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return { suspected: true, rawInput: obj };
  if (obj.file_path === undefined || obj.file_path === null || obj.file_path === "") {
    return { suspected: true, rawInput: obj };
  }
  return { suspected: false };
}

function blocksToParts(content: unknown, textMax = 12_000): MessagePart[] {
  if (!Array.isArray(content)) return [];
  const parts: MessagePart[] = [];
  for (const b of content) {
    if (typeof b !== "object" || b === null) continue;
    const block = b as Record<string, unknown>;
    const t = block.type;
    if (t === "text" && typeof block.text === "string") {
      const text = block.text.length > textMax ? block.text.slice(-textMax) : block.text;
      // 保留 `stream_id`：Codex RPC 用它与后续 delta 对齐（同一 item 的增量续写），
      // 丢字段会让刷新后同类 part 变成新碎片，也会让 reasoning 占位卡无法被同 id 回收。
      const streamId = streamPartIdFromBlock(block);
      parts.push({ type: "text", text, ...(streamId ? { streamId } : {}) });
    } else if (t === "thinking" && typeof block.thinking === "string") {
      const text = block.thinking.length > textMax ? block.thinking.slice(-textMax) : block.thinking;
      const streamId = streamPartIdFromBlock(block);
      parts.push({ type: "reasoning", text, ...(streamId ? { streamId } : {}) });
    } else if (t === "tool_use") {
      const name = typeof block.name === "string" ? block.name : "unknown";
      const input =
        typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      // Codex item/started(reasoning) 空占位：hydrate 阶段直接丢掉，避免进消息列表。
      if (
        name.trim().toLowerCase() === "reasoning" &&
        Object.keys(input).length === 0 &&
        !(typeof block.output === "string" && block.output.trim()) &&
        !(typeof block.error === "string" && block.error.trim())
      ) {
        continue;
      }
      let diagnostics: ToolUseDiagnostics | undefined;
      if (isWriteToolName(name)) {
        const defect = describeWriteInputDefect(input);
        if (defect.suspected) {
          diagnostics = {
            writeMissingFilePath: {
              suspected: true,
              confirmed: false,
              ...(defect.rawInput ? { rawInput: defect.rawInput } : {}),
            },
          };
        }
      }
      parts.push({
        type: "tool_use",
        id: typeof block.id === "string" ? block.id : `tool_${parts.length}`,
        name,
        input,
        status: "completed",
        ...(diagnostics ? { diagnostics } : {}),
      });
    }
  }
  return parts;
}

function toolResultToText(block: Record<string, unknown>): string {
  const inner = block.content;
  if (typeof inner === "string") return inner;
  if (!Array.isArray(inner)) return "";
  return inner
    .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
    .filter((c) => c.type === "text")
    .map((c) => (typeof c.text === "string" ? c.text : ""))
    .join("");
}

function isUserTextContentBlock(block: Record<string, unknown>): boolean {
  if (typeof block.text !== "string") return false;
  const t = block.type;
  return t === undefined || t === null || t === "text" || t === "input_text" || t === "Text";
}

function resolveUserDisplayContent(rawText: string): {
  displayText: string;
  defaultInstructionApplied?: string;
} | null {
  if (!rawText.trim()) return null;
  if (rawText.includes("<local-command-caveat>")) return null;
  const displayText = normalizeClaudeUserMessageForDisplay(rawText);
  if (displayText.trim()) {
    const defaultInstructionApplied = extractCommandNameBlock(rawText) ?? undefined;
    return {
      displayText,
      ...(defaultInstructionApplied ? { defaultInstructionApplied } : {}),
    };
  }
  // 无参数斜杠命令（如 /review、/init、/plan）：<command-args> 为空时保留命令名作为用户消息正文，
  // 避免整条「我的消息」在刷新后消失。
  const commandName = extractCommandNameBlock(rawText);
  if (commandName?.trim()) {
    return { displayText: commandName.trim() };
  }
  return null;
}

/**
 * Parses Claude Code session `*.jsonl` lines (SDK-shaped records) into UI messages.
 */
export function parseClaudeSessionJsonlLines(lines: string[]): ClaudeMessage[] {
  const messages: ClaudeMessage[] = [];
  let idCounter = 0;
  // Claude Code 在 /compact 或 resume 后会把同一 uuid 的行重复写入 JSONL（字节级一致的重放）。
  // 按 uuid 去重，同一 uuid 只保留首次出现的那行，避免主消息列表与「历史消息」弹窗出现重复消息。
  // 无 uuid 的老格式行无法去重，保持原样。
  const seenUuids = new Set<string>();
  /** 最近一行有效时间戳；无 timestamp 的 assistant 碎片继承它，避免 hydrate 时变成「刚刚」。 */
  let lastKnownTs = 0;

  const nextTimestamp = (raw: unknown): number => {
    const ts = parseTimestamp(raw, lastKnownTs);
    if (ts > 0) lastKnownTs = ts;
    return ts;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const rowType = row.type;
    if (rowType === "cursor_complete") continue;

    const rowUuid = typeof row.uuid === "string" ? row.uuid : null;
    if (rowUuid) {
      if (seenUuids.has(rowUuid)) continue;
      seenUuids.add(rowUuid);
    }

    if (rowType === "user") {
      if (row.isMeta === true) continue;
      // Claude Code 用 `isCompactSummary: true`（伴随 `isVisibleInTranscriptOnly: true`）
      // 标记 /compact 后注入的会话恢复 summary，仅 transcript 可见、不应进 UI。
      // 跳过避免上万字 summary 污染主消息列表与「历史消息」提问历史弹窗。
      if (row.isCompactSummary === true) continue;
      const msg = row.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "user") continue;
      const rawContent = msg.content;

      if (Array.isArray(rawContent)) {
        const blocks = rawContent.filter(
          (c): c is Record<string, unknown> => typeof c === "object" && c !== null,
        ) as Record<string, unknown>[];
        if (blocks.some((c) => c.type === "tool_result")) {
          const toolParts: MessagePart[] = [];
          let trIdx = 0;
          for (const c of blocks.filter((x) => x.type === "tool_result")) {
            const raw = toolResultToText(c).trim();
            if (!raw) continue;
            const excerpt = raw.length > 4000 ? `${raw.slice(0, 4000)}…` : raw;
            const err = c.is_error === true;
            const idStr =
              typeof c.tool_use_id === "string" && c.tool_use_id.trim()
                ? c.tool_use_id.trim()
                : `tool_${idCounter}_${trIdx}`;
            trIdx += 1;
            const nameStr = typeof c.name === "string" ? c.name : "";
            const part: ToolUsePart = {
              type: "tool_use",
              id: idStr,
              name: nameStr,
              input: {},
              output: excerpt,
              status: err ? "error" : "completed",
              error: err ? excerpt : undefined,
            };
            toolParts.push(part);
          }
          const textBlocks = blocks.filter(isUserTextContentBlock);
          if (toolParts.length > 0) {
            idCounter += 1;
            // user 消息里若混有 text 块，则把 text 作为正文填进 `content` 并保留 text part；
            // 若只剩 tool_result，`content` 留空 + parts 仅含 tool_use，让
            // `userMessagePlainTextForDisplay` 与 `MessagePartsDisplay` 走「纯工具结果」分支，
            // 避免 stdout 表格被当成用户输入正文渲染（参见 claudeSessionJsonl.test.ts
            // 的孤儿 tool_result 用例）。
            const textJoin = textBlocks
              .map((c) => (typeof c.text === "string" ? c.text : ""))
              .join("")
              .trim();
            const allParts: MessagePart[] = [
              ...textBlocks.map(
                (c): TextPart => ({
                  type: "text",
                  text: typeof c.text === "string" ? c.text : "",
                }),
              ),
              ...toolParts,
            ];
            messages.push({
              id: idCounter,
              role: "user",
              content: textJoin,
              parts: allParts,
              timestamp: nextTimestamp(row.timestamp),
            });
            continue;
          }
          if (textBlocks.length === 0) {
            continue;
          }
        }
        const text = blocks
          .filter((c) => isUserTextContentBlock(c) || c.type === "cursor_attachment")
          .map((c) => {
            if (c.type === "cursor_attachment") {
              const path = typeof c.path === "string" ? c.path.trim() : "";
              return path ? `[附图 ${path}]` : "";
            }
            return typeof c.text === "string" ? c.text : "";
          })
          .join("");
        const resolved = resolveUserDisplayContent(text);
        if (resolved) {
          idCounter += 1;
          messages.push({
            id: idCounter,
            role: "user",
            content: resolved.displayText,
            parts: [{ type: "text", text: resolved.displayText }],
            timestamp: nextTimestamp(row.timestamp),
            ...(resolved.defaultInstructionApplied
              ? { defaultInstructionApplied: resolved.defaultInstructionApplied }
              : {}),
          });
          continue;
        }
        if (blocks.some((c) => c.type === "image" || c.type === "input_image")) {
          idCounter += 1;
          messages.push({
            id: idCounter,
            role: "user",
            content: "[图片]",
            parts: [{ type: "text", text: "[图片]" }],
            timestamp: nextTimestamp(row.timestamp),
          });
        }
        continue;
      }

      if (typeof rawContent !== "string") continue;
      const resolved = resolveUserDisplayContent(rawContent);
      if (!resolved) continue;
      idCounter += 1;
      messages.push({
        id: idCounter,
        role: "user",
        content: resolved.displayText,
        parts: [{ type: "text", text: resolved.displayText }],
        timestamp: nextTimestamp(row.timestamp),
        ...(resolved.defaultInstructionApplied
          ? { defaultInstructionApplied: resolved.defaultInstructionApplied }
          : {}),
      });
    } else if (rowType === "assistant") {
      const msg = row.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") continue;
      const parts = blocksToParts(msg.content);
      if (parts.length === 0) continue;
      const textContent = assistantTextJoinedFromParts(parts);
      idCounter += 1;
      messages.push({
        id: idCounter,
        role: "assistant",
        content: textContent,
        parts,
        timestamp: nextTimestamp(row.timestamp),
      });
    }
  }

  return coalesceConsecutiveAssistantMessages(
    foldToolResultUserMessagesIntoAssistant(messages),
  );
}
