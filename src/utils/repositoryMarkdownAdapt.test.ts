import { describe, expect, test } from "bun:test";
import { adaptRepositoryMarkdownSource, type AdaptedMarkdownNode } from "./repositoryMarkdownAdapt";

function flatSources(nodes: AdaptedMarkdownNode[]): string {
  return nodes
    .map((node) => (node.kind === "markdown" ? node.source : flatSources(node.children)))
    .join("\n");
}

const HOMEPAGE = `---
title: 深入理解 AI Agent
description: 围绕核心公式 Agent = LLM + 上下文 + 工具,用 10 章把 AI Agent 从原理讲到工程实战的开源技术书。
---

<div class="hero" markdown>

# 深入理解 AI Agent

**设计原理与工程实践** · 一本完整开源的 AI Agent 技术书

<div class="hero-formula" markdown>

\`Agent = LLM + 上下文 + 工具\`

</div>

<div class="cta-row" markdown>

📥 [中文 PDF](https://example.com/book.pdf){.cta}
📚 [中文 EPUB](https://example.com/book.epub){.cta}

</div>

</div>

---

## 章节速览

<!-- book-chapter-index -->

---

## 在线阅读 · 多语言

使用顶部导航栏的语言 Tab 切换:

| 中文 | English | Español |
|:---:|:---:|:---:|
| ✅ 原版 | 社区翻译 | 社区翻译 |
`;

describe("adaptRepositoryMarkdownSource", () => {
  test("剥离文件开头的 YAML frontmatter 并读出 title / description", () => {
    const adapted = adaptRepositoryMarkdownSource(HOMEPAGE);
    expect(adapted.frontMatter.title).toBe("深入理解 AI Agent");
    expect(adapted.frontMatter.description).toContain("10 章");
    const text = flatSources(adapted.nodes);
    expect(text).not.toContain("title: 深入理解 AI Agent");
    expect(text).not.toContain("description: 围绕核心公式");
    expect(text).toContain("## 在线阅读 · 多语言");
    expect(text).toContain("| ✅ 原版 | 社区翻译 | 社区翻译 |");
  });

  test("attr_list：CTA 链接转成按钮包装，其余属性块不再裸显", () => {
    const adapted = adaptRepositoryMarkdownSource(
      "# 标题 {#intro}\n\n**重点**{.highlight}\n\n[下载](https://example.com/a.pdf){.cta}\n\n[文档](https://example.com/doc){target=_blank}\n",
    );
    const text = flatSources(adapted.nodes);
    expect(text).toContain('<span class="app-md-cta">[下载](https://example.com/a.pdf)</span>');
    expect(text).toContain("# 标题");
    expect(text).toContain("**重点**");
    expect(text).toContain("[文档](https://example.com/doc)");
    expect(text).not.toContain("{#intro}");
    expect(text).not.toContain("{.cta}");
    expect(text).not.toContain("{target=_blank}");
  });

  test("md_in_html 容器解析成嵌套节点，容器标签不再作为裸 HTML 输出", () => {
    const adapted = adaptRepositoryMarkdownSource(HOMEPAGE);
    const hero = adapted.nodes.find(
      (node): node is Extract<AdaptedMarkdownNode, { kind: "container" }> =>
        node.kind === "container" && node.className.includes("app-md-container--hero"),
    );
    expect(hero).toBeDefined();
    const nested = hero!.children.filter(
      (node): node is Extract<AdaptedMarkdownNode, { kind: "container" }> => node.kind === "container",
    );
    expect(nested.map((node) => node.className)).toEqual([
      "app-md-container app-md-container--hero-formula",
      "app-md-container app-md-container--cta-row",
    ]);
    const text = flatSources(adapted.nodes);
    expect(text).toContain("# 深入理解 AI Agent");
    expect(text).toContain("`Agent = LLM + 上下文 + 工具`");
    expect(text).not.toContain('<div class="hero"');
    expect(text).not.toContain("</div>");
  });

  test("构建占位注释给出提示，普通注释保持隐藏", () => {
    const adapted = adaptRepositoryMarkdownSource(
      "## 章节速览\n\n<!-- book-chapter-index -->\n\n<!-- 这里以后再补 -->\n\n正文\n",
    );
    const text = flatSources(adapted.nodes);
    expect(text).toContain("此处内容由构建脚本注入");
    expect(text).toContain("<!-- 这里以后再补 -->");
    expect(text).toContain("正文");
  });

  test("围栏代码块与行内 code 里的属性语法原样保留", () => {
    const source = [
      "示例：",
      "",
      "```md",
      "[下载](a.pdf){.cta}",
      "## 标题 {#id}",
      "```",
      "",
      "`{.cta}` 是属性语法",
      "",
    ].join("\n");
    const text = flatSources(adaptRepositoryMarkdownSource(source).nodes);
    expect(text).toContain("[下载](a.pdf){.cta}");
    expect(text).toContain("## 标题 {#id}");
    expect(text).toContain("`{.cta}` 是属性语法");
  });

  test("容器标签不配对时退回纯 Markdown，绝不吞掉正文", () => {
    const adapted = adaptRepositoryMarkdownSource(
      '<div class="hero" markdown>\n\n# 标题\n\n正文段落\n',
    );
    expect(adapted.nodes.every((node) => node.kind === "markdown")).toBe(true);
    expect(flatSources(adapted.nodes)).toContain("正文段落");
  });

  test("普通 Markdown 零改动：单节点、源码逐字一致", () => {
    const source = "# 产品设计\n\n| 功能 | 优先级 |\n| --- | --- |\n| 搜索 | P0 |\n\n> 说明\n";
    const adapted = adaptRepositoryMarkdownSource(source);
    expect(adapted.frontMatter).toEqual({});
    expect(adapted.nodes.length).toBe(1);
    expect(adapted.nodes[0]).toEqual({ kind: "markdown", source });
  });

  test("TOML frontmatter 与 BOM / CRLF 也能处理", () => {
    const adapted = adaptRepositoryMarkdownSource('\uFEFF+++\r\ntitle = "示例"\r\n+++\r\n\r\n# 标题\r\n');
    expect(flatSources(adapted.nodes)).toContain("# 标题");
    expect(flatSources(adapted.nodes)).not.toContain("+++");
  });
});
