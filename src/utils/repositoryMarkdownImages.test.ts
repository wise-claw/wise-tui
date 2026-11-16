import { describe, expect, test } from "bun:test";
import {
  isInlineImageDataUrl,
  repositoryMarkdownImageMime,
  resolveRepositoryMarkdownImage,
} from "./repositoryMarkdownImages";

describe("repository markdown image references", () => {
  test("相对当前 md 目录解析本地图片，SVG 也能识别", () => {
    expect(resolveRepositoryMarkdownImage("docs/chapter1.md", "images/fig1-1.svg")).toEqual({
      relativePath: "docs/images/fig1-1.svg",
      mime: "image/svg+xml",
    });
    expect(resolveRepositoryMarkdownImage("index.md", "images/fig1-1.svg")).toEqual({
      relativePath: "images/fig1-1.svg",
      mime: "image/svg+xml",
    });
    expect(resolveRepositoryMarkdownImage("docs/guide.md", "../assets/a.PNG?v=2#frag")).toEqual({
      relativePath: "assets/a.PNG",
      mime: "image/png",
    });
    expect(resolveRepositoryMarkdownImage("docs/guide.md", "/images/root.webp")).toEqual({
      relativePath: "images/root.webp",
      mime: "image/webp",
    });
  });

  test("外链、锚点、内联图片、越界路径与非图片文件不进入仓库读取通道", () => {
    const from = "docs/chapter1.md";
    for (const src of [
      "https://example.com/a.png",
      "http://example.com/a.svg",
      "//cdn.example.com/a.png",
      "data:image/png;base64,AAAA",
      "file:///etc/passwd.png",
      "#anchor",
      "../../secret.png",
      "notes.pdf",
      "",
    ]) {
      expect(resolveRepositoryMarkdownImage(from, src)).toBeNull();
    }
    expect(resolveRepositoryMarkdownImage(from, undefined)).toBeNull();
  });

  test("MIME 仅覆盖受支持的图片扩展名", () => {
    expect(repositoryMarkdownImageMime("a.svg")).toBe("image/svg+xml");
    expect(repositoryMarkdownImageMime("a.jpg")).toBe("image/jpeg");
    expect(repositoryMarkdownImageMime("a.avif")).toBe("image/avif");
    expect(repositoryMarkdownImageMime("a.excalidraw")).toBeNull();
    expect(repositoryMarkdownImageMime("a")).toBeNull();
  });

  test("内联 data URL 白名单严格限定 image/* + base64", () => {
    expect(isInlineImageDataUrl("data:image/svg+xml;base64,PHN2Zy8=")).toBe(true);
    expect(isInlineImageDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isInlineImageDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    expect(isInlineImageDataUrl("data:image/svg+xml,<svg onload='alert(1)'>")).toBe(false);
    expect(isInlineImageDataUrl("javascript:alert(1)")).toBe(false);
  });
});
