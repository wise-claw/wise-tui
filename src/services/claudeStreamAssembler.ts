import type { ClaudeMessage, ClaudeSession, MessagePart } from "../types";
import { isToolOnlyUserMessage } from "../utils/claudeChatMessageDisplay";
import {
  assistantTextJoinedFromParts,
  isAssistantFullTextSnapshotOfParts,
  isLikelyStreamTextFragment,
  sameAssistantTextIgnoringWhitespace,
  shouldStartNewAssistantTextPart,
} from "../utils/assistantTextParts";
type ToolUsePart = Extract<MessagePart, { type: "tool_use" }>;

/**
 * 单轮助手消息中 text+reasoning 合计上限，避免异常流无限撑爆主线程内存。
 *
 * Codex 的 reasoning 常会超过 36k；那个偏低的阈值会在正常工作时把内容替换成
 * 「已省略」提示。会话本身另有条数窗口与磁盘 transcript 兜底，因此这里保留仅针对
 * 病态输出的较高安全阈值，不再截断正常推理回合。
 */
export const MAX_ASSISTANT_TEXT_REASONING_CHARS = 512_000;

/** 单条 tool_use 的 output 字符串上限（error 同理），避免巨型工具回包常驻内存 */
const MAX_TOOL_PART_OUTPUT_CHARS = 18_000;

/**
 * 为截断提示预留空间：strip 后 text+reasoning 不超过 (MAX - TEXT_REASONING_HEADROOM)，再 prepend 提示后仍 ≤ MAX。
 */
const TEXT_REASONING_HEADROOM = 220;

/**
 * reasoning 截断时保留的头部长度：覆盖折叠单行预览（约 60-70 字）并在展开后给出开头上下文，
 * 使流式期思考卡预览稳定显示真实思考内容，而不是被省略 notice 顶掉。
 */
const REASONING_HEAD_KEEP_CHARS = 400;
/** 中间省略 notice 的预留长度（`\n\n…[已省略较早前 N 字以控制内存]\n\n`，N 位数增长也覆盖）。 */
const REASONING_NOTICE_BUDGET = 48;

function countTextReasoningChars(parts: MessagePart[]): number {
  let n = 0;
  for (const p of parts) {
    if (p.type === "text" || p.type === "reasoning") {
      n += p.text.length;
    }
  }
  return n;
}

function countTextChars(parts: MessagePart[]): number {
  let n = 0;
  for (const p of parts) {
    if (p.type === "text") {
      n += p.text.length;
    }
  }
  return n;
}

function reasoningOmissionNotice(omitted: number): string {
  return `\n\n…[已省略较早前 ${String(omitted)} 字以控制内存]\n\n`;
}

/**
 * reasoning 头部保护式截断：保留思考开头（折叠预览稳定显示真实内容）与最近尾部（流式期持续可见），
 * 中间以省略 notice 承接。预算不足时按 part 顺序先保更早的 reasoning，让位给正文 text。
 */
function capReasoningPartsByBudget(parts: MessagePart[], budget: number): MessagePart[] {
  let remaining = Math.max(0, budget);
  const out: MessagePart[] = [];
  for (const p of parts) {
    if (p.type !== "reasoning") {
      out.push(p);
      continue;
    }
    if (remaining <= 0) {
      continue;
    }
    const text = p.text;
    if (text.length <= remaining) {
      remaining -= text.length;
      out.push(p);
      continue;
    }
    const noticeMax = Math.min(REASONING_NOTICE_BUDGET, remaining);
    const headKeep = Math.min(REASONING_HEAD_KEEP_CHARS, remaining - noticeMax);
    const tailKeep = Math.max(0, remaining - headKeep - noticeMax);
    const head = headKeep > 0 ? text.slice(0, headKeep) : "";
    const tail = tailKeep > 0 ? text.slice(-tailKeep) : "";
    const omitted = text.length - head.length - tail.length;
    remaining = 0;
    out.push({ ...p, text: head + reasoningOmissionNotice(omitted) + tail });
  }
  return out;
}

/**
 * text 预算内截断：保留正文尾部（流式正文实时可见），从头部剥离，
 * 首个存续 text part 前置省略 notice（对齐原有「省略较早前」语义）。
 */
function capTextPartsByBudget(parts: MessagePart[], budget: number): MessagePart[] {
  const textChars = countTextChars(parts);
  if (textChars <= budget) {
    return parts;
  }
  const remove = textChars - budget;
  let remaining = remove;
  let noticePlaced = false;
  const out: MessagePart[] = [];
  for (const p of parts) {
    if (p.type !== "text") {
      out.push(p);
      continue;
    }
    const len = p.text.length;
    if (len <= remaining) {
      remaining -= len;
      continue;
    }
    const sliceText = p.text.slice(remaining);
    remaining = 0;
    if (sliceText.length > 0) {
      out.push({
        ...p,
        text: noticePlaced
          ? sliceText
          : `…[已省略较早前 ${String(remove)} 字以控制内存]\n\n${sliceText}`,
      });
      noticePlaced = true;
    }
  }
  return out;
}

