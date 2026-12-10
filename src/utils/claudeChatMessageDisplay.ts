import type { ClaudeMessage, ClaudeSession, MessagePart, ToolUsePart } from "../types";
import {
  isClaudeHarnessInjectedStreamText,
  stripClaudeHarnessInjectedStreamText,
} from "../services/claudeStreamParser";
import { buildComposerInsertFromPlainText } from "../services/claudeComposerPrompt";

export function isToolOnlyUserMessage(msg: ClaudeMessage): boolean {
  const parts = msg.parts;
  return msg.role === "user" && Array.isArray(parts) && parts.length > 0 && parts.every((p) => p.type === "tool_use");
}

/** 会话列表中首条「可展示的用户消息」（非纯 tool_use）下标；无则 -1。 */
export function indexOfFirstRenderableUserMessage(messages: readonly ClaudeMessage[]): number {
  return messages.findIndex((m) => m.role === "user" && !isToolOnlyUserMessage(m));
}

/** 会话列表中最后一条「可展示的用户消息」（非纯 tool_use）下标；无则 -1。 */
export function indexOfLastRenderableUserMessage(messages: readonly ClaudeMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user" && !isToolOnlyUserMessage(m)) {
      return i;
    }
  }
  return -1;
}

/** Claude 助手流中的无展示价值占位句（仍可能出现在 parts 里）。 */
const ASSISTANT_DISPLAY_NOISE_TEXT = new Set(["no response requested.", "no response requested"]);

