/**
 * 会话回复语言：控制助手在会话中的输出语言。
 *
 * - `auto`：不额外指定，沿用各执行引擎 / 助手提示词的默认语言。
 * - `zh-CN` / `en` / `ja`：始终以指定语言回复（代码、命令、路径与引用原文除外）。
 * - `custom:<id>`：用户自建语言条目，措辞见 `constants/customReplyLanguages`。
 */
import { isCustomReplyLanguageValue } from "./customReplyLanguages";

export type BuiltinSessionDisplayLanguage = "auto" | "zh-CN" | "en" | "ja";

/**
 * 内置值之外还允许自定义条目值，因此整体按 string 处理；写成联合类型只为在调用处
 * 保留内置值的字面量提示（`(string & {})` 不会真的收窄成某个具体字符串）。
 */
export type SessionDisplayLanguage = BuiltinSessionDisplayLanguage | (string & {});

export const SESSION_DISPLAY_LANGUAGES = ["auto", "zh-CN", "en", "ja"] as const;

export const DEFAULT_SESSION_DISPLAY_LANGUAGE: SessionDisplayLanguage = "auto";

export const SESSION_DISPLAY_LANGUAGE_LABELS: Record<BuiltinSessionDisplayLanguage, string> = {
  auto: "默认（跟随引擎）",
  "zh-CN": "简体中文",
  en: "English",
  ja: "日本語",
};

export function isBuiltinSessionDisplayLanguage(
  value: unknown,
): value is BuiltinSessionDisplayLanguage {
  return (
    typeof value === "string" && (SESSION_DISPLAY_LANGUAGES as readonly string[]).includes(value)
  );
}

/**
 * 收敛任意脏值：内置值照收，形状合法的自定义值照收（条目是否仍存在由注入侧判断，
 * 这样删除条目前后读到的旧值不会立刻失真），其余一律回退默认。
 */
export function normalizeSessionDisplayLanguage(raw: unknown): SessionDisplayLanguage {
  if (typeof raw !== "string") return DEFAULT_SESSION_DISPLAY_LANGUAGE;
  const trimmed = raw.trim();
  if (isBuiltinSessionDisplayLanguage(trimmed)) return trimmed;
  if (isCustomReplyLanguageValue(trimmed)) return trimmed;
  return DEFAULT_SESSION_DISPLAY_LANGUAGE;
}
