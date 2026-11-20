import {
  IN_MEMORY_GLOBAL_MESSAGES_BUDGET,
  IN_MEMORY_MESSAGE_PART_TEXT_MAX,
  IN_MEMORY_SESSION_MESSAGES_MAX,
  IN_MEMORY_TOOL_INPUT_STRING_MAX,
} from "../constants/claudeMessageListWindow";
import type { ClaudeMessage, ClaudeSession, MessagePart } from "../types";
import { parseClaudeSessionJsonlLines } from "./claudeSessionJsonl";
import { bumpSessionCreatedAtForSortActivity } from "../components/ClaudeSessions/sessionGrouping";
import { retainSessionListPreviewOnMessageDrop } from "./sessionListPreview";

export function capSessionMessagesForMemory(
  messages: ClaudeMessage[],
  max: number = IN_MEMORY_SESSION_MESSAGES_MAX,
): ClaudeMessage[] {
  if (messages.length <= max) return messages;
  return messages.slice(-max);
}

function capPartText(
  text: string,
  max: number = IN_MEMORY_MESSAGE_PART_TEXT_MAX,
  keep: "head" | "tail" = "tail",
): string {
  if (text.length <= max) return text;
  return keep === "head" ? text.slice(0, max) : text.slice(-max);
}

function capToolInputString(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const lastNewline = head.lastIndexOf("\n");
  return lastNewline > max / 2 ? head.slice(0, lastNewline + 1) : head;
}

const TOOL_INPUT_CAP_MAX_DEPTH = 4;

function capToolInputValue(value: unknown, max: number, depth: number): unknown {
  if (typeof value === "string") return capToolInputString(value, max);
  if (depth >= TOOL_INPUT_CAP_MAX_DEPTH || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const capped = capToolInputValue(item, max, depth + 1);
      if (capped !== item) changed = true;
      return capped;
    });
    return changed ? next : value;
  }
  let changed = false;
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const item = record[key];
    const capped = capToolInputValue(item, max, depth + 1);
    if (capped !== item) changed = true;
    next[key] = capped;
  }
  return changed ? next : value;
}

/** 截断 tool_use 入参里的超长字符串（保留开头、按行边界），未超限时返回原引用。 */
export function capToolInputForMemory(
  input: Record<string, unknown>,
  max: number = IN_MEMORY_TOOL_INPUT_STRING_MAX,
): Record<string, unknown> {
  if (!input || typeof input !== "object") return input;
  return capToolInputValue(input, max, 0) as Record<string, unknown>;
}

// 消息按不可变方式追加：流式只替换末条，历史消息可复用裁剪结果。
// WeakMap 不保活已关闭会话；参数也参与校验，避免不同预算串用。
const messageMemoryCapCache = new WeakMap<ClaudeMessage, {
  partTextMax: number;
  toolInputStringMax: number;
  result: ClaudeMessage;
}>();

