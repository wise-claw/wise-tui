import { describe, expect, test } from "bun:test";
import {
  CODEBUDDY_DEFAULT_MODEL,
  buildCodeBuddyModelPickerOptions,
  formatCodeBuddyModelLabel,
  isCodeBuddyAutoModelId,
  isCodeBuddyModelId,
  resolveCodebuddyExecModelId,
} from "./codebuddyModel";

describe("codebuddyModel", () => {
  test("treats empty, auto, and default as CodeBuddy default model", () => {
    expect(CODEBUDDY_DEFAULT_MODEL).toBe("");
    expect(isCodeBuddyAutoModelId("")).toBe(true);
    expect(isCodeBuddyAutoModelId("auto")).toBe(true);
    expect(isCodeBuddyAutoModelId("default")).toBe(true);
    expect(resolveCodebuddyExecModelId("")).toBeUndefined();
    expect(resolveCodebuddyExecModelId("auto")).toBeUndefined();
  });

  test("resolves concrete CodeBuddy model ids", () => {
    expect(isCodeBuddyModelId("hy4std")).toBe(true);
    expect(isCodeBuddyModelId("hy4flash-free")).toBe(true);
    expect(isCodeBuddyModelId("deepseek-v4.1-flash")).toBe(true);
    expect(resolveCodebuddyExecModelId("hy4flash-free")).toBe("hy4flash-free");
    expect(resolveCodebuddyExecModelId("  kimi-k3.1-pro ")).toBe("kimi-k3.1-pro");
  });

  test("formats picker labels with WorkBuddy credit multiplier descriptions", () => {
    expect(formatCodeBuddyModelLabel("")).toBe("默认模型（CodeBuddy 配置）");
    expect(formatCodeBuddyModelLabel("hy4flash-free", "Hy4 flash", "x0.00 credits")).toBe(
      "Hy4 flash (x0.00 credits)",
    );
    expect(formatCodeBuddyModelLabel("hy4std", "Hy4")).toBe("Hy4");

    const options = buildCodeBuddyModelPickerOptions([
      { id: "hy4std", displayName: "Hy4", description: "x0.29 credits" },
      { id: "hy4flash-free", displayName: "Hy4 flash", description: "x0.00 credits" },
    ]);
    expect(options).toEqual([
      { value: "hy4std", label: "Hy4 (x0.29 credits)" },
      { value: "hy4flash-free", label: "Hy4 flash (x0.00 credits)" },
    ]);
  });
});
