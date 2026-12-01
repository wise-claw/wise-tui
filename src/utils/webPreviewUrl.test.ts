import { describe, expect, test } from "bun:test";
import {
  clampWebPreviewZoom,
  createWebPreviewNewTabUrl,
  createWebPreviewTabId,
  isLocalHtmlFileUrl,
  isWebPreviewBlankUrl,
  isWebPreviewUrl,
  localHtmlPathToFileUrl,
  normalizeWebPreviewInput,
  webPreviewHostname,
  webPreviewSearchUrl,
  webPreviewTabLabel,
  WEB_PREVIEW_ZOOM_DEFAULT,
  WEB_PREVIEW_ZOOM_MAX,
  WEB_PREVIEW_ZOOM_MIN,
} from "./webPreviewUrl";

describe("normalizeWebPreviewInput", () => {
  test("显式 http(s) 地址归一化（补尾斜杠 / 去空白）", () => {
    expect(normalizeWebPreviewInput("https://example.com")).toBe("https://example.com/");
    expect(normalizeWebPreviewInput("  http://example.com/a?b=1#c  ")).toBe(
      "http://example.com/a?b=1#c",
    );
    expect(normalizeWebPreviewInput("HTTPS://EXAMPLE.com/Path")).toBe(
      "https://example.com/Path",
    );
  });

  test("裸主机补 https，本地主机补 http", () => {
    expect(normalizeWebPreviewInput("example.com")).toBe("https://example.com/");
    expect(normalizeWebPreviewInput("example.com/path?q=1")).toBe(
      "https://example.com/path?q=1",
    );
    expect(normalizeWebPreviewInput("//example.com/x")).toBe("https://example.com/x");
    expect(normalizeWebPreviewInput("localhost")).toBe("http://localhost/");
    expect(normalizeWebPreviewInput("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeWebPreviewInput("127.0.0.1:8080/dev")).toBe("http://127.0.0.1:8080/dev");
    expect(normalizeWebPreviewInput("0.0.0.0:3000")).toBe("http://0.0.0.0:3000/");
    expect(normalizeWebPreviewInput("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(normalizeWebPreviewInput("sub.localhost:3000")).toBe("http://sub.localhost:3000/");
  });

  test("非地址输入转必应搜索", () => {
    expect(normalizeWebPreviewInput("rust")).toBe(webPreviewSearchUrl("rust"));
    expect(normalizeWebPreviewInput("foo bar")).toBe(webPreviewSearchUrl("foo bar"));
    expect(normalizeWebPreviewInput("如何 使用 tauri")).toBe(
      webPreviewSearchUrl("如何 使用 tauri"),
    );
  });

  test("新标签页地址原样保留", () => {
    expect(normalizeWebPreviewInput("about:blank")).toBe("about:blank");
    expect(normalizeWebPreviewInput(" about:blank#wabc-1 ")).toBe("about:blank#wabc-1");
  });

  test("危险 / 不支持的协议与空输入返回 null", () => {
    expect(normalizeWebPreviewInput("")).toBeNull();
    expect(normalizeWebPreviewInput("   ")).toBeNull();
    expect(normalizeWebPreviewInput("file:///etc/passwd")).toBeNull();
    expect(normalizeWebPreviewInput("javascript:alert(1)")).toBeNull();
    expect(normalizeWebPreviewInput("ftp://example.com")).toBeNull();
    expect(normalizeWebPreviewInput("tauri://localhost")).toBeNull();
    expect(normalizeWebPreviewInput("data:text/html,hi")).toBeNull();
    expect(normalizeWebPreviewInput("https://")).toBeNull();
  });
});

describe("isWebPreviewUrl", () => {
  test("识别 http(s) 与新标签页地址", () => {
    expect(isWebPreviewUrl("https://a.dev")).toBe(true);
    expect(isWebPreviewUrl(" HTTP://a.dev ")).toBe(true);
    expect(isWebPreviewUrl("about:blank")).toBe(true);
    expect(isWebPreviewUrl("about:blank#wabc-1")).toBe(true);
    expect(isWebPreviewUrl("example.com")).toBe(false);
    expect(isWebPreviewUrl("src/a.ts")).toBe(false);
    expect(isWebPreviewUrl("file:///x")).toBe(false);
    expect(isWebPreviewUrl("about:srcdoc")).toBe(false);
  });
});

describe("createWebPreviewNewTabUrl / isWebPreviewBlankUrl", () => {
  test("每次生成唯一 blank 地址（多开新标签页互不串状态）", () => {
    const a = createWebPreviewNewTabUrl();
    const b = createWebPreviewNewTabUrl();
    expect(a).not.toBe(b);
    expect(isWebPreviewBlankUrl(a)).toBe(true);
    expect(isWebPreviewBlankUrl(b)).toBe(true);
    expect(isWebPreviewUrl(a)).toBe(true);
    expect(normalizeWebPreviewInput(a)).toBe(a);
  });

  test("blank 判定不含其它 about / http 地址", () => {
    expect(isWebPreviewBlankUrl("about:blank")).toBe(true);
    expect(isWebPreviewBlankUrl("about:srcdoc")).toBe(false);
    expect(isWebPreviewBlankUrl("https://a.dev/")).toBe(false);
  });
});

describe("clampWebPreviewZoom", () => {
  test("上下限与默认值", () => {
    expect(clampWebPreviewZoom(0.1)).toBe(WEB_PREVIEW_ZOOM_MIN);
    expect(clampWebPreviewZoom(9)).toBe(WEB_PREVIEW_ZOOM_MAX);
    expect(clampWebPreviewZoom(Number.NaN)).toBe(WEB_PREVIEW_ZOOM_DEFAULT);
    expect(clampWebPreviewZoom(1.25)).toBe(1.25);
  });

  test("浮点步进舍入到两位小数", () => {
    expect(clampWebPreviewZoom(1 + 0.1 + 0.1 + 0.1)).toBe(1.3);
  });
});

describe("createWebPreviewTabId", () => {
  test("ASCII 安全且唯一（后端 label 字符集闸门）", () => {
    const a = createWebPreviewTabId();
    const b = createWebPreviewTabId();
    expect(a).not.toBe(b);
    expect(/^[a-z0-9-]+$/.test(a)).toBe(true);
    expect(`web-preview-${a}`.length).toBeLessThanOrEqual(100);
  });
});

describe("webPreviewHostname / webPreviewTabLabel", () => {
  test("主机名提取与非法输入回退", () => {
    expect(webPreviewHostname("https://a.b.c/x?y=1")).toBe("a.b.c");
    expect(webPreviewHostname("not a url")).toBe("not a url");
  });

  test("标签名优先标题，回退主机名或本地 HTML 文件名", () => {
    expect(webPreviewTabLabel({ title: "Example 标题", url: "https://a.dev/x" })).toBe(
      "Example 标题",
    );
    expect(webPreviewTabLabel({ title: "   ", url: "https://a.dev/x" })).toBe("a.dev");
    expect(webPreviewTabLabel({ title: "", url: "https://a.dev/x" })).toBe("a.dev");
    expect(webPreviewTabLabel({ title: "", url: "about:blank#wabc-1" })).toBe("新标签页");
    expect(webPreviewTabLabel({ title: "Example", url: "about:blank" })).toBe("Example");
    expect(webPreviewTabLabel({ title: "", url: "file:///Users/demo/wise-mascot-showcase.html" })).toBe(
      "wise-mascot-showcase.html",
    );
  });
});

describe("local HTML file URL support", () => {
  test("仅识别 .html / .htm 本地文件地址，继续拒绝任意 file://", () => {
    const fileUrl = localHtmlPathToFileUrl("/Users/sjl/wise-tui", "design/wise-mascot-showcase.html");
    expect(fileUrl).toBe("file:///Users/sjl/wise-tui/design/wise-mascot-showcase.html");
    expect(isLocalHtmlFileUrl(fileUrl!)).toBe(true);
    expect(isWebPreviewUrl(fileUrl!)).toBe(true);
    expect(normalizeWebPreviewInput(fileUrl!)).toBe(fileUrl);
    expect(localHtmlPathToFileUrl("/Users/sjl/wise-tui", "src/index.ts")).toBeNull();
    expect(isLocalHtmlFileUrl("file:///etc/passwd")).toBe(false);
  });
});