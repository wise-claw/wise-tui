import { describe, expect, test } from "bun:test";
import {
  buildDefaultCustomReplyLanguageInstruction,
  customReplyLanguageValue,
  findCustomReplyLanguage,
  isCustomReplyLanguageValue,
  makeCustomReplyLanguageId,
  MAX_CUSTOM_REPLY_LANGUAGES,
  normalizeCustomReplyLanguages,
  parseCustomReplyLanguageId,
} from "./customReplyLanguages";

describe("customReplyLanguageValue / parseCustomReplyLanguageId", () => {
  test("round-trips a legal id", () => {
    expect(customReplyLanguageValue("ko-kr")).toBe("custom:ko-kr");
    expect(parseCustomReplyLanguageId("custom:ko-kr")).toBe("ko-kr");
    expect(isCustomReplyLanguageValue(" custom:ko ")).toBe(true);
  });

  test("rejects malformed values", () => {
    expect(parseCustomReplyLanguageId("ko")).toBeNull();
    expect(parseCustomReplyLanguageId("custom:")).toBeNull();
    expect(parseCustomReplyLanguageId("custom:KO")).toBeNull();
    expect(parseCustomReplyLanguageId("custom:ko kr")).toBeNull();
    expect(parseCustomReplyLanguageId("custom:_ko")).toBeNull();
    expect(parseCustomReplyLanguageId(null)).toBeNull();
    expect(isCustomReplyLanguageValue("zh-CN")).toBe(false);
  });
});

describe("makeCustomReplyLanguageId", () => {
  test("slugifies ascii labels and de-dupes", () => {
    expect(makeCustomReplyLanguageId("English")).toBe("english");
    expect(makeCustomReplyLanguageId("  Traditional Chinese ")).toBe("traditional-chinese");
    expect(makeCustomReplyLanguageId("English", ["english"])).toBe("english-2");
    expect(makeCustomReplyLanguageId("English", ["english", "english-2"])).toBe("english-3");
  });

  test("falls back to lang for non-ascii labels", () => {
    expect(makeCustomReplyLanguageId("한국어")).toBe("lang");
    expect(makeCustomReplyLanguageId("繁體中文", ["lang"])).toBe("lang-2");
  });
});

describe("buildDefaultCustomReplyLanguageInstruction", () => {
  test("uses the label in a default chinese wording", () => {
    expect(buildDefaultCustomReplyLanguageInstruction("한국어")).toBe("始终使用한국어回复。");
    expect(buildDefaultCustomReplyLanguageInstruction(" 日本語 ")).toBe("始终使用日本語回复。");
  });
});

describe("normalizeCustomReplyLanguages", () => {
  test("keeps legal entries and fills the default instruction", () => {
    expect(
      normalizeCustomReplyLanguages([{ id: "ko", label: "한국어" }]),
    ).toEqual([{ id: "ko", label: "한국어", instruction: "始终使用한국어回复。" }]);
  });

  test("generates stable ids for entries without one and de-dupes them", () => {
    expect(
      normalizeCustomReplyLanguages([
        { label: "Deutsch" },
        { label: "Deutsch" },
        { id: "KO", label: "한국어" },
      ]),
    ).toEqual([
      { id: "deutsch", label: "Deutsch", instruction: "始终使用Deutsch回复。" },
      { id: "deutsch-2", label: "Deutsch", instruction: "始终使用Deutsch回复。" },
      { id: "lang", label: "한국어", instruction: "始终使用한국어回复。" },
    ]);
  });

  test("drops dirty payloads instead of throwing", () => {
    expect(normalizeCustomReplyLanguages(null)).toEqual([]);
    expect(normalizeCustomReplyLanguages({ label: "x" })).toEqual([]);
    expect(normalizeCustomReplyLanguages(["ko", 3, { label: "   " }])).toEqual([]);
  });

  test("caps the list length and truncates overlong text", () => {
    const many = Array.from({ length: MAX_CUSTOM_REPLY_LANGUAGES + 5 }, (_, index) => ({
      id: `lang-${index}`,
      label: `L${index}`,
      instruction: "reply",
    }));
    expect(normalizeCustomReplyLanguages(many)).toHaveLength(MAX_CUSTOM_REPLY_LANGUAGES);

    const [truncated] = normalizeCustomReplyLanguages([
      { id: "long", label: "x".repeat(64), instruction: "y".repeat(400) },
    ]);
    expect(truncated.label).toHaveLength(24);
    expect(truncated.instruction).toHaveLength(200);
  });
});

describe("findCustomReplyLanguage", () => {
  const languages = [{ id: "ko", label: "한국어", instruction: "Always reply in Korean." }];

  test("matches by stored value", () => {
    expect(findCustomReplyLanguage(languages, "custom:ko")?.label).toBe("한국어");
  });

  test("returns null for builtin, missing and dirty values", () => {
    expect(findCustomReplyLanguage(languages, "zh-CN")).toBeNull();
    expect(findCustomReplyLanguage(languages, "custom:fr")).toBeNull();
    expect(findCustomReplyLanguage(languages, null)).toBeNull();
  });
});