function capToolUseOutputs(parts: MessagePart[]): MessagePart[] {
  let needsCap = false;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!;
    if (
      p.type === "tool_use" &&
      ((typeof p.output === "string" && p.output.length > MAX_TOOL_PART_OUTPUT_CHARS) ||
        (typeof p.error === "string" && p.error.length > MAX_TOOL_PART_OUTPUT_CHARS))
    ) {
      needsCap = true;
      break;
    }
  }
  if (!needsCap) return parts;

  const tailKeep = MAX_TOOL_PART_OUTPUT_CHARS - 120;
  return parts.map((p) => {
    if (p.type !== "tool_use") {
      return p;
    }
    let next: ToolUsePart = p;
    if (typeof p.output === "string" && p.output.length > MAX_TOOL_PART_OUTPUT_CHARS) {
      const tail = p.output.slice(-tailKeep);
      next = {
        ...next,
        output: `…[工具输出过长已截断，仅保留末尾约 ${String(tailKeep)} 字]\n\n${tail}`,
      };
    }
    if (typeof p.error === "string" && p.error.length > MAX_TOOL_PART_OUTPUT_CHARS) {
      const tail = p.error.slice(-tailKeep);
      next = {
        ...next,
        error: `…[工具错误信息过长已截断，仅保留末尾约 ${String(tailKeep)} 字]\n\n${tail}`,
      };
    }
    return next;
  });
}

function enforceAssistantMessageMemoryLimits(
  message: ClaudeMessage,
  precomputedContent?: string,
): ClaudeMessage {
  if (message.role !== "assistant") {
    return message;
  }
  let parts = capToolUseOutputs(message.parts);
  const trBefore = countTextReasoningChars(parts);
  if (trBefore <= MAX_ASSISTANT_TEXT_REASONING_CHARS) {
    // capToolUseOutputs 只截断 tool_use 的 output/error，不改变 text join 结果，
    // 因此可安全复用调用方预计算的 content——流式每 tick 省一次 O(文本长度) join。
    const content = precomputedContent ?? textContentFromParts(parts);
    return { ...message, parts, content };
  }
  const stripTarget = MAX_ASSISTANT_TEXT_REASONING_CHARS - TEXT_REASONING_HEADROOM;
  // 正文 text 的流式尾部最重要（用户实时阅读），优先为其保留预算；
  // reasoning 用剩余预算做「头部保护 + 中间省略 + 尾部保留」，避免折叠预览被 notice 顶掉。
  const textChars = countTextChars(parts);
  const textBudget = Math.min(textChars, stripTarget);
  parts = capReasoningPartsByBudget(parts, stripTarget - textBudget);
  parts = capTextPartsByBudget(parts, textBudget);
  const content = textContentFromParts(parts);
  return { ...message, parts, content };
}

/** 与 `MAX_ASSISTANT_TEXT_REASONING_CHARS` 对齐的流式缓冲上限，避免 ref 与 messages 双份巨型字符串 */
export function capAssistantStreamBufferText(buffer: string): string {
  if (buffer.length <= MAX_ASSISTANT_TEXT_REASONING_CHARS) {
    return buffer;
  }
  const tail = buffer.slice(-(MAX_ASSISTANT_TEXT_REASONING_CHARS - TEXT_REASONING_HEADROOM));
  const omitted = buffer.length - tail.length;
  return `…[已省略流式缓冲前 ${String(omitted)} 字]\n\n${tail}`;
}

/**
 * 计算下一轮流式助手缓冲文本（complete 时 previewRaw 的 fromRef 源）。
 *
 * - result 事件（isResultFullText=true）：result 给的是整轮权威最终文本，直接覆盖缓冲对齐权威。
 *   若用追加（prevAssist + text），缓冲已含 delta 累积的 intro/总结，再追加整轮文本会翻倍 ->
 *   complete 时 fromRef 取此缓冲、previewRaw 取最长拿到翻倍文本 -> notifyCompletion 通知内容翻倍。
 *   text 为空时保持 prevAssist（result 无文本，不覆盖）。
 * - delta 事件（isResultFullText=false）：增量追加 prevAssist + text。
 *
 * `text` 由调用方从 parts 过滤拼接（reasoning 不入缓冲，调用方已排除）。返回未截断文本，
 * 由调用方 {@link capAssistantStreamBufferText} 截断。
 */
export function computeAssistantStreamBufferText(
  prevAssist: string,
  text: string,
  isResultFullText: boolean,
): string {
  if (isResultFullText) {
    return text || prevAssist;
  }
  return prevAssist + text;
}

