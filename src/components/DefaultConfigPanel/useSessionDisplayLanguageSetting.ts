import { message } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  findCustomReplyLanguage,
  type CustomReplyLanguage,
} from "../../constants/customReplyLanguages";
import {
  DEFAULT_SESSION_DISPLAY_LANGUAGE,
  isBuiltinSessionDisplayLanguage,
  normalizeSessionDisplayLanguage,
  type SessionDisplayLanguage,
} from "../../constants/sessionDisplayLanguage";
import {
  loadCustomReplyLanguagesFromStore,
  saveCustomReplyLanguagesToStore,
  WISE_CUSTOM_REPLY_LANGUAGES_CHANGED,
} from "../../services/customReplyLanguages";
import {
  loadSessionDisplayLanguageFromStore,
  saveSessionDisplayLanguageToStore,
  WISE_SESSION_DISPLAY_LANGUAGE_CHANGED,
} from "../../services/sessionDisplayLanguage";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 配置中心「回复语言」：会话助手输出语言 + 用户自建语言条目，写入 `app_settings`。
 *
 * 选中值可能是内置值、`auto`，或 `custom:<id>`；条目被删掉后该值自动回落到默认，
 * 不会把会话留在已不存在的语言上。
 */
export function useSessionDisplayLanguageSetting() {
  const [language, setLanguage] = useState<SessionDisplayLanguage>(
    DEFAULT_SESSION_DISPLAY_LANGUAGE,
  );
  const [customLanguages, setCustomLanguages] = useState<CustomReplyLanguage[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [nextLanguage, nextCustomLanguages] = await Promise.all([
        loadSessionDisplayLanguageFromStore(),
        loadCustomReplyLanguagesFromStore(),
      ]);
      setLanguage(nextLanguage);
      setCustomLanguages(nextCustomLanguages);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onLanguageChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ language?: SessionDisplayLanguage }>).detail;
      if (detail?.language) setLanguage(normalizeSessionDisplayLanguage(detail.language));
    };
    const onCustomLanguagesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ languages?: CustomReplyLanguage[] }>).detail;
      if (Array.isArray(detail?.languages)) setCustomLanguages(detail.languages);
    };
    window.addEventListener(
      WISE_SESSION_DISPLAY_LANGUAGE_CHANGED,
      onLanguageChanged as EventListener,
    );
    window.addEventListener(
      WISE_CUSTOM_REPLY_LANGUAGES_CHANGED,
      onCustomLanguagesChanged as EventListener,
    );
    return () => {
      window.removeEventListener(
        WISE_SESSION_DISPLAY_LANGUAGE_CHANGED,
        onLanguageChanged as EventListener,
      );
      window.removeEventListener(
        WISE_CUSTOM_REPLY_LANGUAGES_CHANGED,
        onCustomLanguagesChanged as EventListener,
      );
    };
  }, []);

  /** 内置值 / `auto` 直接用；自定义值必须仍存在，否则回落到默认。 */
  const resolveSelectableLanguage = useCallback(
    (next: SessionDisplayLanguage, languages: readonly CustomReplyLanguage[]) => {
      if (isBuiltinSessionDisplayLanguage(next)) return next;
      return findCustomReplyLanguage(languages, next) ? next : DEFAULT_SESSION_DISPLAY_LANGUAGE;
    },
    [],
  );

  const save = useCallback(
    async (next: SessionDisplayLanguage) => {
      const resolved = resolveSelectableLanguage(next, customLanguages);
      if (resolved === language) return;
      setSaving(true);
      try {
        await saveSessionDisplayLanguageToStore(resolved);
        setLanguage(resolved);
      } catch (err) {
        message.error(`保存失败：${errorText(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [customLanguages, language, resolveSelectableLanguage],
  );

  /**
   * 整表保存自定义语言。`select` 用于「新增后立即选中」；未指定时会检查当前选中值
   * 是否已被删除，删了就随保存一起回落默认。
   */
  const saveCustomLanguages = useCallback(
    async (next: readonly CustomReplyLanguage[], options?: { select?: string }) => {
      setSaving(true);
      try {
        const saved = await saveCustomReplyLanguagesToStore(next);
        setCustomLanguages(saved);
        const target =
          options?.select ??
          (isBuiltinSessionDisplayLanguage(language) ||
          findCustomReplyLanguage(saved, language)
            ? language
            : DEFAULT_SESSION_DISPLAY_LANGUAGE);
        if (target !== language) {
          await saveSessionDisplayLanguageToStore(target);
          setLanguage(target);
        }
      } catch (err) {
        message.error(`保存失败：${errorText(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [language],
  );

  return {
    language,
    customLanguages,
    loading,
    saving,
    refresh,
    save,
    saveCustomLanguages,
  };
}
