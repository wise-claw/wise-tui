import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement, type ComponentType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const readProjectRelativeFileBase64 = mock(async (_root: string, _relative: string) => "PHN2Zy8+");
const projectFiles = { ...await import("../services/projectRelativeFiles") };
mock.module("../services/projectRelativeFiles", () => ({ ...projectFiles, readProjectRelativeFileBase64 }));

const { createRepositoryMarkdownImageComponent } = await import("./RepositoryMarkdownImage");
const { clearRepositoryMarkdownImageCache, loadRepositoryMarkdownImage } = await import("../utils/repositoryMarkdownImages");

const ROOT = "/repo/ai-agent-book";
const FROM = "docs/chapter1.md";

function ImageComponent(): ComponentType<Record<string, unknown>> {
  return createRepositoryMarkdownImageComponent(ROOT, FROM) as ComponentType<Record<string, unknown>>;
}

function hostImages(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType("img");
}

let renderer: ReactTestRenderer | undefined;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  clearRepositoryMarkdownImageCache();
  readProjectRelativeFileBase64.mockReset();
  readProjectRelativeFileBase64.mockImplementation(async () => "PHN2Zy8+");
});

describe("repository markdown image", () => {
  test("大图缓存按总体积淘汰旧图，重复请求复用最近的结果", async () => {
    const payload = "a".repeat(7 * 1024 * 1024);
    readProjectRelativeFileBase64.mockImplementation(async () => payload);
    const load = (name: string) => loadRepositoryMarkdownImage(ROOT, name, "image/png");
    await load("a.png");
    await load("b.png");
    await load("c.png");
    await load("a.png");
    await load("d.png");
    await load("a.png");
    expect(readProjectRelativeFileBase64).toHaveBeenCalledTimes(4);
    await load("b.png");
    expect(readProjectRelativeFileBase64).toHaveBeenCalledTimes(5);
  });

  test("相对路径 SVG 从仓库读取并内联成 data: URL", async () => {
    const Image = ImageComponent();
    await act(async () => {
      renderer = create(createElement(Image, { src: "images/fig1-1.svg", alt: "图 1-1" }));
      await flush();
    });
    expect(readProjectRelativeFileBase64).toHaveBeenCalledWith(ROOT, "docs/images/fig1-1.svg");
    const img = hostImages(renderer!)[0];
    expect(img?.props.src).toBe("data:image/svg+xml;base64,PHN2Zy8+");
    expect(img?.props.alt).toBe("图 1-1");
    // hast 的 node 不能落到 DOM 上。
    expect(img?.props.node).toBeUndefined();
  });

  test("外链图片保持原样，不读仓库文件", async () => {
    const Image = ImageComponent();
    await act(async () => {
      renderer = create(createElement(Image, { src: "https://example.com/a.png", alt: "远程" }));
      await flush();
    });
    expect(readProjectRelativeFileBase64).not.toHaveBeenCalled();
    expect(hostImages(renderer!)[0]?.props.src).toBe("https://example.com/a.png");
  });

  test("读不到文件时给出仓库相对路径，便于定位缺失配图", async () => {
    readProjectRelativeFileBase64.mockImplementation(async () => {
      throw new Error("文件不存在");
    });
    const Image = ImageComponent();
    await act(async () => {
      renderer = create(createElement(Image, { src: "images/missing.svg", alt: "缺失" }));
      await flush();
    });
    const html = JSON.stringify(renderer!.toJSON());
    expect(html).toContain("图片无法显示：docs/images/missing.svg");
    expect(hostImages(renderer!)).toHaveLength(0);
  });

  test("src 切换后重新读取，不吃掉旧图片的结果", async () => {
    const Image = ImageComponent();
    await act(async () => {
      renderer = create(createElement(Image, { src: "images/a.svg" }));
      await flush();
    });
    expect(hostImages(renderer!)[0]?.props.src).toContain("svg+xml");
    await act(async () => {
      renderer!.update(createElement(Image, { src: "images/b.png" }));
      await flush();
    });
    expect(readProjectRelativeFileBase64).toHaveBeenCalledWith(ROOT, "docs/images/b.png");
    expect(hostImages(renderer!)[0]?.props.src).toBe("data:image/png;base64,PHN2Zy8+");
  });
});
