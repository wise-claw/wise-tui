import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatAudioRepositoryContext, localAudioPath } from "./MarkdownAudio";
import { MarkdownBody } from "./MarkdownElements";

describe("chat audio", () => {
  test("recognizes local files and rejects remote and unsafe schemes", () => {
    expect(localAudioPath("/repo/test%20voice.WAV")).toBe("/repo/test voice.WAV");
    expect(localAudioPath("file:///repo/test.wav")).toBe("/repo/test.wav");
    expect(localAudioPath("sounds/test.mp3")).toBe("sounds/test.mp3");
    expect(localAudioPath("https://example.com/test.mp3")).toBeNull();
    expect(localAudioPath("file://remote/test.mp3")).toBeNull();
    expect(localAudioPath("javascript:alert.mp3")).toBeNull();
    expect(localAudioPath("/repo/test.png")).toBeNull();
  });
  test("renders markdown audio images and links as players in chat", () => {
    const html = renderToStaticMarkup(<ChatAudioRepositoryContext.Provider value="/repo">
      <MarkdownBody source={'![播放语音](</repo/voice file.wav>)\n\n[音频](output.mp3)\n\n![图片](image.png)'} />
    </ChatAudioRepositoryContext.Provider>);
    expect(html.match(/app-markdown-audio__heading/g)).toHaveLength(2);
    expect(html).toContain("voice file.wav");
    expect(html).toContain("output.mp3");
    expect(html).toContain("app-markdown-image");
    expect(html).not.toContain('<img src="image.png"');
  });
  test("keeps regular markdown links outside chat", () => {
    const html = renderToStaticMarkup(<MarkdownBody source="[音频](output.mp3)" />);
    expect(html).toContain('<a href="output.mp3"');
    expect(html).not.toContain("app-markdown-audio__heading");
  });
});
