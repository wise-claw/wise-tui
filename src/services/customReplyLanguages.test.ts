import { beforeEach, describe, expect, mock, test } from "bun:test";

const getAppSetting = mock(async (_key?: string) => null as string | null);
const setAppSetting = mock(async (_key?: string, _value?: string) => undefined);

mock.module("./appSettingsStore", () => ({
  getAppSetting,
  setAppSetting,
}));

import {
  ensureCustomReplyLanguagesLoaded,
  getCachedCustomReplyLanguages,
  loadCustomReplyLanguagesFromStore,
  resetCustomReplyLanguagesCacheForTests,
  saveCustomReplyLanguagesToStore,
  WISE_CUSTOM_REPLY_LANGUAGES_CHANGED,
  WISE_CUSTOM_REPLY_LANGUAGES_KEY,
} from "./customReplyLanguages";

function installWindowStub(): { dispatched: Array<{ type: string; detail: unknown }> } {
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  Object.defineProperty(globalThis, "window", {
    value: {
      dispatchEvent: (event: Event) => {
        const custom = event as CustomEvent<unknown>;
        dispatched.push({ type: event.type, detail: custom.detail });
        return true;
      },
    },
    configurable: true,
  });
  return { dispatched };
}

describe("customReplyLanguages store", () => {
  beforeEach(() => {
    resetCustomReplyLanguagesCacheForTests();
    getAppSetting.mockReset();
    getAppSetting.mockImplementation(async () => null);
    setAppSetting.mockReset();
    setAppSetting.mockImplementation(async () => undefined);
    Reflect.deleteProperty(globalThis, "window");
  });

  test("load maps missing / malformed payloads to an empty list", async () => {
    expect(await loadCustomReplyLanguagesFromStore()).toEqual([]);
    getAppSetting.mockImplementation(async () => "{not json");
    expect(await loadCustomReplyLanguagesFromStore()).toEqual([]);
    getAppSetting.mockImplementation(async () => '{"label":"x"}');
    expect(await loadCustomReplyLanguagesFromStore()).toEqual([]);
    expect(getCachedCustomReplyLanguages()).toEqual([]);
    expect(getAppSetting).toHaveBeenCalledWith(WISE_CUSTOM_REPLY_LANGUAGES_KEY);
  });

  test("load keeps stored entries and refreshes the cache", async () => {
    getAppSetting.mockImplementation(async () =>
      JSON.stringify([{ id: "ko", label: "한국어", instruction: "항상 한국어로 답변하세요." }]),
    );
    const loaded = await loadCustomReplyLanguagesFromStore();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].label).toBe("한국어");
    expect(getCachedCustomReplyLanguages()).toEqual(loaded);
  });

  test("save normalizes, persists, updates the cache and broadcasts", async () => {
    const { dispatched } = installWindowStub();
    const saved = await saveCustomReplyLanguagesToStore([
      { id: "", label: "Deutsch", instruction: "" },
    ]);
    expect(saved).toEqual([
      { id: "deutsch", label: "Deutsch", instruction: "始终使用Deutsch回复。" },
    ]);
    expect(setAppSetting).toHaveBeenCalledWith(
      WISE_CUSTOM_REPLY_LANGUAGES_KEY,
      JSON.stringify(saved),
    );
    expect(getCachedCustomReplyLanguages()).toEqual(saved);
    expect(dispatched).toEqual([
      { type: WISE_CUSTOM_REPLY_LANGUAGES_CHANGED, detail: { languages: saved } },
    ]);
  });

  test("hydration reads app settings only once", async () => {
    getAppSetting.mockImplementation(async () =>
      JSON.stringify([{ id: "ko", label: "한국어", instruction: "항상 한국어로 답변하세요." }]),
    );
    expect(await ensureCustomReplyLanguagesLoaded()).toHaveLength(1);
    expect(await ensureCustomReplyLanguagesLoaded()).toHaveLength(1);
    expect(getAppSetting).toHaveBeenCalledTimes(1);
  });
});
