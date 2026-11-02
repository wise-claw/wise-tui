import { describe, expect, test } from "bun:test";
import { applyPageDevelopmentVerificationToPrompt } from "./pageDevelopmentVerificationPrompt";

describe("page development verification context", () => {
  test("does not inject browser acceptance instructions into any engine prompt", () => {
    for (const engine of ["claude", "codex", "codex-rpc", "cursor", "opencode", "qoder", "deepseek"] as const) {
      for (const prompt of ["修复登录页布局", "继续修复刚才的问题", "/compact", "@src/Login.tsx 修好布局"]) {
        expect(applyPageDevelopmentVerificationToPrompt(prompt, engine)).toBe(prompt);
      }
    }
  });
});
