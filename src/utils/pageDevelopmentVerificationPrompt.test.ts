import { describe, expect, test } from "bun:test";
import { applySessionDisplayLanguageToPrompt } from "./sessionDisplayLanguagePrompt";
import {
  applyPageDevelopmentVerificationToPrompt,
  PAGE_DEVELOPMENT_VERIFICATION_PROMPT,
} from "./pageDevelopmentVerificationPrompt";

describe("page development verification context", () => {
  test("leaves the decision to the agent even when the follow-up has no page keywords", () => {
    for (const prompt of ["修复登录页布局", "继续修复刚才的问题", "Fix the broken navigation", "更新后端迁移文档"]) {
      const outbound = applyPageDevelopmentVerificationToPrompt(prompt, "claude");
      expect(outbound).toBe(`${prompt}\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`);
      expect(applyPageDevelopmentVerificationToPrompt(outbound, "claude")).toBe(outbound);
    }
  });

  test("preserves original user text, context mentions and attachment paths", () => {
    const prompt = "@src/Login.tsx 修好图里的布局\n附图：@/tmp/login.png\n";
    expect(applyPageDevelopmentVerificationToPrompt(prompt, "codex-rpc"))
      .toBe(`${prompt}\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`);
    expect(applyPageDevelopmentVerificationToPrompt(" \n", "claude")).toBe(" \n");
  });

  test("preserves native control commands including arguments and mentions", () => {
    for (const engine of ["claude", "codex-rpc", "cursor", "opencode"] as const) {
      for (const prompt of ["/compact", "/compact 保留页面需求", "@Claude Code /compact 保留页面需求", "/model default", "/custom-skill"]) {
        expect(applyPageDevelopmentVerificationToPrompt(prompt, engine)).toBe(prompt);
      }
    }
  });

  test("task-bearing custom skills and default instructions keep slash invocation first", () => {
    for (const prompt of ["/oh-my-claudecode:ultrawork 修复登录页面", "/autopilot Build a landing page", "@Claude Code /custom-ui 实现导航栏"]) {
      expect(applyPageDevelopmentVerificationToPrompt(prompt, "claude"))
        .toBe(`${prompt}\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`);
    }
  });

  test("reply language context does not turn native controls into development tasks", () => {
    const control = applySessionDisplayLanguageToPrompt("zh-CN", "/compact 保留页面需求");
    expect(applyPageDevelopmentVerificationToPrompt(control, "codex-rpc")).toBe(control);
    const task = applySessionDisplayLanguageToPrompt("en", "继续修复");
    expect(applyPageDevelopmentVerificationToPrompt(task, "codex-rpc"))
      .toBe(`${task}\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`);
  });
});
