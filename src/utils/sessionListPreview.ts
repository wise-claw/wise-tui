import type { ClaudeMessage, ClaudeSession } from "../types";
import {
  isDisplayNoiseUserMessageText,
  userMessagePlainTextForDisplay,
} from "./claudeChatMessageDisplay";
import {
  CODE_REVIEW_PROMPT_SIGNATURE,
  CODE_REVIEW_SESSION_LABEL,
} from "./codeReviewPromptSession";
import { extractImportantUserInputForDisplay } from "./userMessageImportantInput";

const CJK_CHAR_RE = /[\u3400-\u9fff]/;

const LOW_INFO_PREVIEW_EXACT = new Set([
  "你好",
  "您好",
  "在吗",
  "在么",
  "嗨",
  "哈喽",
  "继续",
  "好的",
  "好",
  "行",
  "可以",
  "收到",
  "明白",
  "知道了",
  "谢谢",
  "感谢",
  "嗯",
  "嗯嗯",
  "哦",
  "测试",
  "试试",
  "重试",
  "再来一次",
  "重新生成",
  "开始",
  "执行",
  "hi",
  "hello",
  "hey",
  "ok",
  "okay",
  "yes",
  "no",
  "continue",
  "go on",
  "thanks",
  "thank you",
  "test",
  "retry",
  "start",
]);

const SECTION_LABEL_ONLY_RE =
  /^(?:背景|上下文|前提|现状|需求|目标|任务|问题|问题描述|说明|详情|内容|如下|以下是|内容如下|具体如下)[：:]?$/;

const LEADING_SECTION_LABEL_RE =
  /^(?:任务|目标|需求|主题|标题|问题|问题描述|核心需求)[：:]\s*(.+)$/;

const PURE_NOISE_LINE_RE =
  /^(?:[-=_*~#]{3,}|[\[{]"?[A-Za-z0-9_.-]+"?\s*:|at\s+\S+\(|\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}|\[?(?:INFO|WARN|ERROR|DEBUG|TRACE)\]?[:\s]|Traceback \(most recent call last\)|Caused by:)/;

const LEADING_ZH_FILLER_RE =
  /^(?:麻烦(?:你)?(?:帮我|帮忙)?|请(?:你)?(?:帮我|帮忙|协助我|给我)?|请问(?:一下)?|能不能(?:帮我)?|可以(?:帮我)?|能否(?:帮我)?|我想让你|帮我|帮忙|协助我)\s*/;

const LEADING_EN_FILLER_RE =
  /^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:help\s+me\s+)?(?:please\s+)?/i;

const TRAILING_DATA_INTRODUCER_RE =
  /[，,；;：:]\s*(?:(?:并|再|然后)?(?:将|把)(?:下述|以下|下面|如下|下列|这些|这段|上述)|(?:内容|具体|详情|信息|数据|日志|报错|代码|要求|规则|步骤|清单|列表)?(?:如下|如下所示|见下|见下方|如下方|如下面)|(?:以下是|下面是|下述是|附带|附上)|(?:as\s+follows|see\s+below|here\s+(?:is|are)|for\s+example)\b)/i;

const SENTENCE_BOUNDARY_RE = /(?:[。！；!?]|？|\.(?=\s|$)|;(?=\s|$))/;

function messagesHaveDisplayUser(messages: readonly ClaudeMessage[]): boolean {
  return messages.some((msg) => {
    if (msg.role !== "user") return false;
    const text = userMessagePlainTextForDisplay(msg).trim();
    return Boolean(text) && !isDisplayNoiseUserMessageText(text);
  });
}

/** 尾部截断后的助手正文常以标点/markdown 中段开头，不宜当侧栏标题。 */
function looksLikeMidTruncatedPreview(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return true;
  return /^[)\]}、，。；：,.!?\-*#|>]/.test(trimmed);
}

/** 侧栏短标题：去掉常见 markdown 标记，避免 `**系统能力**` 原样上屏。 */
function normalizeListPreviewText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s+/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/^\s{0,3}\d+[.)]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasMeaningfulCoreLength(text: string): boolean {
  const compact = text.trim();
  if (!compact) return false;
  return CJK_CHAR_RE.test(compact) ? compact.length >= 6 : compact.length >= 12;
}

