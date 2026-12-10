import type { ClaudeMessage, ClaudeSession, ToolUsePart } from "../types";
import {
  applyToolResultPartsToMessages,
  coalesceConsecutiveAssistantMessages,
  foldToolResultUserMessagesIntoAssistant,
  isToolResultUpdatePart,
} from "../services/claudeStreamAssembler";
import {
  getMessageSenderGroupKey,
  hasRenderableChatMessageBody,
  indexOfPreviousRenderableMessage,
  isRenderableMessagePart,
  isToolActivityOnlyMessage,
  isToolOnlyUserMessage,
  systemMessagePlainText,
} from "./claudeChatMessageDisplay";
import {
  TURN_FAILURE_NOTICE_PREFIX,
  sessionHadRecentClaudeTurnFailureNotice,
} from "./claudeSessionTurnFailure";
import { humanizeClaudeError } from "./humanizeClaudeError";

export type ChatMessageListMessageRow = {
  kind: "message";
  key: string;
  originalIndex: number;
  /**
   * 连续「仅工具」消息合并后覆盖的 fold 下标（含 originalIndex）。
   * 未合并时省略，等同 `[originalIndex]`。
   */
  originalIndexes?: number[];
  /** 合并组内各消息 id（含 msg.id）；供 scroll-to-message 命中。 */
  memberMessageIds?: number[];
  msg: ClaudeMessage;
  streamingThisBubble: boolean;
  mergedWithPrevious: boolean;
  toolUser: boolean;
  /** 本轮助手消息的起止墙钟时间（运行中 completedAt 为 null，结束后冻结）。 */
  turnTiming?: ClaudeSession["turnTiming"];
};

export type ChatMessageListThinkingRow = {
  kind: "thinking-hint";
  key: "thinking-hint";
};

export type ChatMessageListRow =
  | ChatMessageListMessageRow
  | ChatMessageListThinkingRow;

/**
 * thinking-hint 行常量：引用稳定，供 ChatMessageListVirtualBody 的 element 缓存命中，
 * 避免每 tick 新建对象导致缓存失效（bailout 失败、StreamingReplyHint 动画状态每 tick 重置）。
 */
const THINKING_HINT_ROW: ChatMessageListThinkingRow = { kind: "thinking-hint", key: "thinking-hint" };

export function shouldShowListEndThinkingHint(
  messages: readonly ClaudeMessage[],
  status: ClaudeSession["status"],
  showThinkingMessages = true,
): boolean {
  if (messages.length === 0) return false;
  if (status !== "running" && status !== "connecting") return false;
  // 长驻子进程仍 alive 但本轮已失败落盘时，勿再展示「正在思考」。
  if (sessionHadRecentClaudeTurnFailureNotice(messages)) return false;
  // 跳过末尾不可渲染噪声（Codex/Cursor/OpenCode/Qoder 的「执行中…」系统占位）。
  // 这些文案在列表里被隐藏，但若仍按 raw 末条 system 判定，会误关 thinking-hint，
  // 造成非 Claude Code 发送后用户气泡与首段回复之间的空白断层。
  let last: ClaudeMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (hasRenderableChatMessageBody(messages[i]!, showThinkingMessages)) {
      last = messages[i];
      break;
    }
  }
  if (!last) return false;
  // 仅在刚开始（用户刚发送消息、本轮尚未出现任何可渲染助手内容）时展示底部「思考中」；
  // 一旦本轮已有助手正文/工具/思考卡片，则不再在后面展示「思考中」，
  // 改由消息自身的运行态视觉动效（活态用时、时间轴节点、末段工具摘要光波）体现执行中。
  if (last.role !== "user" || isToolOnlyUserMessage(last)) return false;
  return true;
}

export interface ChatMessageListRowsBuildOptions {
  sessionStatus: ClaudeSession["status"];
  showListEndThinkingHint: boolean;
  /**
   * 会话「思考」卡片是否可见；缺省 true 保持既有调用方语义。
   * 产品默认（不显示）来自 `wise.defaultConfig.showThinkingMessages`，由 useChatMessageListRows 显式传入。
   */
  showThinkingMessages?: boolean;
  /** 当前会话本轮墙钟计时；附着到最新一轮的末条助手消息上。 */
  turnTiming?: ClaudeSession["turnTiming"];
}