/**
 * 合并相邻 text 片段，按前缀包含关系去重避免拼接翻倍。对称处理两个方向：
 *
 * - incoming 是 existing 的扩展（以 existing 开头或相等）：用 incoming 替换。result 全文、
 *   thinking 全量重放等累积超集场景。
 * - incoming 是 existing 的严格前缀（existing 以 incoming 开头）：保留 existing 丢弃 incoming。
 *   倒序重放/截断重发场景（理论边界；正常 delta 增量是 existing 的接续，无前缀关系）。
 *
 * 正常 text_delta/thinking_delta 增量片段与 existing 无前缀关系，走拼接分支不受影响。
 */
export function mergeTextPartsByContainment(existing: string, incoming: string): string {
  if (existing.length > 0) {
    if (incoming === existing || incoming.startsWith(existing)) {
      return incoming;
    }
    if (existing.startsWith(incoming)) {
      return existing;
    }
  }
  return existing + incoming;
}

/**
 * 有来源 id 的流式 part 可跨越别的 part 回写。Codex RPC 会交错发送 reasoning 与
 * agentMessage delta：只看数组末项会把同一个 item 切成一串「思考 / 正文」碎片。
 */
function findStreamPartIndex(
  parts: readonly MessagePart[],
  incoming: Extract<MessagePart, { type: "text" | "reasoning" }>,
): number {
  const streamId = incoming.streamId?.trim();
  if (!streamId) return -1;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const candidate = parts[index];
    if (candidate?.type === incoming.type && candidate.streamId === streamId) {
      return index;
    }
  }
  return -1;
}

export type MergeAssistantPartsOptions = {
  /** content_block_start(text) 后首个 delta：另起 text part，对齐 JSONL 多 block。 */
  startNewTextBlock?: boolean;
  /** content_block_start(thinking) 后首个 delta：另起 reasoning part。 */
  startNewReasoningBlock?: boolean;
  /**
   * result 权威全文与已流正文仅空白/换行差异：用 result 替换全部 text parts，
   * 保留 tool_use / reasoning，避免「墙式正文」无法被带 Markdown 的 completed 纠正。
   */
  replaceAllText?: boolean;
};

/** 工具卡除 `name` 之外是否带可见载荷（入参 / 输出 / 错误 / 定位）。 */
function toolUsePartHasPayload(part: ToolUsePart): boolean {
  if (part.output?.trim() || part.error?.trim()) return true;
  if (Array.isArray(part.locations) && part.locations.length > 0) return true;
  const input = part.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  return Object.keys(input).length > 0;
}

/**
 * 回收 reasoning 的「占位工具卡」。
 *
 * Codex app-server 的 `item/started` 曾为 reasoning item 发一条 `name="reasoning"` 的空
 * tool_use（无入参/输出）。这不是真实工具，渲染成一行「只有 reasoning、永远 running」的幽灵卡。
 * 真正的思考文本走 thinking / reasoning part；无载荷的同名工具卡一律丢弃（不必等思考到达，
 * 也覆盖历史落盘里残留的幽灵）。带 input/output 的真实工具不受影响。
 */
function dropReasoningPlaceholderToolParts(parts: MessagePart[]): MessagePart[] {
  // 绝大多数 parts 不含占位卡：先扫描首个需丢弃项，避免每 tick 全量 fold 时逐条 filter 分配新数组。
  let cutoff = 0;
  while (cutoff < parts.length && !isDroppedReasoningPlaceholderToolPart(parts[cutoff]!)) {
    cutoff += 1;
  }
  if (cutoff === parts.length) return parts;
  const kept = parts.slice(0, cutoff);
  for (let i = cutoff; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!isDroppedReasoningPlaceholderToolPart(part)) kept.push(part);
  }
  return kept;
}

function isDroppedReasoningPlaceholderToolPart(part: MessagePart): boolean {
  return (
    part.type === "tool_use"
    && part.name.trim().toLowerCase() === "reasoning"
    && !toolUsePartHasPayload(part)
  );
}

