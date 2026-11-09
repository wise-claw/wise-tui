import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatAudioRepositoryContext } from "./MarkdownAudio";
import { localImagePath } from "./MarkdownImage";
import { MarkdownBody } from "./MarkdownElements";

describe("chat image", () => {
  test("recognizes local image files and rejects remote, unsafe and non-image paths", () => {
    expect(localImagePath("/repo/art%20work.PNG")).toBe("/repo/art work.PNG");
    expect(localImagePath("file:///repo/art.png")).toBe("/repo/art.png");
    expect(localImagePath("imgs/art.webp")).toBe("imgs/art.webp");
    expect(localImagePath("https://example.com/art.png")).toBeNull();
    expect(localImagePath("file://remote/art.png")).toBeNull();
    expect(localImagePath("javascript:alert.png")).toBeNull();
    expect(localImagePath("/repo/voice.wav")).toBeNull();
  });

  test("renders local markdown images as cards and keeps remote images inline in chat", () => {
    const html = renderToStaticMarkup(
      <ChatAudioRepositoryContext.Provider value="/repo">
        <MarkdownBody source={'![一只猫](</repo/cat.png>)\n\n![远程](https://example.com/a.png)'} />
      </ChatAudioRepositoryContext.Provider>,
    );
    expect(html).toContain("app-markdown-image");
    expect(html).toContain("一只猫");
    expect(html).toContain('<img src="https://example.com/a.png"');
  });

  test("keeps local images as plain img outside a repository-backed chat", () => {
    const html = renderToStaticMarkup(<MarkdownBody source="![猫](cat.png)" />);
    expect(html).toContain('<img src="cat.png"');
    expect(html).not.toContain("app-markdown-image");
  });
});