const MAX_INFERRED_TURN_DURATION_MS = 24 * 60 * 60 * 1000;

function isLatestTurnAssistantMessage(
  messages: readonly ClaudeMessage[],
  originalIndex: number,
  showThinkingMessages: boolean,
): boolean {
  for (let i = originalIndex + 1; i < messages.length; i += 1) {
    const next = messages[i]!;
    if (next.role === "user" && !isToolOnlyUserMessage(next)) {
      return false;
    }
    if (next.role === "assistant" && hasRenderableChatMessageBody(next, showThinkingMessages)) {
      return false;
    }
  }
  return true;
}

function resolveAssistantRowTurnTiming(
  messages: readonly ClaudeMessage[],
  originalIndex: number,
  options: ChatMessageListRowsBuildOptions,
): ClaudeSession["turnTiming"] {
  const msg = messages[originalIndex]!;
  if (msg.role !== "assistant") return undefined;
  if (msg.turnTiming) return msg.turnTiming;

  const showThinkingMessages = options.showThinkingMessages ?? true;
  if (
    options.turnTiming &&
    isLatestTurnAssistantMessage(messages, originalIndex, showThinkingMessages)
  ) {
    return options.turnTiming;
  }

  // 历史轮次：若当前助手消息之前存在非工具用户提问，且时间戳有效且有正间隔，则推导该轮用时。
  let prevUser: ClaudeMessage | undefined;
  for (let i = originalIndex - 1; i >= 0; i -= 1) {
    const candidate = messages[i]!;
    if (candidate.role === "user" && !isToolOnlyUserMessage(candidate)) {
      prevUser = candidate;
      break;
    }
    if (candidate.role === "assistant" && hasRenderableChatMessageBody(candidate, showThinkingMessages)) {
      // 同一轮次有多条未合并的助手气泡时，只给该轮首条或由外层归属，避免重复展示。
      return undefined;
    }
  }
  if (!prevUser) return undefined;
  const startedAt = prevUser.timestamp;
  const completedAt = msg.completedAt ?? msg.timestamp;
  if (
    Number.isFinite(startedAt) &&
    Number.isFinite(completedAt) &&
    startedAt > 0 &&
    completedAt > startedAt &&
    completedAt - startedAt < MAX_INFERRED_TURN_DURATION_MS
  ) {
    return { startedAt, completedAt };
  }
  return undefined;
}

function extractAssistantTextForDedup(msg: ClaudeMessage): string {
  const fromParts = msg.parts
    ?.filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n\n")
    .trim();
  if (fromParts) return fromParts;
  return (msg.content ?? "").trim();
}

/**
 * CLI 在连接/鉴权失败时常同时输出一条 assistant 错误正文（如 `Not logged in · Please run /login`）
 * 与一条 `type: result, is_error: true`（转为 `Claude 轮次失败: ...`）。
 * 保留底层 system 消息供状态机识别本轮已失败，但在展示层跳过与紧邻助手消息重复的失败提示。
 */
function isRedundantClaudeTurnFailureRow(
  msg: ClaudeMessage,
  prevInSession: ClaudeMessage | undefined,
): boolean {
  if (msg.role !== "system" || prevInSession?.role !== "assistant") return false;
  const sysText = systemMessagePlainText(msg).trim();
  if (!sysText.startsWith(TURN_FAILURE_NOTICE_PREFIX)) return false;
  const body = sysText
    .slice(TURN_FAILURE_NOTICE_PREFIX.length)
    .replace(/^[:：]\s*/, "")
    .trim();
  if (!body) return false;
  const prevText = extractAssistantTextForDedup(prevInSession);
  if (!prevText) return false;
  return (
    prevText === body ||
    prevText.includes(body) ||
    humanizeClaudeError(prevText) === body
  );
}

