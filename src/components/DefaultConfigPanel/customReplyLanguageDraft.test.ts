import { describe, expect, test } from "bun:test";
import type { CustomReplyLanguage } from "../../constants/customReplyLanguages";
import {
  blankCustomReplyLanguageDraft,
  buildCustomReplyLanguagePayload,
  toCustomReplyLanguageDrafts,
  type CustomReplyLanguageDraft,
} from "./customReplyLanguageDraft";

const KOREAN: CustomReplyLanguage = {
  id: "ko",
  label: "한국어",
  instruction: "항상 한국어로 답변하세요.",
};

function draft(patch: Partial<CustomReplyLanguageDraft>): CustomReplyLanguageDraft {
  return { ...blankCustomReplyLanguageDraft("draft"), ...patch };
}

describe("toCustomReplyLanguageDrafts", () => {
  test("maps stored entries into non-new drafts keyed by id", () => {
    expect(toCustomReplyLanguageDrafts([KOREAN])).toEqual([{ ...KOREAN, key: "ko", isNew: false }]);
  });
});

describe("buildCustomReplyLanguagePayload", () => {
  test("new rows get a generated id, default wording and are selected", () => {
    const payload = buildCustomReplyLanguagePayload(
      [draft({ label: "Deutsch" })],
      [],
    );
    expect(payload).toEqual({
      ok: true,
      next: [{ id: "deutsch", label: "Deutsch", instruction: "始终使用Deutsch回复。" }],
      select: "custom:deutsch",
    });
  });

  test("rewriting a label keeps the original id and does not change selection", () => {
    const payload = buildCustomReplyLanguagePayload(
      [{ ...KOREAN, key: "ko", isNew: false, label: "Korean" }],
      [KOREAN],
    );
    expect(payload).toEqual({
      ok: true,
      next: [{ id: "ko", label: "Korean", instruction: "항상 한국어로 답변하세요." }],
    });
  });

  test("two new rows with the same label get distinct ids", () => {
    const payload = buildCustomReplyLanguagePayload(
      [draft({ key: "a", label: "Deutsch" }), draft({ key: "b", label: "Deutsch" })],
      [],
    );
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.next.map((item) => item.id)).toEqual(["deutsch", "deutsch-2"]);
  });

  test("fully blank rows are dropped instead of failing", () => {
    expect(buildCustomReplyLanguagePayload([draft({})], [])).toEqual({ ok: true, next: [] });
  });

  test("a row with wording but no label is rejected", () => {
    expect(
      buildCustomReplyLanguagePayload([draft({ instruction: "Always reply in Korean." })], []),
    ).toEqual({ ok: false, reason: "missing-label" });
  });

  test("removing every row yields an empty payload", () => {
    expect(buildCustomReplyLanguagePayload([], [KOREAN])).toEqual({ ok: true, next: [] });
  });
});