/** 截断单条消息内过大的 text / reasoning / tool 输出与入参，避免少数巨型 part 占满堆。 */
export function trimMessagePartsForMemory(
  messages: ClaudeMessage[],
  partTextMax: number = IN_MEMORY_MESSAGE_PART_TEXT_MAX,
  toolInputStringMax: number = IN_MEMORY_TOOL_INPUT_STRING_MAX,
): ClaudeMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    const cached = messageMemoryCapCache.get(message);
    if (cached?.partTextMax === partTextMax && cached.toolInputStringMax === toolInputStringMax) {
      if (cached.result !== message) changed = true;
      return cached.result;
    }
    if (!message.parts?.length) return message;
    let partsChanged = false;
    // 用户消息靠开头识别：侧栏标题、代码审查等 harness prompt 的前缀判定都读 parts 文本。
    // 从尾部截断超长 prompt（例如整段 diff）会丢掉开头，标题退化成正文中段。
    // 助手正文与工具输出相反，最新的尾部才是有用的。
    const keep = message.role === "user" ? "head" : "tail";
    const parts = message.parts.map((part) => {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.text.length <= partTextMax) return part;
        partsChanged = true;
        return { ...part, text: capPartText(part.text, partTextMax, keep) };
      }
      if (part.type === "tool_use") {
        let nextPart: MessagePart = part;
        if (typeof part.output === "string" && part.output.length > partTextMax) {
          partsChanged = true;
          nextPart = { ...nextPart, output: capPartText(part.output, partTextMax) };
        }
        if (typeof part.error === "string" && part.error.length > partTextMax) {
          partsChanged = true;
          nextPart = {
            ...(nextPart as Extract<MessagePart, { type: "tool_use" }>),
            error: capPartText(part.error, partTextMax),
          };
        }
        const cappedInput = capToolInputForMemory(part.input, toolInputStringMax);
        if (cappedInput !== part.input) {
          partsChanged = true;
          nextPart = {
            ...(nextPart as Extract<MessagePart, { type: "tool_use" }>),
            input: cappedInput,
          };
        }
        return nextPart;
      }
      return part;
    });
    if (!partsChanged) {
      messageMemoryCapCache.set(message, { partTextMax, toolInputStringMax, result: message });
      return message;
    }
    changed = true;
    const content =
      message.role === "assistant"
        ? parts
            .filter((p): p is Extract<MessagePart, { type: "text" }> => p.type === "text")
            .map((p) => p.text)
            .join("")
        : message.content;
    const result = { ...message, parts, content };
    messageMemoryCapCache.set(message, { partTextMax, toolInputStringMax, result });
    messageMemoryCapCache.set(result, { partTextMax, toolInputStringMax, result });
    return result;
  });
  return changed ? next : messages;
}

interface SessionMemoryCapCacheEntry {
  max: number;
  result: ClaudeSession;
}

// 流式期间 applySessionsMemoryCap 每帧对每个 session 调用 applySessionMemoryCap，
// 但绝大多数 session 的 messages 引用未变（通常只有活动标签在流式追加）。
// 用 WeakMap 记住「同一 session 对象 + 同一 max 上次的处理结果」：session 对象引用不变 ⇒
// 其 messages / transcriptMemoryUnlimited / diskTranscriptPartial 均不变 ⇒ 结果确定可复用，
// 从而跳过 O(总 parts) 的 trimMessagePartsForMemory 遍历。session 被丢弃时缓存条目自动 GC，
// 不会泄漏。messages 引用变化时调用方必定产生新的 session 对象 ⇒ 缓存未命中 ⇒ 重新计算，
// 裁剪时机不遗漏。
const sessionMemoryCapCache = new WeakMap<ClaudeSession, SessionMemoryCapCacheEntry>();

function computeSessionMemoryCap(
  session: ClaudeSession,
  max: number = IN_MEMORY_SESSION_MESSAGES_MAX,
): ClaudeSession {
  if (session.transcriptMemoryUnlimited) {
    const trimmed = trimMessagePartsForMemory(session.messages);
    if (trimmed === session.messages) return session;
    return { ...session, messages: trimmed };
  }
  let messages = session.messages;
  let partial = session.diskTranscriptPartial ?? false;
  let diskPreview = session.diskPreview;
  if (messages.length > max) {
    // 截掉头部后 getSessionPreview 可能读不到首条用户消息；先锁进 diskPreview。
    diskPreview = retainSessionListPreviewOnMessageDrop(session);
    messages = capSessionMessagesForMemory(messages, max);
    partial = true;
  }
  const trimmed = trimMessagePartsForMemory(messages);
  if (
    trimmed === session.messages &&
    messages === session.messages &&
    !partial &&
    diskPreview === session.diskPreview
  ) {
    return session;
  }
  if (trimmed === session.messages && messages === session.messages) {
    if (partial === session.diskTranscriptPartial && diskPreview === session.diskPreview) {
      return session;
    }
    return {
      ...session,
      diskTranscriptPartial: partial,
      diskPreview,
    };
  }
  return {
    ...session,
    messages: trimmed,
    diskPreview,
    diskTranscriptPartial: partial || trimmed.length < session.messages.length,
  };
}