export function mergeAssistantParts(
  existingParts: MessagePart[],
  incomingParts: MessagePart[],
  options?: MergeAssistantPartsOptions,
): MessagePart[] {
  if (options?.replaceAllText === true) {
    const resultText = assistantTextJoinedFromParts(incomingParts);
    if (!resultText) return existingParts;
    const next: MessagePart[] = [];
    let textPlaced = false;
    for (const part of existingParts) {
      if (part.type === "text") {
        if (!textPlaced) {
          next.push({ type: "text", text: resultText });
          textPlaced = true;
        }
        continue;
      }
      next.push(part);
    }
    if (!textPlaced) next.push({ type: "text", text: resultText });
    return dropReasoningPlaceholderToolParts(next);
  }

  const merged = [...existingParts];
  const incomingTextPartCount = incomingParts.filter((part) => part.type === "text").length;
  const multiTextIncomingBatch = incomingTextPartCount > 1;
  let incomingTextOrdinal = 0;
  let startNewTextBlock = options?.startNewTextBlock === true;
  let startNewReasoningBlock = options?.startNewReasoningBlock === true;

  for (const part of incomingParts) {
    if (part.type === "text") {
      incomingTextOrdinal += 1;
      const matchingStreamPartIndex = findStreamPartIndex(merged, part);
      if (matchingStreamPartIndex >= 0) {
        const existing = merged[matchingStreamPartIndex]!;
        if (existing.type === "text") {
          merged[matchingStreamPartIndex] = {
            ...existing,
            text: mergeTextPartsByContainment(existing.text, part.text),
          };
          continue;
        }
      }
      // assistant 快照一次携带多个 text block（常见于 tool 后总结 + 说明点），磁盘 JSONL
      // 会保留为独立 part，渲染层 buildMergedTextGroups 以 \n\n 拼接。流式 merge 若用
      // mergeTextPartsByContainment 直接拼接，会把末段/列表压成一段（刷新后段落才清晰）。
      const last = merged[merged.length - 1];
      const lastText = last?.type === "text" ? last : undefined;
      const heuristicNew =
        lastText !== undefined
        && shouldStartNewAssistantTextPart(lastText.text, part.text);
      // content_block_start 只在「上一段不是 text」（tool/reasoning 后）或启发式段落边界时另起 part。
      // 若每个 token 前都误发 content_block_start，旧逻辑会一词一个 part，渲染再以 \n\n 拼接成竖排。
      const blockBoundaryNew =
        startNewTextBlock && (lastText === undefined || heuristicNew);
      const multiSnapshotNew =
        multiTextIncomingBatch
        && incomingTextOrdinal > 1
        && (lastText === undefined
          || heuristicNew
          || !isLikelyStreamTextFragment(lastText.text, part.text));
      // 整轮全文快照（Cursor final flush 等）与末条 part 无前缀关系时，containment 会退化成拼接使正文翻倍。
      // 另起 part 交给渲染/content 的整段去重收敛；与末条有前缀关系时 containment 已能正确覆盖，无需另起。
      const fullTextSnapshotNew =
        lastText !== undefined
        && lastText.text.length > 0
        && !part.text.startsWith(lastText.text)
        && !lastText.text.startsWith(part.text)
        && isAssistantFullTextSnapshotOfParts(merged, part.text);
      const keepSeparateTextBlock =
        blockBoundaryNew || multiSnapshotNew || heuristicNew || fullTextSnapshotNew;
      if (startNewTextBlock) startNewTextBlock = false;
      if (keepSeparateTextBlock) {
        merged.push(part);
      } else if (lastText) {
        merged[merged.length - 1] = {
          ...lastText,
          text: mergeTextPartsByContainment(lastText.text, part.text),
        };
      } else {
        merged.push(part);
      }
      continue;
    }

    if (part.type === "tool_use") {
      const existing = merged.find((p) => p.type === "tool_use" && p.id === part.id);
      if (existing && existing.type === "tool_use") {
        const idx = merged.indexOf(existing);
        merged[idx] = mergeToolUseWithUpdate(existing, part);
      } else {
        merged.push(part);
      }
      continue;
    }

    const matchingStreamPartIndex = findStreamPartIndex(merged, part);
    if (matchingStreamPartIndex >= 0) {
      const existing = merged[matchingStreamPartIndex]!;
      if (existing.type === "reasoning") {
        merged[matchingStreamPartIndex] = {
          ...existing,
          text: mergeTextPartsByContainment(existing.text, part.text),
        };
        continue;
      }
    }

    const lastReason = merged[merged.length - 1];
    if (startNewReasoningBlock) {
      startNewReasoningBlock = false;
      // 与 text 分支对称：content_block_start(thinking) 只在上一段不是 reasoning 时另起 part。
      // 若每个 thinking_delta 前都误发 content_block_start，旧逻辑会一词一张「思考:」卡片。
      if (lastReason?.type !== "reasoning") {
        merged.push(part);
        continue;
      }
    }
    if (lastReason?.type === "reasoning") {
      // thinking 全量重发/重放时 incoming 可能以 existing 开头或相等，
      // 直接拼接会致思考翻倍。用 containment 合并避免重复，正常 thinking_delta 增量走拼接。
      merged[merged.length - 1] = {
        ...lastReason,
        text: mergeTextPartsByContainment(lastReason.text, part.text),
      };
    } else {
      merged.push(part);
    }
  }
  return dropReasoningPlaceholderToolParts(merged);
}

function textContentFromParts(parts: MessagePart[]): string {
  return assistantTextJoinedFromParts(parts);
}

function buildAssistantMessage(parts: MessagePart[]): ClaudeMessage {
  return {
    id: Date.now(),
    role: "assistant",
    content: textContentFromParts(parts),
    parts: [...parts],
    timestamp: Date.now(),
  };
}

