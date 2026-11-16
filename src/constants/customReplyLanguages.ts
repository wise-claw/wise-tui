/**
 * 自定义回复语言：在四个内置选项之外，允许用户自建语言条目。
 *
 * 每条同时保存「展示名」与「注入给模型的语言要求原话」，因此既能覆盖内置列表
 * 没有的语言（한국어、繁體中文、Deutsch…），也能微调措辞。
 *
 * 存储值为 `custom:<id>`，与内置值（`auto` / `zh-CN` / `en` / `ja`）共用同一设置项，
 * 因此旧配置无需迁移；条目被删除后该值退化为「默认」，注入侧自动跳过。
 */

export const CUSTOM_REPLY_LANGUAGE_VALUE_PREFIX = "custom:";

/** 自定义条目上限：设置面板不至于失控，提示词也不会被灌爆。 */
export const MAX_CUSTOM_REPLY_LANGUAGES = 24;

export const MAX_CUSTOM_REPLY_LANGUAGE_LABEL_LENGTH = 24;

export const MAX_CUSTOM_REPLY_LANGUAGE_INSTRUCTION_LENGTH = 200;

export interface CustomReplyLanguage {
  /** 稳定 id（不含 `custom:` 前缀）；改展示名不会改变它。 */
  id: string;
  /** 下拉里显示的展示名。 */
  label: string;
  /** 注入提示词的语言要求，建议用目标语言书写。 */
  instruction: string;
}

/** id 主体：小写字母 / 数字 / 短横线 / 下划线，首字符必须是字母或数字。 */
const CUSTOM_REPLY_LANGUAGE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function customReplyLanguageValue(id: string): string {
  return `${CUSTOM_REPLY_LANGUAGE_VALUE_PREFIX}${id}`;
}

/** 从 `custom:<id>` 值中取出 id；不是自定义值（或形状非法）时返回 null。 */
export function parseCustomReplyLanguageId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(CUSTOM_REPLY_LANGUAGE_VALUE_PREFIX)) return null;
  const id = trimmed.slice(CUSTOM_REPLY_LANGUAGE_VALUE_PREFIX.length);
  return CUSTOM_REPLY_LANGUAGE_ID_PATTERN.test(id) ? id : null;
}

export function isCustomReplyLanguageValue(value: unknown): value is string {
  return parseCustomReplyLanguageId(value) !== null;
}

/** 由展示名生成稳定 id；非 ASCII 展示名（中文 / 韩文）回退为 `lang`、`lang-2`… */
export function makeCustomReplyLanguageId(
  label: string,
  taken: readonly string[] = [],
): string {
  const ascii = label
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const base = ascii || "lang";
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** 未填写语言要求时的默认措辞；用户可在设置面板改写。 */
export function buildDefaultCustomReplyLanguageInstruction(label: string): string {
  return `始终使用${label.trim()}回复。`;
}

/** 把 `app_settings` 里的任意 JSON 收敛为合法条目列表；脏条目静默丢弃。 */
export function normalizeCustomReplyLanguages(raw: unknown): CustomReplyLanguage[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomReplyLanguage[] = [];
  const usedIds: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const label =
      typeof record.label === "string"
        ? record.label.trim().slice(0, MAX_CUSTOM_REPLY_LANGUAGE_LABEL_LENGTH)
        : "";
    if (!label) continue;
    const instruction =
      typeof record.instruction === "string" && record.instruction.trim()
        ? record.instruction.trim().slice(0, MAX_CUSTOM_REPLY_LANGUAGE_INSTRUCTION_LENGTH)
        : buildDefaultCustomReplyLanguageInstruction(label);
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    const id =
      CUSTOM_REPLY_LANGUAGE_ID_PATTERN.test(rawId) && !usedIds.includes(rawId)
        ? rawId
        : makeCustomReplyLanguageId(label, usedIds);
    if (usedIds.includes(id)) continue;
    usedIds.push(id);
    out.push({ id, label, instruction });
    if (out.length >= MAX_CUSTOM_REPLY_LANGUAGES) break;
  }
  return out;
}

/** 按存储值（`custom:<id>`）找条目；找不到返回 null。 */
export function findCustomReplyLanguage(
  languages: readonly CustomReplyLanguage[],
  value: unknown,
): CustomReplyLanguage | null {
  const id = parseCustomReplyLanguageId(value);
  if (!id) return null;
  return languages.find((item) => item.id === id) ?? null;
}
