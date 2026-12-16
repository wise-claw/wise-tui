import type { Content } from "@douyinfe/semi-ui/lib/es/aiChatInput/interface";
import type { Prompt } from "../../types";
import { serializePromptPartsToClaudeString } from "../../utils/serializeClaudePrompt";
import type { ComposerTrigger, TriggerInfo } from "./slash-trigger";

export function contentsToPlain(contents: Content[]): string {
  let out = "";
  for (const c of contents) {
    if (c.type === "text") {
      const text = (c as unknown as { text?: string }).text;
      if (typeof text === "string") out += text;
    }
  }
  return out;
}

/** Semi/Tiptap 零宽字符；读写 plain 时统一剥离，避免与 React 状态不一致触发 setContent 回写。 */
export function normalizeComposerEditorPlain(plain: string): string {
  // 打字常态无零宽字符：includes 守卫避免每键 O(n) 全串拷贝（replace 会无条件复制整串）。
  if (!plain.includes("\u200B") && !plain.includes("\uFEFF")) return plain;
  return plain.replace(/[\u200B\uFEFF]/g, "");
}

/** 将 composer Prompt 转为与 Tiptap 对齐的纯文本（不 trimEnd，避免多行/行尾换行与编辑器不一致）。 */
export function promptToDisplayPlain(prompt: Prompt): string {
  return normalizeComposerEditorPlain(
    serializePromptPartsToClaudeString(prompt, { trimEnd: false }),
  );
}

export function singleTextPrompt(plain: string): Prompt {
  const t = plain;
  return [{ type: "text", text: t, start: 0, end: t.length }];
}

interface SlashTriggerMatch {
  query: string;
  slashIndexOnLine: number;
}

/** 行内 `/` 触发：当前行仅一个「非 @ 提及内」的 `/`（排除 URL/path），query 可含空格以支持 `/plugin install`。 */
function matchInlineSlashTrigger(currentLine: string): SlashTriggerMatch | null {
  // @ 提及内的路径分隔符（如 `@src/App.tsx`）不算 slash 命令。
  let inAtMention = false;
  let slashIndexOnLine = -1;
  let slashCount = 0;
  for (let i = 0; i < currentLine.length; i += 1) {
    const ch = currentLine[i]!;
    if (ch === "@" || ch === "＠") {
      inAtMention = true;
      continue;
    }
    if (inAtMention) {
      if (ch === " " || ch === "\t") inAtMention = false;
      continue;
    }
    if (ch === "/") {
      slashCount += 1;
      if (slashIndexOnLine < 0) slashIndexOnLine = i;
    }
  }
  if (slashCount !== 1 || slashIndexOnLine < 0) return null;

  if (slashIndexOnLine > 0 && currentLine[slashIndexOnLine - 1] === ":") return null;

  return {
    query: currentLine.slice(slashIndexOnLine + 1),
    slashIndexOnLine,
  };
}

/** 行内 `@` 触发：光标前当前行以 `@query` 结尾即可（不要求行首）。 */
function matchInlineAtTrigger(currentLine: string): RegExpMatchArray | null {
  return currentLine.match(/@(\S*)$/);
}

export function detectAtSlashTrigger(
  plain: string,
  cursor: number,
): ComposerTrigger | null {
  const text = plain.includes("\u200B") ? plain.replace(/\u200B/g, "") : plain;
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const lineStart = text.lastIndexOf("\n", safeCursor - 1) + 1;
  const currentLine = text.substring(lineStart, safeCursor);

  const atMatch = currentLine.includes("@") && matchInlineAtTrigger(currentLine);
  if (atMatch) {
    const tokenLen = atMatch[0].length;
    return {
      mode: "at",
      query: atMatch[1] ?? "",
      triggerStart: lineStart + currentLine.length - tokenLen,
    };
  }

  if (!currentLine.includes("/")) return null;
  const slashMatch = matchInlineSlashTrigger(currentLine);
  if (slashMatch) {
    return {
      mode: "slash",
      query: slashMatch.query,
      triggerStart: lineStart + slashMatch.slashIndexOnLine,
    };
  }

  return null;
}

/**
 * 文本粘贴后抑制 @ / 指令触发的短窗口（ms）。
 * 粘贴是大段整块插入，内容里的邮箱（user@x.com）、路径、单斜杠除法（a / b）等
 * 不应误开指令/文件搜索面板；而 Tiptap 对粘贴可能触发多次 onContentChange，
 * 用固定时间窗口而非单次布尔能覆盖整串回调。
 */
export const PASTE_TRIGGER_SUPPRESS_MS = 200;