function buildSingleChatMessageListRow(
  messages: readonly ClaudeMessage[],
  originalIndex: number,
  options: ChatMessageListRowsBuildOptions,
): ChatMessageListMessageRow | null {
  const msg = messages[originalIndex]!;
  const showThinkingMessages = options.showThinkingMessages ?? true;
  if (!hasRenderableChatMessageBody(msg, showThinkingMessages)) return null;

  const lastIndex = messages.length - 1;
  const streamingThisBubble =
    options.sessionStatus === "running" &&
    msg.role === "assistant" &&
    originalIndex === lastIndex;
  const toolUser = isToolOnlyUserMessage(msg);
  const prevRenderableIndex = indexOfPreviousRenderableMessage(
    messages,
    originalIndex,
    showThinkingMessages,
  );
  const prevInSession = prevRenderableIndex >= 0 ? messages[prevRenderableIndex] : undefined;
  if (isRedundantClaudeTurnFailureRow(msg, prevInSession)) return null;
  const shouldMergeSystemMessages = msg.role !== "system" && prevInSession?.role !== "system";
  const senderGroupKey = getMessageSenderGroupKey(msg);
  // 用户消息是独立发送：连续多条用户消息各自保留气泡卡片。若跟随「同一发送者合并」，
  // 第二条起会退化成裸文本（只有首条有底色/描边），看起来像丢了用户消息样式。
  // 助手分段（含 tool_result 折叠后的行）仍需合并，避免重复留白。
  const canMergeWithPrevious = senderGroupKey !== "user:normal";
  const mergedWithPrevious =
    shouldMergeSystemMessages &&
    canMergeWithPrevious &&
    prevInSession !== undefined &&
    getMessageSenderGroupKey(prevInSession) === senderGroupKey;

  const turnTiming = resolveAssistantRowTurnTiming(messages, originalIndex, options);

  return {
    kind: "message",
    key: `${String(msg.id)}:${originalIndex}`,
    originalIndex,
    msg,
    streamingThisBubble,
    mergedWithPrevious,
    toolUser,
    ...(turnTiming ? { turnTiming } : {}),
  };
}

export interface ChatMessageListRowsBuildResult {
  rows: ChatMessageListRow[];
  /** fold 后的消息数组（已合并 tool_result），供 tail-patch 增量复用。 */
  folded: ClaudeMessage[];
}

function messageRowCoveredIndexes(row: ChatMessageListMessageRow): number[] {
  return row.originalIndexes ?? [row.originalIndex];
}

function collectRenderableToolUseParts(msg: ClaudeMessage): ToolUsePart[] {
  const parts = msg.parts;
  if (!Array.isArray(parts) || parts.length === 0) return [];
  return parts.filter(
    (part): part is ToolUsePart => part.type === "tool_use" && isRenderableMessagePart(part),
  );
}

/**
 * 将连续、同发送者组的「仅工具活动」消息行合并为一行，内部 parts 拼成单个 ToolGroup 摘要。
 * 正文/思考消息保持原位，作为合并边界。
 */
export function coalesceConsecutiveToolActivityRows(
  rows: readonly ChatMessageListRow[],
): ChatMessageListRow[] {
  const out: ChatMessageListRow[] = [];
  for (const row of rows) {
    if (row.kind !== "message" || !isToolActivityOnlyMessage(row.msg)) {
      out.push(row);
      continue;
    }

    const prev = out[out.length - 1];
    const canMerge =
      prev !== undefined &&
      prev.kind === "message" &&
      isToolActivityOnlyMessage(prev.msg) &&
      getMessageSenderGroupKey(prev.msg) === getMessageSenderGroupKey(row.msg);

    if (!canMerge || prev.kind !== "message") {
      out.push(row);
      continue;
    }

    const prevIndexes = messageRowCoveredIndexes(prev);
    const nextIndexes = messageRowCoveredIndexes(row);
    const prevIds = prev.memberMessageIds ?? [prev.msg.id];
    const nextIds = row.memberMessageIds ?? [row.msg.id];
    const combinedParts = [
      ...collectRenderableToolUseParts(prev.msg),
      ...collectRenderableToolUseParts(row.msg),
    ];

    const mergedTurnTiming = row.turnTiming ?? prev.turnTiming;
    out[out.length - 1] = {
      ...prev,
      // 保持首条 key，合并增长时 element 缓存更稳。
      originalIndexes: [...prevIndexes, ...nextIndexes],
      memberMessageIds: [...prevIds, ...nextIds],
      streamingThisBubble: prev.streamingThisBubble || row.streamingThisBubble,
      toolUser: prev.toolUser && row.toolUser,
      ...(mergedTurnTiming ? { turnTiming: mergedTurnTiming } : {}),
      msg: {
        ...prev.msg,
        parts: combinedParts,
        content: "",
      },
    };
  }
  return out;
}

