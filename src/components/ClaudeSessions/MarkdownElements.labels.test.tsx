import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownBody, markdownLabelTone, parseMarkdownLabel } from "./MarkdownElements";

function render(source: string): string {
  return renderToStaticMarkup(<MarkdownBody source={source} />);
}

describe("markdown inline labels", () => {
  test("recognizes short colon-terminated labels only", () => {
    expect(parseMarkdownLabel("最新旗舰：")).toEqual({ body: "最新旗舰", colon: "：" });
    expect(parseMarkdownLabel("Key results:")).toEqual({ body: "Key results", colon: ":" });
    expect(parseMarkdownLabel("非常重要")).toBeNull();
    expect(parseMarkdownLabel("含：冒号但在中间")).toBeNull();
    expect(parseMarkdownLabel("这句话明显超过标签长度上限所以不该被当作标签：")).toBeNull();
    expect(parseMarkdownLabel("带\n换行的标签：")).toBeNull();
  });

  test("renders colon-terminated bold as a tinted label chip instead of strong", () => {
    const html = render("- **最新旗舰：** 2026-11-09 发布的 Claude Fable 5.2");
    expect(html).toContain('class="app-markdown-label"');
    expect(html).toContain(`data-tone="${markdownLabelTone("最新旗舰：")}"`);
    expect(html).toContain("app-markdown-label__colon");
    // 标签本身不再是 <strong>，避免整段又粗又黑。
    expect(html).not.toContain("<strong>最新旗舰");
  });

  test("keeps plain emphasis and long sentences as strong", () => {
    expect(render("这是**非常重要的结论**。")).toContain("<strong>非常重要的结论</strong>");
    const longLabel = "**这句话明显超过标签长度上限所以不该被当作标签：**";
    expect(render(longLabel)).toContain("<strong>");
    expect(render(longLabel)).not.toContain("app-markdown-label");
  });

  test("keeps label tones stable per text and within the palette", () => {
    expect(markdownLabelTone("最新旗舰：")).toBe(markdownLabelTone("最新旗舰："));
    for (const label of ["最新旗舰：", "关键跑分：", "效率与价格：", "注意："]) {
      const tone = markdownLabelTone(label);
      expect(tone).toBeGreaterThanOrEqual(0);
      expect(tone).toBeLessThan(4);
    }
  });

  test("does not duplicate the colon when the label contains inline markup", () => {
    const html = render("**注意 *重要*：** 这段要复核");
    expect(html).toContain("app-markdown-label");
    expect(html).not.toContain("：：");
  });
});
