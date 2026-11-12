import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MarkdownBody, createMarkdownComponents } from "../components/ClaudeSessions/MarkdownElements";
import { prepareMarkdownForDisplay } from "./markdownRenderPipeline";
import { splitMarkdownIntoStableBlocks } from "./markdownStableBlocks";

const P = "这是正文段落，包含 **加粗**、`code` 与 [链接](https://example.com)。".repeat(6);
const CODE = "```ts\n" + Array.from({ length: 10 }, (_, i) => `const v${i} = compute(input[${i}]);`).join("\n") + "\n```";
const TABLE = "| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
const LIST = "- 第一项\n- 第二项\n  - 嵌套\n- 第三项";
const QUOTE = "> 引用第一行\n> 引用第二行\n>\n> 引用第三行";

function rep(unit: string, n: number) {
  return Array.from({ length: n }, (_, i) => unit.replace(/ITEM/g, String(i))).join("\n\n");
}

/** 改造前的渲染方式：单个 ReactMarkdown 承载全文。 */
function renderSingleBlock(source: string, streaming: boolean) {
  return renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={createMarkdownComponents({ streaming, depth: 0 })}>
      {source}
    </ReactMarkdown>,
  );
}

const SPLITTABLE: Record<string, string> = {
  "headings+para": rep(`### 小节 ITEM\n\n${P}`, 12),
  "para only": rep(P, 14),
  "heading+fence+para": rep(`## 标题 ITEM\n\n${P}\n\n${CODE}`, 8),
  "tables between paras": rep(`${P}\n\n${TABLE}\n\n${P}`, 8),
  "lists between paras": rep(`${P}\n\n${LIST}\n\n${P}`, 8),
  "ordered lists": rep(`${P}\n\n1. 第一\n2. 第二\n3. 第三\n\n${P}`, 8),
  "blockquotes": rep(`${P}\n\n${QUOTE}\n\n${P}`, 8),
  "hr separators": rep(`${P}\n\n---\n\n${P}`, 10),
  "mixed everything": rep(`## 标题 ITEM\n\n${P}\n\n${CODE}\n\n${TABLE}\n\n${LIST}\n\n${QUOTE}`, 6),
};

/** 跨块作用域或续行结构：必须退化为单块，否则语义会变。 */
const MUST_NOT_SPLIT: Record<string, string> = {
  "reference links": `${rep("[文本 ITEM][ref]\n\n" + P, 10)}\n\n[ref]: https://example.com`,
  footnotes: `${rep("正文 ITEM[^1]\n\n" + P, 10)}\n\n[^1]: 脚注内容`,
  "loose list continuation": rep(`- 项 ITEM\n\n  续行段落\n\n${P}`, 8),
  "indented code": rep(`${P}\n\n    indented code line\n    second line`, 8),
  "setext headings": rep("标题 ITEM\n===\n\n" + P, 10),
  "html blocks": rep(`<div class="x">\n\n${P}\n\n</div>`, 8),
  "long single paragraph": P.repeat(30),
};

describe("splitMarkdownIntoStableBlocks", () => {
  for (const [name, raw] of Object.entries(SPLITTABLE)) {
    test(`chunked render is byte-identical to single block: ${name}`, () => {
      const source = prepareMarkdownForDisplay(raw, { streaming: true });
      const chunks = splitMarkdownIntoStableBlocks(source);
      expect(chunks).not.toBeNull();
      expect(chunks!.length).toBeGreaterThan(1);
      expect(renderToStaticMarkup(<MarkdownBody source={source} streaming />)).toBe(renderSingleBlock(source, true));
    });
  }

  for (const [name, raw] of Object.entries(MUST_NOT_SPLIT)) {
    test(`refuses to split unsafe structure: ${name}`, () => {
      const source = prepareMarkdownForDisplay(raw, { streaming: true });
      expect(splitMarkdownIntoStableBlocks(source)).toBeNull();
      expect(renderToStaticMarkup(<MarkdownBody source={source} streaming />)).toBe(renderSingleBlock(source, true));
    });
  }

  test("identical output for settled (non-streaming) messages", () => {
    const source = prepareMarkdownForDisplay(SPLITTABLE["mixed everything"]!, { streaming: false });
    expect(splitMarkdownIntoStableBlocks(source)).not.toBeNull();
    expect(renderToStaticMarkup(<MarkdownBody source={source} />)).toBe(renderSingleBlock(source, false));
  });

  test("short source stays single block", () => {
    expect(splitMarkdownIntoStableBlocks("### 标题\n\n正文")).toBeNull();
  });

  test("prefix chunks stay verbatim while the tail grows", () => {
    const full = prepareMarkdownForDisplay(rep(`## 小节 ITEM\n\n${P}\n\n${CODE}`, 10), { streaming: true });
    let previous: string[] | null = null;
    for (let cut = 4000; cut <= full.length; cut += 700) {
      const partial = prepareMarkdownForDisplay(full.slice(0, cut), { streaming: true });
      const chunks = splitMarkdownIntoStableBlocks(partial);
      if (previous && chunks) {
        // 尾块允许变化，已结算的前缀块必须逐字不变，否则 memo 会失效。
        for (let i = 0; i < Math.min(previous.length, chunks.length) - 1; i += 1) {
          expect(chunks[i]).toBe(previous[i]);
        }
      }
      previous = chunks;
    }
  });

  test("open fence is never split mid-block", () => {
    const source = prepareMarkdownForDisplay(`${rep(P, 6)}\n\n\`\`\`ts\nconst a = 1;\nconst b = 2;`, { streaming: true });
    const chunks = splitMarkdownIntoStableBlocks(source);
    if (chunks) {
      const fenceChunks = chunks.filter((chunk) => chunk.includes("```"));
      expect(fenceChunks.length).toBe(1);
      expect(fenceChunks[0]).toContain("const b = 2;");
    }
  });
});