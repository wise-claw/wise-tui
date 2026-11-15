import { describe, expect, test } from "bun:test";
import {
  applyLocalSpeechPolishFallback,
  buildComposerSpeechPolishPrompt,
  sanitizePolishedSpeechOutput,
} from "./composerSpeechPolish";

describe("composerSpeechPolish", () => {
  test("buildComposerSpeechPolishPrompt includes raw transcript", () => {
    const prompt = buildComposerSpeechPolishPrompt("嗯 帮我 修一下 bug");
    expect(prompt).toContain("嗯 帮我 修一下 bug");
    expect(prompt).toContain("只输出整理后的正文");
  });

  test("buildComposerSpeechPolishPrompt keeps natural tone instructions", () => {
    const prompt = buildComposerSpeechPolishPrompt("帮我修一下");
    expect(prompt).toContain("保留说话人的语气");
    expect(prompt).toContain("不要改写成正式书面腔");
    expect(prompt).toContain("AI 编码助手");
  });

  test("buildComposerSpeechPolishPrompt includes context only when provided", () => {
    const withContext = buildComposerSpeechPolishPrompt("再加个按钮", "先把登录页改好。");
    expect(withContext).toContain("先把登录页改好。");
    expect(withContext).toContain("不要重复输出上文");
    const withoutContext = buildComposerSpeechPolishPrompt("再加个按钮");
    expect(withoutContext).not.toContain("上文");
  });

  test("applyLocalSpeechPolishFallback strips fillers", () => {
    expect(applyLocalSpeechPolishFallback("嗯  帮我  修一下")).toBe("帮我 修一下");
  });

  test("applyLocalSpeechPolishFallback compresses repeated fillers", () => {
    expect(applyLocalSpeechPolishFallback("嗯嗯嗯 好的")).toBe("好的");
  });

  test("applyLocalSpeechPolishFallback compresses repeated hesitation phrases", () => {
    expect(applyLocalSpeechPolishFallback("那个那个，帮我修一下")).toBe("帮我修一下");
    expect(applyLocalSpeechPolishFallback("就是就是，加个按钮")).toBe("加个按钮");
  });

  test("applyLocalSpeechPolishFallback strips a clause-leading hesitation phrase", () => {
    expect(applyLocalSpeechPolishFallback("那个，帮我修一下")).toBe("帮我修一下");
    expect(applyLocalSpeechPolishFallback("就是说，加个验证码")).toBe("加个验证码");
  });

  test("applyLocalSpeechPolishFallback keeps meaningful connectors (然后/就是这样)", () => {
    expect(applyLocalSpeechPolishFallback("然后提交代码")).toBe("然后提交代码");
    expect(applyLocalSpeechPolishFallback("就是这样")).toBe("就是这样");
  });

  test("applyLocalSpeechPolishFallback tidies spacing before CJK punctuation", () => {
    expect(applyLocalSpeechPolishFallback("帮我 改一下 ，好吗")).toBe("帮我 改一下，好吗");
  });

  test("applyLocalSpeechPolishFallback returns empty for blank input", () => {
    expect(applyLocalSpeechPolishFallback("   ")).toBe("");
  });

  test("sanitizePolishedSpeechOutput unwraps fences and quotes", () => {
    expect(sanitizePolishedSpeechOutput("```\n帮我修一下\n```", "fallback")).toBe("帮我修一下");
    expect(sanitizePolishedSpeechOutput("「整理后的句子」", "fallback")).toBe("整理后的句子");
  });

  test("sanitizePolishedSpeechOutput falls back on empty or runaway output", () => {
    expect(sanitizePolishedSpeechOutput("", "原文")).toBe("原文");
    expect(sanitizePolishedSpeechOutput("x".repeat(5000), "短句")).toBe("短句");
  });

  test("sanitizePolishedSpeechOutput falls back on over-compressed output", () => {
    const local = "帮我把登录页的按钮改成蓝色，然后加一个加载中的状态，最后跑一遍测试。";
    expect(sanitizePolishedSpeechOutput("改按钮加状态。", local)).toBe(local);
  });

  test("sanitizePolishedSpeechOutput strips label prefixes and echoed transcript", () => {
    expect(sanitizePolishedSpeechOutput("整理后：帮我修一下", "fb")).toBe("帮我修一下");
    expect(sanitizePolishedSpeechOutput("以下是整理后的正文：帮我修一下", "fb")).toBe("帮我修一下");
    expect(sanitizePolishedSpeechOutput("原文：嗯帮我修一下\n帮我修一下", "fb")).toBe("帮我修一下");
  });
});
