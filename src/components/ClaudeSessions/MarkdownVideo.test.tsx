import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { prepareMarkdownForDisplay } from "../../utils/markdownRenderPipeline";
import { ChatRepositoryProvider } from "./chatRepositoryContext";
import { ChatAudioRepositoryContext } from "./MarkdownAudio";
import { localNonInlineVideoPath, localVideoPath, remoteVideoUrl } from "./MarkdownVideo";
import { MarkdownBody } from "./MarkdownElements";

describe("chat video", () => {
  test("recognizes inline local videos and rejects remote, unsafe and non-inline paths", () => {
    expect(localVideoPath("/repo/clip%20one.MP4")).toBe("/repo/clip one.MP4");
    expect(localVideoPath("file:///repo/clip.mp4")).toBe("/repo/clip.mp4");
    expect(localVideoPath("clips/clip.webm")).toBe("clips/clip.webm");
    expect(localVideoPath("https://example.com/clip.mp4")).toBeNull();
    expect(localVideoPath("javascript:alert.mp4")).toBeNull();
    expect(localVideoPath("/repo/clip.mkv")).toBeNull();
    expect(localVideoPath("/repo/art.png")).toBeNull();
    expect(localNonInlineVideoPath("/repo/clip.mkv")).toBe("/repo/clip.mkv");
    expect(localNonInlineVideoPath("/repo/clip.mp4")).toBeNull();
  });

  test("recognizes remote http/https video urls with query strings and data video urls", () => {
    expect(remoteVideoUrl("https://cdn.example.com/demo.mp4?token=abc#t=5")).toBe(
      "https://cdn.example.com/demo.mp4?token=abc#t=5",
    );
    expect(remoteVideoUrl("data:video/mp4;base64,AAAA")).toBe("data:video/mp4;base64,AAAA");
    expect(remoteVideoUrl("https://example.com/page.html")).toBeNull();
    expect(remoteVideoUrl("javascript:alert(1).mp4")).toBeNull();
  });

  test("renders local video markdown images and links as player cards in chat", () => {
    const html = renderToStaticMarkup(
      <ChatAudioRepositoryContext.Provider value="/repo">
        <MarkdownBody source={'![一段视频](</repo/clip.mp4>)\n\n[播放](output.webm)'} />
      </ChatAudioRepositoryContext.Provider>,
    );
    expect(html.match(/app-markdown-video__head/g)).toHaveLength(2);
    expect(html).toContain("一段视频");
    expect(html).toContain("output.webm");
  });

  test("renders remote video urls and HTML video tags as playable video elements in chat", () => {
    const prepared = prepareMarkdownForDisplay(
      '结果如下：\n<video controls title="演示录屏"><source src="https://cdn.example.com/demo.mp4?sig=1" type="video/mp4" /></video>\n\n[另一段](https://cdn.example.com/extra.webm)',
    );
    const html = renderToStaticMarkup(
      <ChatRepositoryProvider repositoryPath="/repo">
        <MarkdownBody source={prepared} />
      </ChatRepositoryProvider>,
    );
    expect(html.match(/<video\b/g)).toHaveLength(2);
    expect(html).toContain("演示录屏");
    expect(html).toContain("https://cdn.example.com/demo.mp4?sig=1");
    expect(html).toContain("https://cdn.example.com/extra.webm");
  });

  test("renders non-inline local videos as fallback cards in chat", () => {
    const html = renderToStaticMarkup(
      <ChatRepositoryProvider repositoryPath="/repo">
        <MarkdownBody source="[录屏文件](demo.mkv)" />
      </ChatRepositoryProvider>,
    );
    expect(html).toContain("app-markdown-video");
    expect(html).toContain("demo.mkv");
  });

  test("keeps local videos as plain markup outside a repository-backed chat", () => {
    const html = renderToStaticMarkup(<MarkdownBody source="![视频](clip.mp4)" />);
    expect(html).toContain('<img src="clip.mp4"');
    expect(html).not.toContain("app-markdown-video");
  });
});