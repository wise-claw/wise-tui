import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { buildMarkdownReviewQuotePrompt, RepositoryMarkdownDocument } from "./RepositoryMarkdownDocument";

/** 真实世界样本：ai-agent-book/index.md（MkDocs + md_in_html + attr_list + frontmatter）。 */
const HOMEPAGE = `---
title: 深入理解 AI Agent
description: 围绕核心公式 Agent = LLM + 上下文 + 工具,用 10 章把 AI Agent 从原理讲到工程实战的开源技术书。正文、配图、94 个配套实验全部开源。
---

<div class="hero" markdown>

# 深入理解 AI Agent

**设计原理与工程实践** · 一本完整开源的 AI Agent 技术书

<div class="hero-formula" markdown>

\`Agent = LLM + 上下文 + 工具\`

</div>

<div class="cta-row" markdown>

📥 [中文 PDF](https://github.com/bojieli/ai-agent-book/releases/download/latest/AI-Agents-in-Depth-zh-CN.pdf){.cta}
📚 [中文 EPUB](https://github.com/bojieli/ai-agent-book/releases/download/latest/AI-Agents-in-Depth-zh-CN.epub){.cta}

</div>

</div>

---

## 章节速览

<!-- book-chapter-index -->

---

## 在线阅读 · 多语言

使用顶部导航栏的语言 Tab 切换:

| 中文 | English | Español | Bahasa Indonesia | العربية | 繁體中文（台灣） | Русский | தமிழ் | Tiếng Việt | 日本語 | Türkçe | 한국어 | Magyar | עברית | Português (Brasil) |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| ✅ 原版 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 | 社区翻译 |

---

## 关于

- **仓库**:[bojieli/ai-agent-book](https://github.com/bojieli/ai-agent-book)
`;

test("MkDocs 首页在画布里渲染成文档：无 frontmatter 正文、无裸属性、容器与按钮齐全", () => {
  const html = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={HOMEPAGE} path="index.md" />,
  );
  expect(html).not.toContain("title: 深入理解 AI Agent");
  expect(html).not.toContain("description: 围绕核心公式");
  expect(html).not.toContain("{.cta}");
  expect(html).not.toContain('<div class="hero"');
  expect(html).not.toContain("&lt;div");

  expect(html).toContain("app-md-container app-md-container--hero");
  expect(html).toContain("app-md-container--hero-formula");
  expect(html).toContain("app-md-container--cta-row");
  expect(html).toContain('class="app-md-cta"');
  expect(html).toContain("中文 PDF</a>");
  expect(html).toContain("此处内容由构建脚本注入");

  // 16 列语言表：宽表标记 + 真实 <table>，交给外层 wrap 横向滚动
  expect(html).toContain("app-markdown-table-wrap--wide");
  expect(html).toContain("<table>");
  expect(html).toContain("Português (Brasil)");
});

test("普通 Markdown 仍逐字渲染，不引入容器或按钮包装", () => {
  const html = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={"# 标题\n\n普通段落 [链接](https://example.com)\n"} path="notes.md" />,
  );
  expect(html).toContain("<h1");
  expect(html).toContain("普通段落");
  expect(html).not.toContain("app-md-container");
  expect(html).not.toContain("app-md-cta");
});

test("有仓库根时相对 SVG 走本地读取占位，无仓库根的虚拟文档保持原行为", () => {
  const source = "![图 1-1 Agent 与 Environment 的闭环交互](images/fig1-1.svg)\n";
  const withRoot = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={source} path="docs/chapter1.md" rootPath="/repo/book" />,
  );
  expect(withRoot).toContain("正在加载图片");
  expect(withRoot).not.toContain('src="images/fig1-1.svg"');

  const withoutRoot = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={source} path="docs/chapter1.md" />,
  );
  expect(withoutRoot).toContain('src="images/fig1-1.svg"');
});

test("内联位图 data URL 放行，但非图片 data URL 仍被 URL 过滤拒绝", () => {
  const inline = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={"![内嵌](data:image/png;base64,iVBORw0KGgo=)\n"} path="a.md" />,
  );
  expect(inline).toContain('src="data:image/png;base64,iVBORw0KGgo="');

  const unsafe = renderToStaticMarkup(
    <RepositoryMarkdownDocument source={"[链接](data:text/html;base64,PHNjcmlwdD4=)\n"} path="a.md" />,
  );
  expect(unsafe).not.toContain('href="data:text/html');
});

test("buildMarkdownReviewQuotePrompt 构造多行引用并在超长时截断", () => {
  const quote = buildMarkdownReviewQuotePrompt("docs/plan.md", "第一行\n第二行");
  expect(quote).toBe("针对 `docs/plan.md` 中的内容：\n> 第一行\n> 第二行\n\n");

  const longQuote = buildMarkdownReviewQuotePrompt("docs/plan.md", "a".repeat(700));
  expect(longQuote).toContain("…");
  expect(longQuote.length).toBeLessThan(650);
});