export function isToolResultUpdatePart(part: MessagePart): part is ToolUsePart {
  if (part.type !== "tool_use") return false;
  return (
    part.status === "completed" ||
    part.status === "error" ||
    Boolean(part.output?.trim()) ||
    Boolean(part.error?.trim())
  );
}

/**
 * result 事件整段文本与末条 assistant 现有 text parts 的权威对齐。
 *
 * result 事件的 `json.result` 是整轮最终文本，delta（text_delta）已增量累积进末条 text part。
 * 直接把 result 整段经 {@link mergeAssistantParts} 拼接会正文翻倍；简单跳过又会丢失 delta 未流的尾巴
 * （长驻会话 complete 后不磁盘重载，尾巴丢失会留存到手动刷新）。
 *
 * 以 result 为权威做前缀对齐：result 是现有 text 拼接的超集时，把「尾巴」作为新 text part 返回
 * （{@link appendAssistantStreamParts} 会把它放到末条末尾--末尾是 tool_use 时新增 text part 在工具后，
 * 对齐磁盘态 [intro, tool_use, 总结]；末尾是 text 时合并，content 仍正确）。完全相同/子集/不连续时
 * 返回空（跳过，依赖 delta 已覆盖或 complete 后磁盘重载）。末条无 text 时原样返回兜底防闪空。
 *
 * 范围说明：existingText 与 resultText 均以段间分隔 "\n\n" 拼接 text parts，对齐渲染与 result 整轮
 * 文本的段间分隔。多 text block（如 [intro, tool_use, 总结]）时仍可前缀对齐：delta 流过 intro + 总结
 * (部分) 时 existingText = "intro\n\n总结(部分)"，resultText = "intro\n\n总结(完整)"，超集命中 ->
 * 回收总结尾巴。仅当 result 与 delta 内容真正分歧（不连续）时才走 disjoint->[] 保守跳过。
 *
 * 缓冲累积（assistantStreamTextByTabRef）与 complete 的 previewRaw 不受影响。
 */
export function reconcileResultFullTextParts(opts: {
  resultParts: MessagePart[];
  existingParts: MessagePart[];
  lastAssistantHasText: boolean;
}): MessagePart[] {
  const { resultParts, existingParts, lastAssistantHasText } = opts;
  // 末条无可见 text：result 早于 delta 到达等，原样注入兜底防闪空
  if (!lastAssistantHasText) {
    return resultParts;
  }
  // text parts 之间用段间分隔 "\n\n" 拼接，对齐 result 整轮文本的段间分隔：流式态 text part
  // 之间隔着 tool_use/reasoning block，渲染与 result 整轮文本均以 \n\n 分段。无分隔拼接会让
  // 多 text block（intro + tool_use + 总结）前缀匹配失败走 disjoint，致总结尾巴丢失
  // （流式缺尾巴、刷新磁盘态有尾巴 -> 实时与刷新不一致）。
  const existingText = assistantTextJoinedFromParts(existingParts);
  const resultText = assistantTextJoinedFromParts(resultParts);
  if (!resultText) {
    return [];
  }
  if (!existingText) {
    return resultParts;
  }
  // result 与现有完全相同：delta 已覆盖，跳过避免翻倍
  if (resultText === existingText) {
    return [];
  }
  // result 是现有超集（delta 流了前缀，result 含尾巴）：返回尾巴，由 mergeAssistantParts 追加到末尾。
  // tail 前导空白是否保留取决于它将落位的 part 类型（mergeAssistantParts 按 existingParts 末条类型判定，
  // 此处 existingParts 与之同源、result 事件前已 sync flush 待应用 delta、ref 已更新，二者末条类型一致）：
  //   - 末条是 text：tail 合并进现有 text part，前导换行是段内分隔，保留；
  //   - 末条是 tool_use/reasoning 等：tail 新增 text part，渲染 join("\n\n") 已加段间分隔，
  //     tail 前导换行多余会致「tool_use 后 \n\n + tail 前导 \n\n」双重换行，裁掉。
  if (resultText.startsWith(existingText)) {
    const tail = resultText.slice(existingText.length);
    if (!tail.trim()) return [];
    const lastExisting = existingParts[existingParts.length - 1];
    const tailText = lastExisting?.type === "text" ? tail : tail.replace(/^\s+/, "");
    return tailText ? [{ type: "text", text: tailText }] : [];
  }
  // 现有已含 result（result 是现有子集，如 delta 流得比 result 更长）：跳过
  if (existingText.startsWith(resultText)) {
    return [];
  }
  // 仅空白/换行差异（Codex delta 曾丢 `\n` 等）：返回 resultParts，由 runtime 带 replaceAllText 纠正格式。
  // 必须放在前缀对齐之后，避免「仅多尾随空白」被误判成全文替换。
  if (sameAssistantTextIgnoringWhitespace(resultText, existingText)) {
    return resultParts;
  }
  // 不连续（result 与 delta 分歧）：保守跳过，依赖 complete 后磁盘重载落盘规范文本
  return [];
}