function isLowInformationPreviewText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^\/[A-Za-z0-9:_-]+$/.test(trimmed)) return true;
  const normalized = trimmed
    .replace(/[，,。！？!?、；;：:~～.\s]+/g, "")
    .toLowerCase();
  if (!normalized) return true;
  if (/^\d+$/.test(normalized)) return true;
  return LOW_INFO_PREVIEW_EXACT.has(normalized);
}

function cleanSinglePreviewLine(line: string): string {
  let cleaned = normalizeListPreviewText(line);
  if (!cleaned) return "";

  const withoutMentions = cleaned
    .replace(/(?:^|\s)@(?:\/|~\/|[A-Za-z]:[\\/]|[A-Za-z0-9._-]+\/)[^\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (withoutMentions) {
    cleaned = withoutMentions;
  }

  const withoutUrls = cleaned
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (withoutUrls) {
    cleaned = withoutUrls;
  }

  return cleaned;
}

function stripLeadingCommandAndFiller(line: string): string {
  let out = line.trim();
  if (!out) return "";

  const slashMatch = out.match(/^\/[A-Za-z0-9:_-]+\s+(.+)$/);
  if (slashMatch?.[1]?.trim()) {
    out = slashMatch[1].trim();
  }

  const labelMatch = out.match(LEADING_SECTION_LABEL_RE);
  if (labelMatch?.[1]?.trim()) {
    out = labelMatch[1].trim();
  }

  if (CJK_CHAR_RE.test(out)) {
    const stripped = out.replace(LEADING_ZH_FILLER_RE, "").trim();
    if (stripped.length >= 4 && !/^[，,。！？!?：:；;]/.test(stripped)) {
      out = stripped;
    }
  } else {
    const stripped = out.replace(LEADING_EN_FILLER_RE, "").trim();
    if (stripped.length >= 8 && !/^[,.;:!?]/.test(stripped)) {
      out = stripped;
    }
  }

  return out;
}

function distillCoreClause(line: string): string {
  let out = stripLeadingCommandAndFiller(line);
  if (!out) return "";

  const introducerMatch = out.match(TRAILING_DATA_INTRODUCER_RE);
  if (introducerMatch && typeof introducerMatch.index === "number") {
    const before = out.slice(0, introducerMatch.index).trim();
    if (hasMeaningfulCoreLength(before)) {
      out = before;
    }
  }

  const sentenceMatch = out.match(SENTENCE_BOUNDARY_RE);
  if (sentenceMatch && typeof sentenceMatch.index === "number") {
    const punct = sentenceMatch[0]!;
    const end = sentenceMatch.index + (punct === "？" || punct === "?" ? 1 : 0);
    const firstSentence = out.slice(0, end).trim();
    if (hasMeaningfulCoreLength(firstSentence)) {
      out = firstSentence;
    }
  }

  return out.replace(/[，,；;：:。.!！]+$/, "").trim();
}

/** 从用户输入正文提取核心意图描述（本地纯规则，不触发额外模型会话）。 */
export function extractCoreSessionDescription(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("# 全局智能体任务：")) {
    const reqBody = trimmed.match(/(?:^|\n)## 需求：[^\n]*\n+([\s\S]*?)(?:\n+## 任务规格\n|$)/)?.[1]?.trim();
    if (reqBody) {
      const fromReq = extractCoreSessionDescription(reqBody);
      if (fromReq) return fromReq;
    }
    const headerTitle = trimmed.split("\n", 1)[0]!.replace(/^# 全局智能体任务：/, "").trim();
    if (headerTitle) return distillCoreClause(headerTitle) || headerTitle;
  }

  const taskPromptMatch = trimmed.match(/^请执行以下任务[：:]\s*([^\n]+)/);
  if (taskPromptMatch?.[1]?.trim()) {
    return distillCoreClause(taskPromptMatch[1].trim()) || taskPromptMatch[1].trim();
  }

  const withoutCodeBlocks = trimmed.replace(/```[\s\S]*?(?:```|$)/g, "\n");
  const lines = withoutCodeBlocks.split(/\r?\n/);

  let fallbackLine = "";
  for (const rawLine of lines) {
    const cleaned = cleanSinglePreviewLine(rawLine);
    if (!cleaned) continue;
    if (!fallbackLine) fallbackLine = cleaned;
    if (SECTION_LABEL_ONLY_RE.test(cleaned)) continue;
    if (PURE_NOISE_LINE_RE.test(cleaned)) continue;
    const distilled = distillCoreClause(cleaned);
    if (distilled) return distilled;
  }

  if (fallbackLine) {
    return distillCoreClause(fallbackLine) || fallbackLine;
  }

  const firstRawLine = trimmed
    .split(/\r?\n/)
    .map((line) => cleanSinglePreviewLine(line.replace(/^```[a-zA-Z0-9_-]*\s*/, "")))
    .find(Boolean);
  return firstRawLine ? distillCoreClause(firstRawLine) || firstRawLine : "";
}

/** 列表标题用用户真正输入：去掉附图路径、注入块，并提取核心意图描述。 */
function normalizeUserPreviewText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(CODE_REVIEW_PROMPT_SIGNATURE)) return CODE_REVIEW_SESSION_LABEL;
  const display = extractImportantUserInputForDisplay(trimmed);
  const compact = display.compactText.trim();
  if (compact) return extractCoreSessionDescription(compact) || compact;
  if (display.attachmentPaths.length > 0) return "附图";
  return "";
}

/** 从内存消息推导侧栏/列表短标题（优先首条有实质内容的用户核心描述）。 */
export function deriveSessionListPreviewFromMessages(
  messages: readonly ClaudeMessage[],
): string {
  let firstFallback = "";
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;
    const raw = userMessagePlainTextForDisplay(msg).trim();
    if (!raw || isDisplayNoiseUserMessageText(raw)) continue;
    const text = normalizeUserPreviewText(raw);
    if (!text) continue;
    if (!firstFallback) firstFallback = text;
    if (!isLowInformationPreviewText(text)) {
      return text;
    }
  }
  if (firstFallback) return firstFallback;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const text = normalizeListPreviewText(msg.content ?? "");
    if (!text || looksLikeMidTruncatedPreview(text)) continue;
    return distillCoreClause(text) || text;
  }
  return "";
}

/**
 * 侧栏标题源：优先用户真正发出的核心描述（去掉附图路径 / 注入块 / 寒暄与粘帖引导语）。
 * 服务端 threadName 是摘要，只在没有用户气泡时作兜底。
 */
export function resolveSessionListPreviewSource(
  session: Pick<ClaudeSession, "messages" | "diskPreview" | "threadName">,
): string {
  const hasUser = messagesHaveDisplayUser(session.messages);
  if (hasUser) {
    const derived = deriveSessionListPreviewFromMessages(session.messages);
    if (derived) return derived;
  }
  const diskPreview = session.diskPreview?.trim() ?? "";
  if (diskPreview) {
    const preview = normalizeUserPreviewText(diskPreview);
    if (preview) return preview;
  }
  const threadName = session.threadName?.trim() ?? "";
  if (threadName) return threadName;
  return deriveSessionListPreviewFromMessages(session.messages);
}

/** 尾部窗口里仍像用户原话的标题可以留下；常量碎片、标点起头的中段不行。 */
function looksLikeRecoverableListTitle(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || looksLikeMidTruncatedPreview(trimmed)) return false;
  if (/^[A-Z0-9_]+[,:]/.test(trimmed) && !/[\u4e00-\u9fff]/.test(trimmed)) return false;
  return true;
}

/** 丢弃/截断 messages 前：若尚无 diskPreview，用当前消息锁住列表标题。 */
export function retainSessionListPreviewOnMessageDrop(
  session: Pick<ClaudeSession, "messages" | "diskPreview" | "diskTranscriptPartial">,
): string | undefined {
  const existing = session.diskPreview?.trim();
  if (existing) return session.diskPreview;
  const derived = deriveSessionListPreviewFromMessages(session.messages);
  if (!derived) return session.diskPreview;
  // 尾部窗口不一定含会话开头。能读成标题的用户原话仍要留下，否则侧栏会全部变成「新会话」。
  if (session.diskTranscriptPartial && !looksLikeRecoverableListTitle(derived)) {
    return session.diskPreview;
  }
  return derived;
}
