import { describe, expect, test } from "bun:test";
import {
  parseWiseOpenWebPreviewPayload,
  parseWiseReloadWebPreviewPayload,
  WISE_OPEN_WEB_PREVIEW_EVENT,
  WISE_RELOAD_WEB_PREVIEW_EVENT,
} from "./wiseOpenWebEvents";

describe("wise open web preview payload", () => {
  test("事件名与后端 OPEN_WEB_EVENT / RELOAD_WEB_EVENT 一致", () => {
    expect(WISE_OPEN_WEB_PREVIEW_EVENT).toBe("wise-open-web-preview");
    expect(WISE_RELOAD_WEB_PREVIEW_EVENT).toBe("wise-reload-web-preview");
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
      reload: false,
      source: "wise-cli",
    });
  });

  test("支持 reload 与 intervalSeconds 参数", () => {
    expect(
      parseWiseOpenWebPreviewPayload({
        url: "localhost:5173",
        reload: true,
        intervalSeconds: 10,
        focus: false,
      }),
    ).toEqual({
      url: "http://localhost:5173/",
      focus: false,
      reload: true,
      intervalSeconds: 10,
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
      reload: false,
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

describe("wise reload web preview payload", () => {
  test("空对象默认刷新当前活跃页且不抢焦点", () => {
    expect(parseWiseReloadWebPreviewPayload({})).toEqual({
      all: false,
      focus: false,
      reload: true,
      source: "wise-cli",
    });
  });

  test("intervalSeconds=0 关闭自动刷新且默认不额外触发一次刷新", () => {
    expect(parseWiseReloadWebPreviewPayload({ intervalSeconds: 0 })).toEqual({
      all: false,
      focus: false,
      reload: false,
      intervalSeconds: null,
      source: "wise-cli",
    });
  });

  test("支持 url、all、focus 与 interval 别名", () => {
    expect(
      parseWiseReloadWebPreviewPayload({
        url: "localhost:3000",
        all: true,
        focus: true,
        interval: 15,
      }),
    ).toEqual({
      url: "http://localhost:3000/",
      all: true,
      focus: true,
      reload: true,
      intervalSeconds: 15,
      source: "wise-cli",
    });
  });

  test("拒绝危险协议与非法 url 类型", () => {
    expect(parseWiseReloadWebPreviewPayload({ url: "javascript:alert(1)" })).toBeNull();
    expect(parseWiseReloadWebPreviewPayload({ url: 123 })).toBeNull();
    expect(parseWiseReloadWebPreviewPayload(null)).toBeNull();
  });
});