/** 从已 fold 的消息构建列表行（不再次 fold）。 */
export function buildChatMessageListRowsFromFolded(
  foldedMessages: readonly ClaudeMessage[],
  options: ChatMessageListRowsBuildOptions,
): ChatMessageListRow[] {
  const rows: ChatMessageListRow[] = [];

  for (let originalIndex = 0; originalIndex < foldedMessages.length; originalIndex += 1) {
    const row = buildSingleChatMessageListRow(foldedMessages, originalIndex, options);
    if (row) rows.push(row);
  }

  const coalesced = coalesceConsecutiveToolActivityRows(rows);

  if (options.showListEndThinkingHint) {
    coalesced.push(THINKING_HINT_ROW);
  }

  return coalesced;
}

export function buildChatMessageListRowsWithFolded(
  messages: readonly ClaudeMessage[],
  options: ChatMessageListRowsBuildOptions,
): ChatMessageListRowsBuildResult {
  // fold tool_result 后再合并连续 assistant，避免 Cursor 流式落盘碎片在内存态仍按多气泡渲染。
  const foldedMessages = foldChatMessagesForList(messages);
  return {
    rows: buildChatMessageListRowsFromFolded(foldedMessages, options),
    folded: foldedMessages,
  };
}

/**
 * 在已 fold 结果上追加一条原始消息（镜像 fold 循环的单步），避免每条新消息全量扫历史 tool_result。
 */
export function foldAppendOntoFolded(
  prevFolded: readonly ClaudeMessage[],
  appended: ClaudeMessage,
): ClaudeMessage[] {
  if (!isToolOnlyUserMessage(appended)) {
    const last = prevFolded[prevFolded.length - 1];
    if (!last) return [appended];
    // 仅对末两条做 coalesce，O(1)；前缀原样保留。
    return [...prevFolded.slice(0, -1), ...coalesceConsecutiveAssistantMessages([last, appended])];
  }
  const updates = (appended.parts ?? []).filter(
    (part): part is ToolUsePart => part.type === "tool_use" && isToolResultUpdatePart(part),
  );
  if (updates.length === 0) {
    return [...prevFolded, appended];
  }
  const applied = applyToolResultPartsToMessages(prevFolded, updates);
  const orphans = updates.filter((update) => !applied.matchedIds.has(update.id));
  if (orphans.length === 0) return applied.messages as ClaudeMessage[];
  return [
    ...(applied.messages as ClaudeMessage[]),
    {
      ...appended,
      parts: orphans,
      content: "",
    },
  ];
}

/** tool_result fold + 连续 assistant 合并；列表构建与 tail-patch 共用。 */
export function foldChatMessagesForList(
  messages: readonly ClaudeMessage[],
): ClaudeMessage[] {
  return coalesceConsecutiveAssistantMessages(
    foldToolResultUserMessagesIntoAssistant(messages),
  );
}

export function buildChatMessageListRows(
  messages: readonly ClaudeMessage[],
  options: ChatMessageListRowsBuildOptions,
): ChatMessageListRow[] {
  return buildChatMessageListRowsWithFolded(messages, options).rows;
}

/**
 * 流式输出时仅最后一条消息变化：复用前缀 row 对象，避免 O(n) 全量重建与整表重渲染。
 *
 * 增量 fold 快路径：tail-patch 前提（前缀引用全相同、仅末条变）下 fold 前缀结果不变。
 * 流式中末条恒为 assistant（fold 原样 push），故可复用缓存的 prevFolded 去尾作为前缀、
 * 直接换末条，省去每 tick 全量 fold（含对历史 K 轮 tool_result 的重复 apply）。
 * 仅当 prev/next 末条均被 fold 原样 push 时启用；末条为 tool-only-with-updates
 * （合并/orphan，理论场景，流式中不发生）时回退全量 fold。
 */