/** 会话 UI 中应跳过的系统占位/噪声文案（含历史已写入的消息）。 */
const SYSTEM_MESSAGE_DISPLAY_NOISE = [
  /^Claude 系统错误:\s*unknown\s*$/i,
  /^Claude stderr:\s*$/i,
  /^Claude stderr:\s*\[claude-code:[^\]]+\]/i,
  /^Claude stderr:\s*(?:\(node:\d+\)\s*(?:DeprecationWarning|ExperimentalWarning)|\(Use `node --trace-warnings)/i,
  /^Claude stderr:\s*at\s+\S+/i,
  /^Claude Hook 启动中/,
  // Codex/OpenCode：`执行中（…）`；Cursor Agent/CLI/SDK：`执行中…`
  /执行中(?:[（(]|…|\.\.\.)/,
  // 历史回合用时汇总提示（已移除，隐藏旧会话残留）
  /^用时 \d/,
];

export function isSystemMessageDisplayNoiseText(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return true;
  return SYSTEM_MESSAGE_DISPLAY_NOISE.some((pattern) => pattern.test(normalized));
}

/**
 * 压缩相关系统通知（/compact 进行中 / 溢出重试 / 失败提示）。
 * 文案由 `composeCompactNoticeTokens` / `buildContextOverflowRetrySystemMessage` /
 * `buildContextOverflowFailureHint` 产出；历史列表过滤掉这类进度噪声，
 * 压缩状态仍由状态栏 hint 与上下文圆环承载，不依赖气泡。
 */
export function isCompactNoticeSystemText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.includes("压缩历史") || t.includes("压缩会话历史")) return true;
  if (t.includes("检测到溢出") || t.includes("上下文溢出")) return true;
  if (t.includes("上下文仍超出模型限制")) return true;
  return false;
}

export function isAssistantDisplayNoiseText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized.length > 0 && ASSISTANT_DISPLAY_NOISE_TEXT.has(normalized);
}

/**
 * 「历史消息」弹窗（用户提问历史 `sessionUserQuestions`）应跳过的噪声 user message：
 * - Claude CLI 注入的本地命令块（`<local-command-caveat/stdout/stderr>`），如 `/compact` 输出；
 * - 压缩后恢复的 summary（"This session is being continued from a previous conversation..."）；
 * - wise 为 AskUserQuestion 续跑注入的「【AskUserQuestion 已作答】」标记消息（问答已由 Dock 题卡承载）。
 * 这些都不是用户真实输入，不应出现在提问历史里。与 `isCompactNoticeSystemText`（system 通道）
 * 配合，覆盖 user 通道的同类噪声。
 */
export function isDisplayNoiseUserMessageText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.includes("<local-command-caveat>")) return true;
  if (t.includes("<local-command-stdout>")) return true;
  if (t.includes("<local-command-stderr>")) return true;
  if (t.startsWith("This session is being continued from a previous conversation")) return true;
  if (t.startsWith("【AskUserQuestion 已作答】")) return true;
  return false;
}

/** 去掉空白与零宽字符后是否仍无可见正文。 */
export function isBlankDisplayText(text: string): boolean {
  return text.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff]/g, "").length === 0;
}

function toolUsePartHasVisiblePayload(part: ToolUsePart): boolean {
  if (part.output?.trim() || part.error?.trim()) return true;
  if (part.name.trim()) return true;
  const input = part.input;
  if (!input || typeof input !== "object") return false;
  for (const value of Object.values(input as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) return true;
    if (Array.isArray(value) && value.some((item) => typeof item === "string" && item.trim())) {
      return true;
    }
  }
  return false;
}

/**
 * Codex `item/started(reasoning)` 留下的空工具卡：`name="reasoning"` 且无入参/输出/定位。
 * 思考正文走 reasoning part；这类占位卡不应出现在消息列表。
 */
export function isReasoningPlaceholderToolPart(part: ToolUsePart): boolean {
  if (part.name.trim().toLowerCase() !== "reasoning") return false;
  if (part.output?.trim() || part.error?.trim()) return false;
  if (Array.isArray(part.locations) && part.locations.length > 0) return false;
  const input = part.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return true;
  return Object.keys(input as Record<string, unknown>).length === 0;
}

/**
 * AskUserQuestion 工具名识别（与 `notifications/streamIngest` 同源，统一来源避免分叉）。
 * 该工具的问答交互已在 Dock 题卡中呈现，消息列表不再重复渲染其 tool_use 卡片。
 */
export function isAskUserQuestionToolName(name: unknown): boolean {
  const n = typeof name === "string" ? name : "";
  return n === "AskUserQuestion" || n.includes("AskUserQuestion") || n.includes("AskUser");
}

/**
 * Codex app-server `imageView` / Claude `view_image`：像素由执行环境消费，会话列表不展示卡片。
 */
export function isImageViewToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const n = name.trim().toLowerCase();
  return n === "view_image" || n === "imageview" || n === "image_view" || n === "read_image";
}

/** 单条 part 是否在消息列表中有展示价值（空白/占位句不计）。 */
export function isRenderableMessagePart(part: MessagePart): boolean {
  switch (part.type) {
    case "text": {
      if (isBlankDisplayText(part.text)) return false;
      if (isAssistantDisplayNoiseText(part.text)) return false;
      const stripped = stripClaudeHarnessInjectedStreamText(part.text);
      if (!stripped || isClaudeHarnessInjectedStreamText(stripped)) return false;
      return true;
    }
    case "reasoning":
      return !isBlankDisplayText(part.text);
    case "tool_use":
      if (part.name === "wise_turn_file_changes") return false;
      // AskUserQuestion 的问答由 Dock 题卡承载，消息列表过滤其工具卡片；其 tool_result
      // 已 fold 进同一 tool_use（按 id），一并隐藏，避免「只见答案不见问题」的割裂。
      if (isAskUserQuestionToolName(part.name)) return false;
      if (isImageViewToolName(part.name)) return false;
      // Codex reasoning 占位卡：仅有 name、无载荷，思考正文另有 reasoning part。
      if (isReasoningPlaceholderToolPart(part)) return false;
      return toolUsePartHasVisiblePayload(part);
    default:
      return false;
  }
}

/**
 * 消息在列表中是否「仅工具活动」（无可展示正文/思考）。
 * 连续此类消息可合并为一行 ToolGroup，避免多条「探索了 / 执行 / 编辑」摘要叠罗汉。
 */
export function isToolActivityOnlyMessage(msg: ClaudeMessage): boolean {
  const parts = msg.parts;
  if (!Array.isArray(parts) || parts.length === 0) return false;
  const visible = parts.filter(isRenderableMessagePart);
  if (visible.length === 0) return false;
  return visible.every((part) => part.type === "tool_use");
}

/**
 * 消息行是否应在主会话列表中渲染（无正文则整行跳过）。
 *
 * `showReasoning=false`（默认配置「思考消息」关闭）时思考卡片不算内容：
 * 只有推理过程、没有正文/工具的消息整行跳过，由列表底部提示行承接「思考中」。
 */
export function hasRenderableChatMessageBody(
  msg: ClaudeMessage,
  showReasoning = true,
): boolean {
  if (msg.role === "system") {
    const text = systemMessagePlainText(msg).trim();
    if (text.length === 0) return false;
    if (isSystemMessageDisplayNoiseText(text)) return false;
    if (isCompactNoticeSystemText(text)) return false;
    return true;
  }
  // 与「历史消息」弹窗（sessionUserQuestions）一致：过滤自动压缩、AskUserQuestion 已作答等噪声。
  if (msg.role === "user") {
    const text = userMessagePlainTextForDisplay(msg).trim();
    if (text.length > 0 && isDisplayNoiseUserMessageText(text)) return false;
  }
  const parts = msg.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    // 空 reasoning（流式启动、正文尚未到达）也要渲染「思考中」卡片，作为消息内容的一部分，
    // 避免整行被跳过、只剩底部左侧空白的提示行。
    return parts.some((part) =>
      part.type === "reasoning" ? showReasoning : isRenderableMessagePart(part),
    );
  }
  const content = msg.content ?? "";
  if (isBlankDisplayText(content)) return false;
  if (msg.role === "assistant" && isAssistantDisplayNoiseText(content)) return false;
  return true;
}

/** 列表中当前条之前最近一条「可渲染」消息下标；无则 -1。 */
export function indexOfPreviousRenderableMessage(
  messages: readonly ClaudeMessage[],
  fromIndex: number,
  showReasoning = true,
): number {
  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    if (hasRenderableChatMessageBody(messages[i]!, showReasoning)) return i;
  }
  return -1;
}

/** 用户气泡的纯文本（用于 sticky 摘要等）。 */

export function userMessagePlainTextForDisplay(msg: ClaudeMessage): string {
  // 纯 tool_use parts 的 user 消息（典型场景：JSONL 回放时 orphan tool_result / stream 路径
  // 折叠失败的工具结果）。直接返回空，避免任何路径把 stdout / error 文本当成用户正文渲染——
  // 这类消息的展示由 MessagePartsDisplay 走 ToolUsePartDisplay 承担（带 "工具结果" / "失败" 标签）。
  if (isToolOnlyUserMessage(msg)) return "";
  const fromParts = msg.parts
    ?.filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n\n");
  if (fromParts?.trim()) return fromParts;
  return (msg.content ?? "").trim();
}

/** 用于判断连续消息是否可合并为同一块；工具调用与 Claude 同组 */
export function getMessageSenderGroupKey(msg: ClaudeMessage): string {
  if (msg.role === "system") return "system";
  if (msg.role === "assistant") return "assistant";
  if (msg.role === "user") {
    if (isToolOnlyUserMessage(msg)) return "assistant";
    return "user:normal";
  }
  return msg.role;
}

export function systemMessagePlainText(msg: ClaudeMessage): string {
  const fromParts = msg.parts
    ?.filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n\n");
  if (fromParts?.trim()) return fromParts;
  return msg.content;
}

export interface DispatchRecordMeta {
  dispatchType?: string;
  targetName?: string;
  /** 执行环境派发：Claude Code / Codex CLI 等（与 `目标` 同源，兼容仅写 `引擎` 的历史记录） */
  engineName?: string;
  targetSessionId?: string;
  /** 执行环境派发批次 id（`exec-env-batch:…`） */
  dispatchBatchId?: string;
  taskId?: string;
  dispatchTime?: string;
  /** 终端派发时写入的可执行正文摘要 */
  dispatchContent?: string;
}

export function parseDispatchRecord(text: string): DispatchRecordMeta | null {
  const lines = text.split("\n").map((line) => line.trim());
  if (lines[0] !== "任务分发记录") return null;
  const meta: DispatchRecordMeta = {};
  for (const line of lines.slice(1)) {
    if (!line.startsWith("- ")) continue;
    const payload = line.slice(2);
    const idx = payload.indexOf("：");
    if (idx < 0) continue;
    const key = payload.slice(0, idx).trim();
    const value = payload.slice(idx + 1).trim();
    if (!value) continue;
    if (key === "类型") meta.dispatchType = value;
    if (key === "目标") meta.targetName = value;
    if (key === "引擎") meta.engineName = value;
    if (key === "分发会话") meta.targetSessionId = value;
    if (key === "批次") meta.dispatchBatchId = value;
    if (key === "任务ID") meta.taskId = value;
    if (key === "时间") meta.dispatchTime = value;
    if (key === "正文") meta.dispatchContent = value;
  }
  return meta;
}

export function parseDispatchRecordDisplayTimeMs(time: string | undefined): number | null {
  const trimmed = time?.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (match) {
    const [, y, mo, d, h, mi, s] = match;
    return new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
    ).getTime();
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const DISPATCH_CONTENT_PLACEHOLDER = "（无正文）";

/**
 * 派发记录回填用的会话查找面。
 * 优先传稳定的 `(id) => session`（基于 ref），避免整表 `sessions` 引用变化打穿消息行 element cache。
 * 仍兼容传入 `readonly ClaudeSession[]`（测试 / 旧调用方）。
 */
export type SessionDispatchLookup =
  | readonly ClaudeSession[]
  | ((sessionId: string) => ClaudeSession | undefined);

export function resolveSessionFromDispatchLookup(
  lookup: SessionDispatchLookup | undefined,
  sessionId: string,
): ClaudeSession | undefined {
  const key = sessionId.trim();
  if (!key || !lookup) return undefined;
  if (typeof lookup === "function") return lookup(key);
  return lookup.find((item) => item.id === key || item.claudeSessionId === key);
}

function normalizedDispatchContentForSentence(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === DISPATCH_CONTENT_PLACEHOLDER) return undefined;
  return trimmed;
}

/** 从终端 worker 会话首条可展示用户消息回填派发正文（兼容无「正文」字段的历史记录）。 */
export function resolveDispatchContentFromWorkerSession(
  sessions: SessionDispatchLookup | undefined,
  workerSessionId: string,
): string | undefined {
  const key = workerSessionId.trim();
  if (!key) return undefined;
  const worker = resolveSessionFromDispatchLookup(sessions, key);
  if (!worker) return undefined;
  const idx = indexOfFirstRenderableUserMessage(worker.messages);
  if (idx < 0) return undefined;
  const text = userMessagePlainTextForDisplay(worker.messages[idx]!);
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed || undefined;
}

export function enrichDispatchRecordMeta(
  meta: DispatchRecordMeta,
  sessions?: SessionDispatchLookup,
): DispatchRecordMeta {
  if (normalizedDispatchContentForSentence(meta.dispatchContent)) return meta;
  const workerId = meta.targetSessionId?.trim();
  if (!workerId || !sessions) return meta;
  const fromWorker = resolveDispatchContentFromWorkerSession(sessions, workerId);
  if (!fromWorker) return meta;
  return { ...meta, dispatchContent: fromWorker };
}

function resolveDispatchRecordDisplayTarget(meta: DispatchRecordMeta): string {
  const explicit = meta.targetName?.trim() || meta.engineName?.trim();
  if (explicit) return explicit;
  if (meta.dispatchType?.trim() === "执行环境") return "执行环境";
  return "未知目标";
}

/** 主会话系统气泡：任务分发记录展示句（保存时间在运行面板展示，气泡不含时间）。 */
export function formatDispatchRecordSentence(meta: DispatchRecordMeta): string {
  const target = resolveDispatchRecordDisplayTarget(meta);
  const content = normalizedDispatchContentForSentence(meta.dispatchContent);
  if (content) {
    return `${target} 执行 ${content}。`;
  }
  if (meta.dispatchType === "团队流程") {
    return `${target} 发起了团队流程任务。`;
  }
  return `${target} 执行了任务。`;
}

function messagePartPlainTextForCopy(part: MessagePart): string {
  switch (part.type) {
    case "text": {
      const text = part.text.trim();
      return text && !isAssistantDisplayNoiseText(part.text) ? text : "";
    }
    case "reasoning": {
      const text = part.text.trim();
      return text ? `[思考过程]\n${text}` : "";
    }
    case "tool_use": {
      const label = part.name.trim() || "工具";
      const body = part.output?.trim() || part.error?.trim() || "";
      return body ? `[${label}]\n${body}` : `[${label}]`;
    }
    default:
      return "";
  }
}

/** 单条会话消息可复制纯文本（不含 Markdown 渲染差异）。 */
export function chatMessagePlainTextForCopy(msg: ClaudeMessage): string {
  const parts = msg.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    const segments = parts
      .filter(isRenderableMessagePart)
      .map(messagePartPlainTextForCopy)
      .filter(Boolean);
    const joined = segments.join("\n\n").trim();
    if (joined) return joined;
  }
  const content = (msg.content ?? "").trim();
  if (msg.role === "assistant" && isAssistantDisplayNoiseText(content)) return "";
  return content;
}

/** 系统消息复制/填入：派发记录取可执行正文，其余取原始系统文本。 */
function resolveSystemSessionActionText(
  msg: ClaudeMessage,
  sessions?: SessionDispatchLookup,
): string {
  const raw = systemMessagePlainText(msg).trim();
  const dispatch = parseDispatchRecord(raw);
  if (dispatch) {
    const enriched = enrichDispatchRecordMeta(dispatch, sessions);
    return normalizedDispatchContentForSentence(enriched.dispatchContent) ?? "";
  }
  return raw;
}

/** 列表复制按钮使用的最终文本（终端/团队派发记录与填入输入框一致，取可执行正文）。 */
export function resolveChatMessageCopyText(
  msg: ClaudeMessage,
  sessions?: SessionDispatchLookup,
): string {
  if (msg.role === "system") {
    return resolveSystemSessionActionText(msg, sessions);
  }
  return chatMessagePlainTextForCopy(msg);
}

/** 填入会话输入框的正文：用户消息取原文；系统派发记录同 {@link resolveChatMessageCopyText}。 */
export function resolveChatMessageComposerInsertText(
  msg: ClaudeMessage,
  sessions?: SessionDispatchLookup,
): string {
  const payload = resolveChatMessageComposerInsertPayload(msg, sessions);
  return payload?.composerMain ?? "";
}

export interface ChatMessageComposerInsertPayload {
  /** 会话气泡/历史列表中的完整纯文本（含 `附图：@` 行，供复制等沿用） */
  fullText: string;
  /** 填入 Semi 编辑器的正文（有附图时已去掉尾缀） */
  composerMain: string;
  attachmentPaths: string[];
}

/** 消息行「填入输入框」：正文 + 从 `附图：@` 解析的落盘路径。 */
export function resolveChatMessageComposerInsertPayload(
  msg: ClaudeMessage,
  sessions?: SessionDispatchLookup,
): ChatMessageComposerInsertPayload | null {
  let fullText = "";
  if (msg.role === "user") {
    if (isToolOnlyUserMessage(msg)) return null;
    fullText = userMessagePlainTextForDisplay(msg);
  } else if (msg.role === "system") {
    fullText = resolveSystemSessionActionText(msg, sessions);
  } else {
    return null;
  }
  const trimmed = fullText.trim();
  if (!trimmed) return null;
  const { composerMain, attachmentPaths } = buildComposerInsertFromPlainText(trimmed);
  if (!composerMain.trim() && attachmentPaths.length === 0) return null;
  return { fullText: trimmed, composerMain, attachmentPaths };
}