export function applySessionMemoryCap(
  session: ClaudeSession,
  max: number = IN_MEMORY_SESSION_MESSAGES_MAX,
): ClaudeSession {
  // 同一 session 对象 + 同一 max 的处理结果是确定性的：对象引用不变即所有输入字段不变，
  // 直接复用上次结果，跳过逐 part 遍历。这是多屏流式变慢的核心根因修复点。
  const cached = sessionMemoryCapCache.get(session);
  if (cached !== undefined && cached.max === max) {
    return cached.result;
  }
  const result = computeSessionMemoryCap(session, max);
  sessionMemoryCapCache.set(session, { max, result });
  return result;
}

export interface SessionsMemoryCapOptions {
  /** 活动/多屏伴生/运行中标签：全局预算紧张时仍尽量保留正文 */
  keepSessionIds?: ReadonlySet<string>;
  /** 延迟构建保留集合：仅当全局消息总数超过 budget 时才调用，避免每次流式提交无条件遍历排序。 */
  getKeepSessionIds?: () => ReadonlySet<string>;
  globalMessagesBudget?: number;
  perSessionMax?: number;
}

function enforceGlobalMessagesBudget(
  sessions: ClaudeSession[],
  keepSessionIdsSource: ReadonlySet<string> | (() => ReadonlySet<string>),
  budget: number,
): { sessions: ClaudeSession[]; changed: boolean } {
  let total = 0;
  for (let i = 0; i < sessions.length; i += 1) {
    total += sessions[i]!.messages.length;
  }
  if (total <= budget) {
    return { sessions, changed: false };
  }

  const keepSessionIds =
    typeof keepSessionIdsSource === "function" ? keepSessionIdsSource() : keepSessionIdsSource;
  if (keepSessionIds.size === 0) {
    return { sessions, changed: false };
  }

  const candidates = sessions
    .filter(
      (session) =>
        session.messages.length > 0 &&
        !session.transcriptMemoryUnlimited &&
        !keepSessionIds.has(session.id) &&
        session.status !== "running" &&
        session.status !== "connecting" &&
        // 无磁盘证据时不可整段丢弃（Codex RPC/Cursor 仅有 tab id 不足以证明 jsonl 已落盘）。
        (Boolean(session.claudeSessionId?.trim()) || Boolean(session.diskTranscriptPartial)),
    )
    .sort((a, b) => b.messages.length - a.messages.length);

  if (candidates.length === 0) {
    return { sessions, changed: false };
  }

  const dropIds = new Set<string>();
  for (const session of candidates) {
    if (total <= budget) break;
    dropIds.add(session.id);
    total -= session.messages.length;
  }
  if (dropIds.size === 0) {
    return { sessions, changed: false };
  }

  return {
    sessions: sessions.map((session) =>
      dropIds.has(session.id)
        ? {
            ...session,
            // 全局预算清空正文后，侧栏仍依赖 diskPreview 显示真实标题（否则回落「新会话」）。
            diskPreview: retainSessionListPreviewOnMessageDrop(session),
            // 锁住排序活跃时间，避免 messages 清空后回落更早 createdAt 导致侧栏跳动。
            createdAt: bumpSessionCreatedAtForSortActivity(session),
            messages: [],
            diskTranscriptPartial:
              Boolean(session.claudeSessionId?.trim()) ||
              Boolean(session.diskTranscriptPartial),
          }
        : session,
    ),
    changed: true,
  };
}

/**
 * 全量 transcript 只允许留在正在查看的会话上：其余会话清掉 `transcriptMemoryUnlimited`
 * 并回到尾部窗口，切回时按 partial 再从磁盘补齐。
 */
