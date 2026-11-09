import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatAudioRepositoryContext } from "./MarkdownAudio";
import { localVideoPath } from "./MarkdownVideo";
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

  test("keeps local videos as plain markup outside a repository-backed chat", () => {
    const html = renderToStaticMarkup(<MarkdownBody source="![视频](clip.mp4)" />);
    expect(html).toContain('<img src="clip.mp4"');
    expect(html).not.toContain("app-markdown-video");
  });
});