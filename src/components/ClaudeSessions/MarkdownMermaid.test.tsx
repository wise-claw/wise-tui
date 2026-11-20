import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatRepositoryProvider } from "./chatRepositoryContext";
import { MarkdownBody } from "./MarkdownElements";
import { localMermaidPath } from "./MarkdownMermaid";

describe("chat mermaid files and blocks", () => {
  test("recognizes local .mmd and .mermaid paths and rejects remote or other files", () => {
    expect(localMermaidPath("docs/arch.mmd")).toBe("docs/arch.mmd");
    expect(localMermaidPath("/repo/flow%20chart.mermaid")).toBe("/repo/flow chart.mermaid");
    expect(localMermaidPath("file:///repo/diagram.mmd")).toBe("/repo/diagram.mmd");
    expect(localMermaidPath("https://example.com/flow.mmd")).toBeNull();
    expect(localMermaidPath("docs/readme.md")).toBeNull();
  });

  test("renders linked .mmd and .mermaid files as flowchart cards in chat", () => {
    const html = renderToStaticMarkup(
      <ChatRepositoryProvider repositoryPath="/repo">
        <MarkdownBody source={"[系统架构图](docs/arch.mmd)\n\n![登录流程](login.mermaid)"} />
      </ChatRepositoryProvider>,
    );
    expect(html.match(/app-markdown-mermaid-file__head/g)).toHaveLength(2);
    expect(html).toContain("系统架构图");
    expect(html).toContain("登录流程");
  });

  test("renders fenced mermaid blocks with init directives and frontmatter as flowchart figures", () => {
    const source = [
      "```mermaid",
      "---",
      "title: 审批流",
      "---",
      "%%{init: {'theme': 'neutral'}}%%",
      "flowchart TD",
      "  A[提交] --> B[审批]",
      "```",
    ].join("\n");
    const html = renderToStaticMarkup(<MarkdownBody source={source} />);
    expect(html).toContain('class="app-markdown-mermaid"');
    expect(html).toContain('aria-label="流程图"');
  });
});
