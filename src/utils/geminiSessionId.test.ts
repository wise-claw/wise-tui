import { describe, expect, test } from "bun:test";
import {
  isLikelyGeminiResumeId,
  resolveGeminiResumeSessionId,
  sessionHasPriorGeminiTurn,
} from "./geminiSessionId";

describe("geminiSessionId", () => {
  test("detects Gemini session ids", () => {
    expect(isLikelyGeminiResumeId("abcd1234-c09a-40a9-82a7-a565413fa393")).toBe(true);
    expect(isLikelyGeminiResumeId("short")).toBe(false);
    expect(isLikelyGeminiResumeId("has space 123456")).toBe(false);
  });

  test("recognizes prior Gemini turn markers", () => {
    expect(
      sessionHasPriorGeminiTurn({
        claudeSessionId: null,
        messages: [
          { role: "system" as const, content: "Gemini CLI 执行中（新会话，模型：默认）…" },
        ],
      }),
    ).toBe(true);
    expect(
      sessionHasPriorGeminiTurn({
        claudeSessionId: null,
        messages: [{ role: "assistant" as const, content: "ok" }],
      }),
    ).toBe(true);
    expect(
      sessionHasPriorGeminiTurn({
        claudeSessionId: null,
        messages: [{ role: "user" as const, content: "hi" }],
      }),
    ).toBe(false);
  });

  test("resolves resume id after prior Gemini turn", () => {
    const session = {
      claudeSessionId: "abcd1234-c09a-40a9-82a7-a565413fa393",
      messages: [
        { role: "system" as const, content: "Gemini CLI 执行中（新会话，模型：默认）…" },
        { role: "assistant" as const, content: "ok" },
      ],
    };
    expect(resolveGeminiResumeSessionId(session, "tab-1")).toBe(
      "abcd1234-c09a-40a9-82a7-a565413fa393",
    );
  });

  test("skips resume on first turn", () => {
    expect(
      resolveGeminiResumeSessionId(
        { claudeSessionId: "abcd1234-c09a-40a9-82a7-a565413fa393", messages: [] },
        "tab-1",
      ),
    ).toBeNull();
  });
});
