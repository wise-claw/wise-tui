import { describe, expect, test } from "bun:test";
import {
  applyWiseBuiltinBrowserToPrompt,
  shouldInjectWiseBuiltinBrowserContext,
  WISE_BUILTIN_BROWSER_PROMPT_BLOCK,
} from "./wiseBuiltinBrowserPrompt";
import { extractImportantUserInputForDisplay } from "./userMessageImportantInput";

describe("wiseBuiltinBrowserPrompt", () => {
  test("triggers on web and browser operation requests", () => {
    const positiveCases = [
      "打开淘宝，并挑选妮子大衣。选一个漂亮的，打开详情页。",
      "测试打开淘宝，并挑选妮子大衣。选一个漂亮的，打开详情页。",
      "帮我打开 https://github.com 看看",
      "去京东搜一下机械键盘，打开商品页",
      "用内置浏览器登录一下知乎",
      "Open github.com and check trending repos",
      "wise web open https://example.com",
      "/wechat-mp-article-writer 写一篇关于护肝的文章，讲述纽崔莱护肝产品优势",
      "写一篇微信公众号文章并保存到草稿箱",
      "生成一张益生菌更加全面的总览图片，用来直接宣传，包含益生菌作用、纽崔莱优势、适合人群。需要专业有吸引力。",
      "帮我画一张产品海报",
      "Generate an infographic poster for probiotics",
    ];
    for (const input of positiveCases) {
      expect(shouldInjectWiseBuiltinBrowserContext(input)).toBe(true);
      const enriched = applyWiseBuiltinBrowserToPrompt(input);
      expect(enriched).toContain(WISE_BUILTIN_BROWSER_PROMPT_BLOCK);
      expect(extractImportantUserInputForDisplay(enriched).compactText).toBe(input);
    }
  });

  test("skips unrelated coding and slash command prompts", () => {
    const negativeCases = [
      "分析下项目的功能以及可扩展点",
      "修复登录页布局",
      "修复图片上传接口",
      "重构 icon 组件",
      "继续修复刚才的问题",
      "/compact",
      "/model",
      "/clear",
      "/plan 优化构建速度",
      "@src/Login.tsx 修好布局",
      "帮我重构 src/services/claude.ts",
    ];
    for (const input of negativeCases) {
      expect(shouldInjectWiseBuiltinBrowserContext(input)).toBe(false);
      expect(applyWiseBuiltinBrowserToPrompt(input)).toBe(input);
    }
  });

  test("enforces wise web and forbids external browser fallbacks", () => {
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("mcp__wise-web__wise_web_*");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("wise-browser");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("GENERATED IMAGE / VISUAL PREVIEW");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("wise web open <url>");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("~/.wise/bin/wise web");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("STRICTLY FORBIDDEN");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("Google Chrome");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("osascript");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("DOM-FIRST");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("wise web inspect");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("--native");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("RICH-TEXT ARTICLE EDITORS");
    expect(WISE_BUILTIN_BROWSER_PROMPT_BLOCK).toContain("wise_web_paste");
  });
});