export function partitionStreamMessageParts(parts: MessagePart[]): {
  toolResults: ToolUsePart[];
  streamParts: MessagePart[];
} {
  const toolResults: ToolUsePart[] = [];
  const streamParts: MessagePart[] = [];
  for (const part of parts) {
    if (isToolResultUpdatePart(part)) {
      toolResults.push(part);
    } else {
      streamParts.push(part);
    }
  }
  return { toolResults, streamParts };
}

function mergeToolUseWithUpdate(part: ToolUsePart, update: ToolUsePart): ToolUsePart {
  const nextInput = mergeToolUseInput(part.input, update.input);
  const nextName = preferToolUseName(part.name, update.name);
  return {
    ...part,
    ...update,
    name: nextName,
    input: nextInput,
    // ACP：locations 有值则整数组替换；更新缺省时保留旧值。
    locations: update.locations !== undefined ? update.locations : part.locations,
  };
}

function isPlaceholderToolName(name: string): boolean {
  const t = name.trim();
  return !t || t.toLowerCase() === "tool" || t.toLowerCase() === "unknown";
}

function preferToolUseName(existing: string, incoming: string): string {
  const next = incoming.trim();
  const prev = existing.trim();
  if (!next || isPlaceholderToolName(next)) {
    return prev || next;
  }
  if (!prev || isPlaceholderToolName(prev)) {
    return next;
  }
  return next;
}

function mergeToolUseInput(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(existing ?? {}) };
  if (!incoming || Object.keys(incoming).length === 0) {
    return base;
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (
      key === "title" &&
      typeof value === "string" &&
      isPlaceholderToolName(value) &&
      typeof base.title === "string" &&
      !isPlaceholderToolName(base.title)
    ) {
      // 保留已有有意义 title，避免 ACP update 缺省填入的 "Tool" 覆盖。
      continue;
    }
    base[key] = value;
  }
  return base;
}

/** 同一批重复 id 沿用原先 find 的首次命中语义。 */
function indexFirstToolUpdates(updates: readonly ToolUsePart[]): Map<string, ToolUsePart> {
  const byId = new Map<string, ToolUsePart>();
  for (const update of updates) {
    if (!byId.has(update.id)) byId.set(update.id, update);
  }
  return byId;
}

/**
 * tool_result 合并结果按「助手消息引用 + 命中的更新 part 引用序列」缓存。
 *
 * 合并是输入的纯函数（只读入参、不原地改消息），因此「同一消息 + 同一批更新引用」必然产出
 * 同一结果，可安全复用对象引用。前缀未变时复用上次合并对象，使
 * {@link foldToolResultUserMessagesIntoAssistant} 对未变更消息保持引用稳定；
 * 列表 tail-patch 以引用判等复用前缀 folded 与行对象，否则每 tick 全量 fold 都要重新克隆
 * 所有历史合并助手并重拼正文，长会话流式时退化成 O(n)/tick。
 */
const mergedToolResultCache = new WeakMap<
  ClaudeMessage,
  { updates: readonly ToolUsePart[]; merged: ClaudeMessage }
>();

function assistantMessageWithMergedToolParts(
  message: ClaudeMessage,
  updates: ReadonlyMap<string, ToolUsePart>,
  matchedIds: Set<string>,
): ClaudeMessage | null {
  if (message.role !== "assistant" || !message.parts?.length) return null;
  // 第一遍只按 parts 顺序收集命中的更新引用（不克隆），用于查缓存 / 建新消息。
  let appliedUpdates: ToolUsePart[] | null = null;
  for (const part of message.parts) {
    if (part.type !== "tool_use") continue;
    const update = updates.get(part.id);
    if (!update) continue;
    (appliedUpdates ??= []).push(update);
  }
  if (!appliedUpdates) return null;
  for (const update of appliedUpdates) matchedIds.add(update.id);
  // 命中缓存：同一助手消息 + 同一批更新引用 → 合并结果必然相同，直接复用对象引用。
  const cached = mergedToolResultCache.get(message);
  if (cached && sameRefSequence(cached.updates, appliedUpdates)) {
    return cached.merged;
  }
  const nextParts: MessagePart[] = [...message.parts];
  for (let i = 0; i < message.parts.length; i += 1) {
    const part = message.parts[i];
    if (part.type !== "tool_use") continue;
    const update = updates.get(part.id);
    if (!update) continue;
    nextParts[i] = mergeToolUseWithUpdate(part, update);
  }
  const merged: ClaudeMessage = {
    ...message,
    parts: nextParts,
    content: assistantTextJoinedFromParts(nextParts),
  };
  mergedToolResultCache.set(message, { updates: appliedUpdates, merged });
  return merged;
}

