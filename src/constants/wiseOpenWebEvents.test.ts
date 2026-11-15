import { describe, expect, test } from "bun:test";
import {
  parseWiseOpenWebPreviewPayload,
  WISE_OPEN_WEB_PREVIEW_EVENT,
} from "./wiseOpenWebEvents";

describe("wise open web preview payload", () => {
  test("事件名与后端 OPEN_WEB_EVENT 一致", () => {
    expect(WISE_OPEN_WEB_PREVIEW_EVENT).toBe("wise-open-web-preview");
  });

  test("http(s) 地址透传并默认聚焦", () => {
    expect(
      parseWiseOpenWebPreviewPayload({
        url: "  https://example.com/a?b=1  ",
        source: "wise-cli",
      }),
    ).toEqual({
      url: "https://example.com/a?b=1",
      focus: true,
      source: "wise-cli",
    });
  });

  test("裸域名补 https、搜索词转搜索、about:blank 保留为新标签页", () => {
    expect(parseWiseOpenWebPreviewPayload({ url: "example.com" })?.url).toBe(
      "https://example.com/",
    );
    expect(parseWiseOpenWebPreviewPayload({ url: "谷歌官网" })?.url).toContain(
      "bing.com/search",
    );
    expect(parseWiseOpenWebPreviewPayload({ url: "about:blank" })?.url).toBe(
      "about:blank",
    );
  });

  test("focus:false 生效，缺失的 source 有兜底", () => {
    expect(parseWiseOpenWebPreviewPayload({ url: "https://example.com", focus: false })).toEqual({
      url: "https://example.com/",
      focus: false,
      source: "wise-cli",
    });
  });

  test("拒绝危险协议、控制字符、超长与非法载荷", () => {
    for (const payload of [
      { url: "javascript:alert(1)" },
      { url: "file:///etc/passwd" },
      { url: "data:text/html,x" },
      { url: "https://example.com/a\nb" },
      { url: `https://example.com/${"a".repeat(2100)}` },
      { url: "   " },
      { url: 42 },
      {},
      null,
      "https://example.com",
    ]) {
      expect(parseWiseOpenWebPreviewPayload(payload)).toBeNull();
    }
  });
});
