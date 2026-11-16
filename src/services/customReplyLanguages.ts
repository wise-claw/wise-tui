import {
  normalizeCustomReplyLanguages,
  type CustomReplyLanguage,
} from "../constants/customReplyLanguages";
import { getAppSetting, setAppSetting } from "./appSettingsStore";

/** `app_settings` 键：用户自建的回复语言条目（JSON 数组）。 */
export const WISE_CUSTOM_REPLY_LANGUAGES_KEY = "wise.customReplyLanguages.v1";

/** 保存后广播，供已挂载的设置面板与下拉同步。 */
export const WISE_CUSTOM_REPLY_LANGUAGES_CHANGED = "wise:custom-reply-languages-changed";

let cachedLanguages: CustomReplyLanguage[] = [];

/** 启动期 hydrate 只需一次；保存时原地刷新，避免每轮对话都走 IPC。 */
let hydrationPromise: Promise<CustomReplyLanguage[]> | null = null;

/** 同步读取当前自定义语言（未 hydrate 时为空列表）。 */
export function getCachedCustomReplyLanguages(): readonly CustomReplyLanguage[] {
  return cachedLanguages;
}

function applyLanguages(next: CustomReplyLanguage[]): CustomReplyLanguage[] {
  cachedLanguages = next;
  hydrationPromise = Promise.resolve(next);
  return next;
}

function dispatchCustomReplyLanguagesChanged(next: CustomReplyLanguage[]): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(WISE_CUSTOM_REPLY_LANGUAGES_CHANGED, { detail: { languages: next } }),
  );
}

/** 存储值可能是脏 JSON，也不保证是数组；解析失败按空列表处理。 */
function parseStoredLanguages(raw: string | null): CustomReplyLanguage[] {
  if (!raw) return [];
  try {
    return normalizeCustomReplyLanguages(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 从 `app_settings` 读取自定义语言；脏值收敛后写入内存缓存。 */
export async function loadCustomReplyLanguagesFromStore(): Promise<CustomReplyLanguage[]> {
  try {
    const raw = await getAppSetting(WISE_CUSTOM_REPLY_LANGUAGES_KEY);
    return applyLanguages(parseStoredLanguages(raw));
  } catch {
    return cachedLanguages;
  }
}

/** 启动 / 首次对话前 hydrate，后续 `getCachedCustomReplyLanguages` 即为最新值。 */
export function ensureCustomReplyLanguagesLoaded(): Promise<CustomReplyLanguage[]> {
  hydrationPromise ??= loadCustomReplyLanguagesFromStore();
  return hydrationPromise;
}

export async function saveCustomReplyLanguagesToStore(
  languages: readonly CustomReplyLanguage[],
): Promise<CustomReplyLanguage[]> {
  const normalized = normalizeCustomReplyLanguages([...languages]);
  await setAppSetting(WISE_CUSTOM_REPLY_LANGUAGES_KEY, JSON.stringify(normalized));
  applyLanguages(normalized);
  dispatchCustomReplyLanguagesChanged(normalized);
  return normalized;
}

/** 仅测试使用：清空内存缓存，模拟冷启动。 */
export function resetCustomReplyLanguagesCacheForTests(): void {
  cachedLanguages = [];
  hydrationPromise = null;
}