export function tryPatchChatMessageListRowsTail(
  prevMessages: readonly ClaudeMessage[],
  nextMessages: readonly ClaudeMessage[],
  prevRows: readonly ChatMessageListRow[],
  options: ChatMessageListRowsBuildOptions,
  prevFolded?: readonly ClaudeMessage[],
): ChatMessageListRowsBuildResult | null {
  if (prevMessages === nextMessages) {
    return {
      rows: [...prevRows],
      folded: prevFolded ? [...prevFolded] : foldChatMessagesForList(prevMessages),
    };
  }
  // Tail patch intentionally skips rebuilding turn summaries. After a turn settles,
  // even a metadata or late transcript update must take the full path so summaries
  // are neither removed nor omitted when snapshot data arrives.
  if (options.sessionStatus !== "running" && options.sessionStatus !== "connecting") return null;
  if (prevMessages.length === 0 || nextMessages.length === 0) return null;

  // 追加一条：前缀引用全相同 → 增量 fold，再尽量复用前缀 rows。
  if (nextMessages.length === prevMessages.length + 1 && prevFolded !== undefined) {
    for (let i = 0; i < prevMessages.length; i += 1) {
      if (prevMessages[i] !== nextMessages[i]) return null;
    }
    const appended = nextMessages[nextMessages.length - 1]!;
    const nextFolded = foldAppendOntoFolded(prevFolded, appended);
    const patchedRows = tryPatchRowsAfterFoldAppend(prevFolded, nextFolded, prevRows, options);
    if (patchedRows) {
      return { rows: patchedRows, folded: nextFolded };
    }
    // fold 已增量完成；行构建仍全量但省去历史 tool_result 扫描。
    return {
      rows: buildChatMessageListRowsFromFolded(nextFolded, options),
      folded: nextFolded,
    };
  }

  if (prevMessages.length !== nextMessages.length) return null;
  for (let i = 0; i < nextMessages.length - 1; i += 1) {
    if (prevMessages[i] !== nextMessages[i]) return null;
  }
  const prevLast = prevMessages[prevMessages.length - 1]!;
  const nextLast = nextMessages[nextMessages.length - 1]!;
  if (prevLast === nextLast) {
    return {
      rows: [...prevRows],
      folded: prevFolded ? [...prevFolded] : foldChatMessagesForList(prevMessages),
    };
  }

  // 增量 fold：prev 末条被原样 push（prevFolded 末 === prevLast，精确判别 fold CASE A/B）且
  // next 末条也会被原样 push（非 tool-only，或 tool-only 无 tool_use result updates）时，
  // nextFolded = [...foldPrefix, nextLast]。
  // prevLastPushedAsIs 已保证「前缀末若为 assistant，不会与 prevLast 再合并」——否则
  // prevFolded 末条会是合成对象而非 prevLast。因此此处无需再跑全量 coalesce（每 token O(n)）。
  // 否则回退全量 fold（末条 tool-only 有 updates 的合并/orphan 场景）。
  // 若前缀已含连续 assistant 合并，prevFolded 末条是合成对象（!== prevLast），走全量路径。
  const prevLastPushedAsIs =
    prevFolded !== undefined &&
    prevFolded.length > 0 &&
    prevFolded[prevFolded.length - 1] === prevLast;
  const nextLastPushedAsIs =
    !isToolOnlyUserMessage(nextLast) ||
    !(nextLast.parts ?? []).some((part) => part.type === "tool_use" && isToolResultUpdatePart(part));
  let nextFolded: ClaudeMessage[];
  if (prevLastPushedAsIs && nextLastPushedAsIs && prevFolded !== undefined) {
    nextFolded = [...prevFolded.slice(0, -1), nextLast];
  } else {
    nextFolded = foldChatMessagesForList(nextMessages);
  }

  const lastMessageIndex = nextFolded.length - 1;
  const prefixRows: ChatMessageListRow[] = [];
  let passedLastMessageSlot = false;
  for (const row of prevRows) {
    if (row.kind === "thinking-hint") continue;
    if (row.kind === "message") {
      const covered = messageRowCoveredIndexes(row);
      if (covered.includes(lastMessageIndex)) {
        // 末条已并入工具活动组：tail-patch 无法无损拆出前缀成员，回退全量重建。
        if (covered.length > 1) return null;
        passedLastMessageSlot = true;
        continue;
      }
      // 末条槽位之后仍出现「前缀 message」→ fold 结构变了（如 tool_result 被吸收），回退全量。
      if (passedLastMessageSlot) return null;
      if (covered.some((idx) => idx >= nextFolded.length)) return null;
      // 合并行的 msg 是合成对象，不能与 folded[originalIndex] 引用相等；前缀未变即可保留。
      if (covered.length === 1 && row.msg !== nextFolded[row.originalIndex]) return null;
      prefixRows.push(row);
      continue;
    }
  }

  let renderableBeforeLast = 0;
  for (let i = 0; i < lastMessageIndex; i += 1) {
    if (hasRenderableChatMessageBody(nextFolded[i]!, options.showThinkingMessages ?? true)) {
      renderableBeforeLast += 1;
    }
  }
  const prefixMessageCount = prefixRows.reduce((count, row) => {
    if (row.kind !== "message") return count;
    return count + messageRowCoveredIndexes(row).length;
  }, 0);
  if (prefixMessageCount !== renderableBeforeLast) return null;

  const lastRow = buildSingleChatMessageListRow(nextFolded, lastMessageIndex, options);
  const patched = lastRow ? [...prefixRows, lastRow] : [...prefixRows];
  // 末条若为仅工具活动，与前缀末尾工具组再合并。
  const nextRows = coalesceConsecutiveToolActivityRows(patched);
  if (options.showListEndThinkingHint) {
    nextRows.push(THINKING_HINT_ROW);
  }
  return { rows: nextRows, folded: nextFolded };
}

