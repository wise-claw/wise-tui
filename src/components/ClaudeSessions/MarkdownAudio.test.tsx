import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { prepareMarkdownForDisplay } from "../../utils/markdownRenderPipeline";
import { ChatRepositoryProvider } from "./chatRepositoryContext";
import { ChatAudioRepositoryContext, localAudioPath, remoteAudioUrl } from "./MarkdownAudio";
import { MarkdownBody } from "./MarkdownElements";

describe("chat audio", () => {
  test("recognizes local files and rejects remote and unsafe schemes", () => {
    expect(localAudioPath("/repo/test%20voice.WAV")).toBe("/repo/test voice.WAV");
    expect(localAudioPath("file:///repo/test.wav")).toBe("/repo/test.wav");
    expect(localAudioPath("sounds/test.mp3")).toBe("sounds/test.mp3");
    expect(localAudioPath("sounds/note.opus")).toBe("sounds/note.opus");
    expect(localAudioPath("https://example.com/test.mp3")).toBeNull();
    expect(localAudioPath("file://remote/test.mp3")).toBeNull();
    expect(localAudioPath("javascript:alert.mp3")).toBeNull();
    expect(localAudioPath("/repo/test.png")).toBeNull();
  });
  test("recognizes remote audio urls with query params and data audio urls", () => {
    expect(remoteAudioUrl("https://cdn.example.com/speech.mp3?token=1")).toBe(
      "https://cdn.example.com/speech.mp3?token=1",
    );
    expect(remoteAudioUrl("data:audio/mpeg;base64,AAAA")).toBe("data:audio/mpeg;base64,AAAA");
    expect(remoteAudioUrl("https://cdn.example.com/file.txt")).toBeNull();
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
  test("renders remote audio links and HTML audio tags as audio players in chat", () => {
    const prepared = prepareMarkdownForDisplay(
      '<audio controls title="语音播报" src="https://cdn.example.com/voice.mp3?v=2"></audio>\n\n[试听](https://cdn.example.com/clip.wav)',
    );
    const html = renderToStaticMarkup(
      <ChatRepositoryProvider repositoryPath="/repo">
        <MarkdownBody source={prepared} />
      </ChatRepositoryProvider>,
    );
    expect(html.match(/<audio\b/g)).toHaveLength(2);
    expect(html).toContain("语音播报");
    expect(html).toContain("https://cdn.example.com/voice.mp3?v=2");
    expect(html).toContain("https://cdn.example.com/clip.wav");
  });
  test("keeps regular markdown links outside chat", () => {
    const html = renderToStaticMarkup(<MarkdownBody source="[音频](output.mp3)" />);
    expect(html).toContain('<a href="output.mp3"');
    expect(html).not.toContain("app-markdown-audio__heading");
  });
});