/** 是否处于「粘贴后短窗口」：窗口内忽略光标前的 @ / 触发。 */
export function isAtSlashTriggerSuppressedByPaste(
  suppressUntil: number,
  now: number,
): boolean {
  return suppressUntil > 0 && now < suppressUntil;
}

export function reportAtSlashTriggerFromPlain(
  plain: string,
  cursor: number,
  onTriggerChange: ((t: TriggerInfo) => void) | undefined,
  rect: DOMRect | null,
) {
  if (!onTriggerChange) return;
  const detected = detectAtSlashTrigger(plain, cursor);
  if (detected) {
    onTriggerChange({ mode: detected.mode, query: detected.query, rect });
  } else {
    onTriggerChange({ mode: null, query: "", rect: null });
  }
}

export function removeAtTriggerFromPlain(
  plain: string,
  cursor: number,
  query: string,
): { plain: string; cursor: number } {
  const token = `@${query}`;
  const end = Math.max(0, Math.min(cursor, plain.length));
  const start = end - token.length;
  if (start >= 0 && plain.slice(start, end) === token) {
    return { plain: plain.slice(0, start) + plain.slice(end), cursor: start };
  }
  const fb = plain.lastIndexOf(token);
  if (fb >= 0) {
    return { plain: plain.slice(0, fb) + plain.slice(fb + token.length), cursor: fb };
  }
  return { plain, cursor: end };
}

export function insertPlainAt(plain: string, cursor: number, insertion: string): { plain: string; cursor: number } {
  const c = Math.max(0, Math.min(cursor, plain.length));
  const next = plain.slice(0, c) + insertion + plain.slice(c);
  return { plain: next, cursor: c + insertion.length };
}

/**
 * @ 补全或拖入文件引用插入后：保证提及与后续输入之间至少有一个空格。
 * - 已在末尾且最后字符非空白 → 追加一个空格（避免富文本编辑器吞掉尾随空格）
 * - 光标在中间且前后都是非空白 → 在光标处插入一个空格
 */
export function ensureSpaceAfterAtInsert(plain: string, cursor: number): { plain: string; cursor: number } {
  const c = Math.max(0, Math.min(cursor, plain.length));
  if (c < plain.length) {
    const nextCh = plain[c]!;
    if (/\S/.test(nextCh)) {
      const prevCh = c > 0 ? plain[c - 1]! : "";
      if (prevCh && /\S/.test(prevCh)) {
        return insertPlainAt(plain, c, " ");
      }
    }
    return { plain, cursor: c };
  }
  if (plain.length > 0) {
    const last = plain[plain.length - 1]!;
    if (/\S/.test(last)) {
      const p = `${plain} `;
      return { plain: p, cursor: p.length };
    }
  }
  return { plain, cursor: c };
}

/**
 * 把若干仓库相对路径拼成一次插入块（含与前后文隔离的空格）。
 * 用于文件树拖入 / 附件：避免逐次 setContent，并保证提及后有空格以免误开 @ 文件搜索面板。
 */
export function buildComposerAtPathMentionsInsertion(
  plain: string,
  cursor: number,
  relativePaths: readonly string[],
): { insertion: string; nextPlain: string; nextCursor: number } | null {
  const tokens: string[] = [];
  for (const raw of relativePaths) {
    const t = raw.trim();
    if (t) tokens.push(`@${t}`);
  }
  if (tokens.length === 0) return null;

  const c = Math.max(0, Math.min(cursor, plain.length));
  let insertion = tokens.join(" ");
  if (c > 0 && /\S/.test(plain[c - 1]!) && !/^\s/.test(insertion)) {
    insertion = ` ${insertion}`;
  }

  let next = insertPlainAt(plain, c, insertion);
  next = ensureSpaceAfterAtInsert(next.plain, next.cursor);
  const insertedLen = next.plain.length - plain.length;
  if (insertedLen <= 0) return null;

  return {
    insertion: next.plain.slice(c, c + insertedLen),
    nextPlain: next.plain,
    nextCursor: next.cursor,
  };
}

export function replaceSlashCommandLine(
  plain: string,
  cursor: number,
  commandLabel: string,
): { plain: string; cursor: number } {
  const before = plain.slice(0, Math.min(cursor, plain.length));
  const lineStart = before.lastIndexOf("\n") + 1;
  const lineText = before.slice(lineStart);
  const m = matchInlineSlashTrigger(lineText);
  if (!m) return { plain, cursor: Math.min(cursor, plain.length) };

  const slashStart = lineStart + m.slashIndexOnLine;
  const insertion = `/${commandLabel} `;
  const next = plain.slice(0, slashStart) + insertion + plain.slice(before.length);
  return { plain: next, cursor: slashStart + insertion.length };
}
