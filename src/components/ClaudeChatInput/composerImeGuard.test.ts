import { describe, expect, test } from "bun:test";
import {
  IME_POST_COMPOSITION_GUARD_MS,
  isActiveImeCompositionEvent,
  isImeComposingKeyEvent,
} from "./composerImeGuard";

describe("composerImeGuard", () => {
  test("recognizes active IME composition via isComposing, keyCode 229, Process key, or composing flag", () => {
    expect(isActiveImeCompositionEvent({ isComposing: true, key: "Enter" })).toBe(true);
    expect(isActiveImeCompositionEvent({ isComposing: false, keyCode: 229, key: "Enter" })).toBe(true);
    expect(isActiveImeCompositionEvent({ isComposing: false, which: 229, key: "Enter" })).toBe(true);
    expect(isActiveImeCompositionEvent({ isComposing: false, key: "Process" })).toBe(true);
    expect(isActiveImeCompositionEvent({ isComposing: false, key: "Enter" }, true)).toBe(true);
    expect(isActiveImeCompositionEvent({ isComposing: false, keyCode: 13, key: "Enter" }, false)).toBe(false);
  });

  test("guards WKWebView Enter immediately after compositionend within the guard window", () => {
    const endAt = 1_000;
    expect(
      isImeComposingKeyEvent(
        { isComposing: false, keyCode: 13, key: "Enter" },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + 15 },
      ),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent(
        { isComposing: false, keyCode: 13, key: "Enter" },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + IME_POST_COMPOSITION_GUARD_MS },
      ),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent(
        { isComposing: false, keyCode: 13, key: "Enter" },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + IME_POST_COMPOSITION_GUARD_MS + 1 },
      ),
    ).toBe(false);
  });
});