/**
 * fold 追加后的行 patch：纯追加保留全部前缀；吸收/改写时从首个变更下标起重建。
 */
function tryPatchRowsAfterFoldAppend(
  prevFolded: readonly ClaudeMessage[],
  nextFolded: readonly ClaudeMessage[],
  prevRows: readonly ChatMessageListRow[],
  options: ChatMessageListRowsBuildOptions,
): ChatMessageListRow[] | null {
  let firstChanged = 0;
  const shared = Math.min(prevFolded.length, nextFolded.length);
  while (firstChanged < shared && prevFolded[firstChanged] === nextFolded[firstChanged]) {
    firstChanged += 1;
  }

  // 纯追加：folded 前缀全同，仅多末条。
  if (
    firstChanged === prevFolded.length &&
    nextFolded.length === prevFolded.length + 1
  ) {
    const prefixRows: ChatMessageListRow[] = [];
    for (const row of prevRows) {
      if (row.kind === "thinking-hint") continue;
      if (row.kind === "message") {
        const covered = messageRowCoveredIndexes(row);
        if (covered.some((idx) => idx >= prevFolded.length)) return null;
        prefixRows.push(row);
      }
    }
    const lastIndex = nextFolded.length - 1;
    const lastRow = buildSingleChatMessageListRow(nextFolded, lastIndex, options);
    const patched = lastRow ? [...prefixRows, lastRow] : [...prefixRows];
    const nextRows = coalesceConsecutiveToolActivityRows(patched);
    if (options.showListEndThinkingHint) {
      nextRows.push(THINKING_HINT_ROW);
    }
    return nextRows;
  }

  // tool_result 吸收等：从首个变更下标起丢掉旧行，重建后缀。
  if (firstChanged >= nextFolded.length) return null;
  const prefixRows: ChatMessageListRow[] = [];
  for (const row of prevRows) {
    if (row.kind === "thinking-hint") continue;
    if (row.kind === "message") {
      const covered = messageRowCoveredIndexes(row);
      if (covered.some((idx) => idx >= firstChanged)) continue;
      if (covered.length === 1 && row.msg !== nextFolded[row.originalIndex]) return null;
      prefixRows.push(row);
      continue;
    }
  }

  const suffix: ChatMessageListRow[] = [];
  for (let i = firstChanged; i < nextFolded.length; i += 1) {
    const row = buildSingleChatMessageListRow(nextFolded, i, options);
    if (row) suffix.push(row);
  }
  const nextRows = coalesceConsecutiveToolActivityRows([...prefixRows, ...suffix]);
  if (options.showListEndThinkingHint) {
    nextRows.push(THINKING_HINT_ROW);
  }
  return nextRows;
}
