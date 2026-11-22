import { describe, expect, it } from "bun:test";
import {
  GEMINI_DEFAULT_MODEL,
  buildGeminiModelPickerOptions,
  formatGeminiModelLabel,
  isGeminiModelId,
  matchesGeminiModelPickerFilter,
  resolveGeminiExecModelId,
} from "./geminiModel";

describe("geminiModel", () => {
  it("validates builtin and custom gemini model ids", () => {
    expect(GEMINI_DEFAULT_MODEL).toBe("auto");
    expect(isGeminiModelId("auto")).toBe(true);
    expect(isGeminiModelId("gemini-2.5-pro")).toBe(true);
    expect(isGeminiModelId("gemini-3-flash-preview")).toBe(true);
    expect(isGeminiModelId("pro")).toBe(true);
    expect(isGeminiModelId("sonnet")).toBe(false);
    expect(isGeminiModelId("claude-opus-4")).toBe(false);
    expect(isGeminiModelId("gpt-5")).toBe(false);
  });

  it("builds picker options with builtin models first and custom models appended", () => {
    const opts = buildGeminiModelPickerOptions([
      { id: "auto", displayName: "Auto" },
      { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-pro-exp-03-25", displayName: "Gemini 2.5 Pro Exp（用户配置）" },
    ]);
    expect(opts[0]?.value).toBe("auto");
    expect(opts.some((item) => item.value === "gemini-2.5-pro")).toBe(true);
    expect(opts.some((item) => item.value === "gemini-2.5-pro-exp-03-25")).toBe(true);
    expect(
      matchesGeminiModelPickerFilter("flash", {
        value: "gemini-2.5-flash",
        label: "Gemini 2.5 Flash",
      }),
    ).toBe(true);
  });

  it("formats labels and resolves exec model id", () => {
    expect(formatGeminiModelLabel("auto")).toContain("智能路由");
    expect(formatGeminiModelLabel("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(resolveGeminiExecModelId("auto")).toBeUndefined();
    expect(resolveGeminiExecModelId("default")).toBeUndefined();
    expect(resolveGeminiExecModelId("gemini-2.5-flash")).toBe("gemini-2.5-flash");
  });
});