/** 将 tool_result 更新合并进已有 assistant 消息里对应的 tool_use（按 id）。 */
export function applyToolResultPartsToMessages(
  messages: readonly ClaudeMessage[],
  updates: readonly ToolUsePart[],
): { messages: ClaudeMessage[]; matchedIds: ReadonlySet<string> } {
  if (updates.length === 0) {
    return { messages: [...messages], matchedIds: new Set<string>() };
  }
  const matchedIds = new Set<string>();
  const updatesById = indexFirstToolUpdates(updates);
  const nextMessages = messages.map((message) => {
    return assistantMessageWithMergedToolParts(message, updatesById, matchedIds) ?? message;
  });
  return { messages: nextMessages, matchedIds };
}

/**
 * JSONL 回放：将紧随 assistant tool_use 的纯 tool_result 用户行 fold 进对应 tool_use，
 * 与流式 `applyToolResultPartsToSession` 行为对齐。
 */
export function foldToolResultUserMessagesIntoAssistant(messages: readonly ClaudeMessage[]): ClaudeMessage[] {
  const result: ClaudeMessage[] = [];
  // 仅索引已出现的 assistant，保留乱序结果的孤儿语义。
  // 同 id 可能在多条快照中出现，必须更新全部既有位置，不能只记最后一条。
  const messageIndexesByToolId = new Map<string, Set<number>>();
  for (const msg of messages) {
    if (!isToolOnlyUserMessage(msg)) {
      if (msg.role === "assistant") {
        for (const part of msg.parts ?? []) {
          if (part.type !== "tool_use") continue;
          let indexes = messageIndexesByToolId.get(part.id);
          if (!indexes) {
            indexes = new Set<number>();
            messageIndexesByToolId.set(part.id, indexes);
          }
          indexes.add(result.length);
        }
      }
      result.push(msg);
      continue;
    }
    const updates = msg.parts.filter(
      (part): part is ToolUsePart => part.type === "tool_use" && isToolResultUpdatePart(part),
    );
    if (updates.length === 0) {
      result.push(msg);
      continue;
    }
    const updatesById = indexFirstToolUpdates(updates);
    const affectedMessageIndexes = new Set<number>();
    for (const id of updatesById.keys()) {
      for (const index of messageIndexesByToolId.get(id) ?? []) {
        affectedMessageIndexes.add(index);
      }
    }
    const matchedIds = new Set<string>();
    for (const index of affectedMessageIndexes) {
      const merged = assistantMessageWithMergedToolParts(result[index], updatesById, matchedIds);
      if (merged) result[index] = merged;
    }
    const orphans = updates.filter((update) => !matchedIds.has(update.id));
    if (orphans.length === 0) continue;
    // 孤儿 user 消息：`content` 留空，避免 stdout 表格被下游当成用户正文渲染。
    // 工具结果输出仍存于 `parts[*].output` / `parts[*].error`，由 MessagePartsDisplay
    // 通过 ToolUsePartDisplay 渲染（带 "工具结果" / "失败" 标签）。
    result.push({
      ...msg,
      parts: orphans,
      content: "",
    });
  }
  return result;
}

/**
 * 将连续 assistant 消息合并为一条（对齐流式 `appendAssistantStreamParts`）。
 *
 * Cursor CLI `--stream-partial-output` 会把每个 text delta 落成独立 JSONL `assistant` 行；
 * 若按行各建一条消息，UI 会把一行 Markdown 拆成多个气泡（`**` / 词片断裂）。
 * 累积快照走 containment 去重，增量碎片走拼接。
 * 合并时顺带清掉 Codex reasoning 空占位工具卡；仅占位的助手气泡直接丢弃。
 *
 * 合并组结果按「成员消息引用序列」缓存：前缀组不变时复用上次的合并对象，
 * 使 `fold` 结果对前缀保持引用稳定。流式 tail-patch 以引用判等决定前缀行能否复用，
 * 否则每 tick 都要重建全部前缀合并行并重跑正文拼接。
 */
const coalesceGroupCache = new WeakMap<
  ClaudeMessage,
  { members: readonly ClaudeMessage[]; merged: ClaudeMessage }
>();

