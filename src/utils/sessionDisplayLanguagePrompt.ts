import { findCustomReplyLanguage, type CustomReplyLanguage } from "../constants/customReplyLanguages";
import {
  isBuiltinSessionDisplayLanguage,
  normalizeSessionDisplayLanguage,
  SESSION_DISPLAY_LANGUAGE_LABELS,
  type BuiltinSessionDisplayLanguage,
} from "../constants/sessionDisplayLanguage";
import { getCachedCustomReplyLanguages } from "../services/customReplyLanguages";

/** 代码 / 命令 / 标识符等不应被语言要求翻译的部分。 */
const NO_TRANSLATE_CLAUSE =
  "- 代码、命令、路径、标识符与引用原文保持原样，不要翻译。";

export const SESSION_DISPLAY_LANGUAGE_PROMPT_PREFIX = "【会话回复语言要求】\n";

const REPLY_LANGUAGE_INSTRUCTION: Record<
  Exclude<BuiltinSessionDisplayLanguage, "auto">,
  string
> = {
  "zh-CN":
    "所有面向用户的输出（含最终回复与调用工具前的过程说明）均使用简体中文，勿夹杂英文过渡语。",
  en: "Write all user-facing output (final replies and pre-tool progress notes) in English.",
  ja: "最終回答およびツール実行前の過程説明を含め、ユーザー向け出力はすべて日本語で記述してください。",
};

export interface ResolvedReplyLanguage {
  /** 展示名（内置语言的中文名 / 自定义条目的名字），用于调试与提示。 */
  label: string;
  /** 注入提示词的语言要求原话。 */
  instruction: string;
}

/**
 * 解析当前生效的语言要求。
 *
 * `auto`、脏值、以及「自定义条目已被删除」都返回 null —— 与「不注入」等价，
 * 不会因为残留设置把会话锁在某个已不存在的语言上。
 */
export function resolveReplyLanguageInstruction(
  raw: unknown,
  customLanguages: readonly CustomReplyLanguage[] = getCachedCustomReplyLanguages(),
): ResolvedReplyLanguage | null {
  const language = normalizeSessionDisplayLanguage(raw);
  if (isBuiltinSessionDisplayLanguage(language)) {
    if (language === "auto") return null;
    return {
      label: SESSION_DISPLAY_LANGUAGE_LABELS[language],
      instruction: REPLY_LANGUAGE_INSTRUCTION[language],
    };
  }
  const custom = findCustomReplyLanguage(customLanguages, language);
  return custom ? { label: custom.label, instruction: custom.instruction } : null;
}

/**
 * Claude `--append-system-prompt` 使用的语言块。
 * 「跟随引擎」或自定义条目缺失时返回空串，不注入任何内容。
 */
export function buildSessionDisplayLanguageSystemPromptBlock(
  raw: unknown,
  customLanguages?: readonly CustomReplyLanguage[],
): string {
  const resolved = resolveReplyLanguageInstruction(raw, customLanguages);
  if (!resolved) return "";
  return ["## 会话回复语言", `- ${resolved.instruction}`, NO_TRANSLATE_CLAUSE].join("\n");
}

/**
 * 不支持追加 system prompt 的引擎（Codex / Cursor / OpenCode / DeepSeek / Qoder）：
 * 把语言要求作为本轮前缀并入用户消息；不需要注入时原样返回。
 */
export function applySessionDisplayLanguageToPrompt(raw: unknown, prompt: string): string {
  const block = buildSessionDisplayLanguageSystemPromptBlock(raw);
  if (!block) return prompt;
  return `${SESSION_DISPLAY_LANGUAGE_PROMPT_PREFIX}${block}\n\n${prompt}`;
}
