import { describe, expect, test } from "bun:test";
import { normalizeSessionDisplayLanguage } from "../constants/sessionDisplayLanguage";
import {
  applySessionDisplayLanguageToPrompt,
  buildSessionDisplayLanguageSystemPromptBlock,
  resolveReplyLanguageInstruction,
} from "./sessionDisplayLanguagePrompt";

const CUSTOM_KOREAN = {
  id: "ko",
  label: "한국어",
  instruction: "항상 한국어로 답변하세요.",
};

describe("normalizeSessionDisplayLanguage", () => {
  test("accepts supported languages and trims", () => {
    expect(normalizeSessionDisplayLanguage("zh-CN")).toBe("zh-CN");
    expect(normalizeSessionDisplayLanguage(" en ")).toBe("en");
    expect(normalizeSessionDisplayLanguage("ja")).toBe("ja");
    expect(normalizeSessionDisplayLanguage("auto")).toBe("auto");
  });

  test("accepts well-formed custom values", () => {
    expect(normalizeSessionDisplayLanguage("custom:ko")).toBe("custom:ko");
    expect(normalizeSessionDisplayLanguage(" custom:ko-kr ")).toBe("custom:ko-kr");
  });

  test("falls back to auto for dirty values", () => {
    expect(normalizeSessionDisplayLanguage(null)).toBe("auto");
    expect(normalizeSessionDisplayLanguage(undefined)).toBe("auto");
    expect(normalizeSessionDisplayLanguage("fr")).toBe("auto");
    expect(normalizeSessionDisplayLanguage("custom:KO")).toBe("auto");
    expect(normalizeSessionDisplayLanguage("custom:")).toBe("auto");
    expect(normalizeSessionDisplayLanguage(3)).toBe("auto");
  });
});

describe("buildSessionDisplayLanguageSystemPromptBlock", () => {
  test("auto injects nothing", () => {
    expect(buildSessionDisplayLanguageSystemPromptBlock("auto")).toBe("");
    expect(buildSessionDisplayLanguageSystemPromptBlock(null)).toBe("");
  });

  test("target language block keeps code untouched", () => {
    const block = buildSessionDisplayLanguageSystemPromptBlock("zh-CN");
    expect(block).toContain("简体中文");
    expect(block).toContain("代码");
    expect(buildSessionDisplayLanguageSystemPromptBlock("en")).toContain("English");
    expect(buildSessionDisplayLanguageSystemPromptBlock("ja")).toContain("日本語");
  });

  test("custom entries inject their own wording", () => {
    const block = buildSessionDisplayLanguageSystemPromptBlock("custom:ko", [CUSTOM_KOREAN]);
    expect(block).toContain("항상 한국어로 답변하세요.");
    expect(block).toContain("不要翻译");
  });

  test("a deleted custom entry degrades to no injection", () => {
    expect(buildSessionDisplayLanguageSystemPromptBlock("custom:fr", [CUSTOM_KOREAN])).toBe("");
  });
});

describe("resolveReplyLanguageInstruction", () => {
  test("builtin languages resolve to their labels", () => {
    const resolved = resolveReplyLanguageInstruction("zh-CN");
    expect(resolved?.label).toBe("简体中文");
    expect(resolved?.instruction).toContain("简体中文");
    expect(resolved?.instruction).toContain("过程说明");
  });

  test("custom languages resolve through the provided list", () => {
    expect(resolveReplyLanguageInstruction("custom:ko", [CUSTOM_KOREAN])).toEqual({
      label: "한국어",
      instruction: "항상 한국어로 답변하세요.",
    });
  });

  test("auto and unknown values resolve to nothing", () => {
    expect(resolveReplyLanguageInstruction("auto", [CUSTOM_KOREAN])).toBeNull();
    expect(resolveReplyLanguageInstruction("custom:ko", [])).toBeNull();
  });
});

describe("applySessionDisplayLanguageToPrompt", () => {
  test("auto keeps the original prompt", () => {
    expect(applySessionDisplayLanguageToPrompt("auto", "hello")).toBe("hello");
  });

  test("prepends the language requirement ahead of the user turn", () => {
    const composed = applySessionDisplayLanguageToPrompt("zh-CN", "帮我改一下 README");
    expect(composed.startsWith("【会话回复语言要求】")).toBe(true);
    expect(composed.endsWith("帮我改一下 README")).toBe(true);
    expect(composed).toContain("简体中文");
  });
});