export function downgradeUnlimitedTranscriptSession(
  session: ClaudeSession,
  max: number = IN_MEMORY_SESSION_MESSAGES_MAX,
): ClaudeSession {
  if (!session.transcriptMemoryUnlimited) return session;
  if (session.messages.length <= max) {
    return { ...session, transcriptMemoryUnlimited: false };
  }
  return {
    ...session,
    diskPreview: retainSessionListPreviewOnMessageDrop(session),
    messages: capSessionMessagesForMemory(session.messages, max),
    diskTranscriptPartial: true,
    transcriptMemoryUnlimited: false,
  };
}

export function downgradeUnlimitedTranscriptsOutside(
  sessions: ClaudeSession[],
  viewedSessionIds: ReadonlySet<string>,
  max: number = IN_MEMORY_SESSION_MESSAGES_MAX,
): ClaudeSession[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (!session.transcriptMemoryUnlimited || viewedSessionIds.has(session.id)) return session;
    if (session.status === "running" || session.status === "connecting") return session;
    changed = true;
    return downgradeUnlimitedTranscriptSession(session, max);
  });
  return changed ? next : sessions;
}

export function applySessionsMemoryCap(
  sessions: readonly ClaudeSession[],
  options?: SessionsMemoryCapOptions,
): ClaudeSession[] {
  const perSessionMax = options?.perSessionMax ?? IN_MEMORY_SESSION_MESSAGES_MAX;
  const budget = options?.globalMessagesBudget ?? IN_MEMORY_GLOBAL_MESSAGES_BUDGET;

  let changed = false;
  let next: ClaudeSession[] | null = null;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const capped = applySessionMemoryCap(session, perSessionMax);
    if (capped !== session) {
      if (!next) {
        next = sessions.slice();
      }
      next[i] = capped;
      changed = true;
    }
  }
  let working = next ?? (sessions as ClaudeSession[]);

  const keepSource =
    options?.getKeepSessionIds ??
    (options?.keepSessionIds && options.keepSessionIds.size > 0 ? options.keepSessionIds : undefined);
  if (keepSource) {
    const enforced = enforceGlobalMessagesBudget(working, keepSource, budget);
    if (enforced.changed) {
      changed = true;
      working = enforced.sessions;
    }
  }

  return changed ? working : (sessions as ClaudeSession[]);
}

/** 将 jsonl 行解析为 UI 消息，并按内存上限截断；调用方传入 tail 请求行数用于判断是否 partial。 */
export function sessionMessagesFromJsonlLines(
  lines: readonly string[],
  options: {
    tailRequestLines: number;
    afterTimestamp?: number;
    memoryMax?: number;
    /** 全量 jsonl（非尾部窗口）时不因行数饱和标记 partial */
    fullTranscript?: boolean;
    /** 历史恢复：保留解析出的全部消息条数，不受 64 条 cap */
    unlimitedMessageCount?: boolean;
  },
): { messages: ClaudeMessage[]; diskTranscriptPartial: boolean } {
  const all = parseClaudeSessionJsonlLines(lines as string[]);
  const parsed = options.afterTimestamp ? all.filter((message) => message.timestamp > options.afterTimestamp!) : all;
  const unlimited = options.unlimitedMessageCount === true;
  const messages = unlimited
    ? trimMessagePartsForMemory(parsed)
    : trimMessagePartsForMemory(
        capSessionMessagesForMemory(parsed, options.memoryMax ?? IN_MEMORY_SESSION_MESSAGES_MAX),
      );
  const tailSaturated =
    !options.fullTranscript && lines.length >= options.tailRequestLines;
  const memoryTruncated = !unlimited && parsed.length > messages.length;
  return {
    messages,
    diskTranscriptPartial: tailSaturated || memoryTruncated,
  };
}