function sameRefSequence<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function coalesceConsecutiveAssistantMessages(
  messages: readonly ClaudeMessage[],
): ClaudeMessage[] {
  if (messages.length === 0) return [];
  const out: ClaudeMessage[] = [];
  let groupFirst: ClaudeMessage | null = null;
  let groupMembers: ClaudeMessage[] = [];
  for (const msg of messages) {
    if (msg.role !== "assistant") {
      out.push(msg);
      groupFirst = null;
      groupMembers = [];
      continue;
    }
    const sourceParts = assistantPartsForCoalesce(msg);
    const scrubbedParts = dropReasoningPlaceholderToolParts(sourceParts);
    if (scrubbedParts.length === 0) continue;
    if (groupFirst === null) {
      // 无相邻 assistant 需合并：归一化无操作时保留原消息引用。
      // 流式 tail-patch 以「fold 末条 === 原始末条」判定增量快路径；若此处无条件重建对象，
      // prevFolded 末条恒为新对象，快路径永久失效，退化成每 tick 全量 fold + 全量行重建。
      const scrubbedContent = textContentFromParts(scrubbedParts);
      if (scrubbedParts === sourceParts && scrubbedContent === msg.content) {
        out.push(msg);
      } else {
        out.push({ ...msg, parts: scrubbedParts, content: scrubbedContent });
      }
      groupFirst = msg;
      groupMembers = [msg];
      continue;
    }
    groupMembers.push(msg);
    const cached = coalesceGroupCache.get(groupFirst);
    if (cached && sameRefSequence(cached.members, groupMembers)) {
      out[out.length - 1] = cached.merged;
      continue;
    }
    const mergedParts = mergeAssistantParts(
      assistantPartsForCoalesce(out[out.length - 1]!),
      scrubbedParts,
    );
    if (mergedParts.length === 0) {
      out.pop();
      groupFirst = null;
      groupMembers = [];
      continue;
    }
    let latestCompletedAt = groupMembers[0]!.completedAt ?? groupMembers[0]!.timestamp;
    let latestTurnTiming = groupMembers[0]!.turnTiming;
    for (let i = 1; i < groupMembers.length; i += 1) {
      const member = groupMembers[i]!;
      const memberEnd = member.completedAt ?? member.timestamp;
      if (Number.isFinite(memberEnd) && memberEnd > latestCompletedAt) {
        latestCompletedAt = memberEnd;
      }
      if (member.turnTiming) {
        latestTurnTiming = member.turnTiming;
      }
    }
    const merged: ClaudeMessage = {
      ...groupMembers[0]!,
      parts: mergedParts,
      content: textContentFromParts(mergedParts),
      ...(latestCompletedAt > groupMembers[0]!.timestamp || groupMembers[0]!.completedAt !== undefined
        ? { completedAt: latestCompletedAt }
        : {}),
      ...(latestTurnTiming ? { turnTiming: latestTurnTiming } : {}),
    };
    out[out.length - 1] = merged;
    coalesceGroupCache.set(groupFirst, { members: [...groupMembers], merged });
  }
  return out;
}

/** 合并用 parts：优先 `parts`；仅有 `content` 的老消息回退为单 text part。 */
function assistantPartsForCoalesce(msg: ClaudeMessage): MessagePart[] {
  const parts = msg.parts ?? [];
  if (parts.length > 0) return parts;
  const text = msg.content?.trim() ?? "";
  if (!text) return [];
  return [{ type: "text", text: msg.content }];
}

/** 将 stream-json 中的 tool_result 合并进历史 assistant 消息里对应的 tool_use（按 id）。 */
export function applyToolResultPartsToSession(session: ClaudeSession, parts: MessagePart[]): ClaudeSession {
  const updates = parts.filter(isToolResultUpdatePart);
  if (updates.length === 0) return session;
  const { messages, matchedIds } = applyToolResultPartsToMessages(session.messages, updates);
  if (matchedIds.size === 0) return session;
  return { ...session, messages };
}

export function appendAssistantStreamParts(
  session: ClaudeSession,
  parts: MessagePart[],
  mergeOptions?: MergeAssistantPartsOptions,
): ClaudeSession {
  if (parts.length === 0) return session;
  const lastMsg = session.messages[session.messages.length - 1];
  let nextMessages: ClaudeSession["messages"];
  if (lastMsg?.role === "assistant") {
    const mergedParts = mergeAssistantParts(lastMsg.parts, parts, mergeOptions);
    // 仅占位卡被吃掉、且原消息本就无内容：撤掉空助手气泡，避免闪一帧空行。
    if (mergedParts.length === 0 && (lastMsg.parts?.length ?? 0) === 0) {
      return {
        ...session,
        messages: session.messages.slice(0, -1),
      };
    }
    const merged: ClaudeMessage = {
      ...lastMsg,
      parts: mergedParts,
      content: textContentFromParts(mergedParts),
    };
    const capped = enforceAssistantMessageMemoryLimits(merged, merged.content);
    nextMessages = [...session.messages.slice(0, -1), capped];
  } else {
    const mergedParts = mergeAssistantParts([], parts, mergeOptions);
    if (mergedParts.length === 0) return session;
    const built = buildAssistantMessage(mergedParts);
    const cappedNew = enforceAssistantMessageMemoryLimits(built, built.content);
    nextMessages = [...session.messages, cappedNew];
  }
  return {
    ...session,
    messages: nextMessages,
  };
}
