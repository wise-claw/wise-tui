import {
  buildDefaultCustomReplyLanguageInstruction,
  customReplyLanguageValue,
  makeCustomReplyLanguageId,
  type CustomReplyLanguage,
} from "../../constants/customReplyLanguages";

/** 编辑中的一行；`key` 只服务于 React 列表，`isNew` 决定保存时是否要生成 id。 */
export interface CustomReplyLanguageDraft extends CustomReplyLanguage {
  key: string;
  isNew: boolean;
}

export type CustomReplyLanguagePayload =
  | {
      ok: true;
      next: CustomReplyLanguage[];
      /** 本次新增的条目值：交给调用方「新增后立即选中」。 */
      select?: string;
    }
  | { ok: false; reason: "missing-label" };

export function toCustomReplyLanguageDrafts(
  languages: readonly CustomReplyLanguage[],
): CustomReplyLanguageDraft[] {
  return languages.map((language) => ({ ...language, key: language.id, isNew: false }));
}

export function blankCustomReplyLanguageDraft(key: string): CustomReplyLanguageDraft {
  return { id: "", label: "", instruction: "", key, isNew: true };
}

/**
 * 把草稿收敛成可持久化的条目：
 * - 整行空白视为「加了又没填」，静默丢弃；
 * - 已有条目沿用原 id（改写展示名不会换 id），新条目按展示名生成不冲突的 id；
 * - 语言要求留空时用默认措辞填充。
 */
export function buildCustomReplyLanguagePayload(
  drafts: readonly CustomReplyLanguageDraft[],
  existing: readonly CustomReplyLanguage[],
): CustomReplyLanguagePayload {
  const filled = drafts.filter((draft) => draft.label.trim() || draft.instruction.trim());
  if (filled.some((draft) => !draft.label.trim())) return { ok: false, reason: "missing-label" };

  const existingIds = new Set(existing.map((language) => language.id));
  const takenIds = [...existingIds];
  const next = filled.map((draft) => {
    const label = draft.label.trim();
    const id = draft.isNew ? makeCustomReplyLanguageId(label, takenIds) : draft.id;
    takenIds.push(id);
    return {
      id,
      label,
      instruction:
        draft.instruction.trim() || buildDefaultCustomReplyLanguageInstruction(label),
    };
  });
  const created = next.find((item) => !existingIds.has(item.id));
  return {
    ok: true,
    next,
    ...(created ? { select: customReplyLanguageValue(created.id) } : {}),
  };
}
