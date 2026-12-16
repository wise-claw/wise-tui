import { beforeEach, describe, expect, test } from "bun:test";
import {
  __resetWebPreviewControlForTest,
  consumePendingWebPreviewAutoRefresh,
  dispatchWiseReloadWebRequest,
  handleWiseOpenWebRequest,
  registerWebPreviewSurface,
} from "./webPreviewControl";

function createMockSurface(options: {
  tabId: string;
  url: string;
  initialUrl?: string;
  active?: boolean;
}) {
  let reloadCount = 0;
  let interval: number | null | undefined = undefined;
  const unregister = registerWebPreviewSurface({
    tabId: options.tabId,
    getUrl: () => options.url,
    getInitialUrl: () => options.initialUrl ?? options.url,
    isActive: () => options.active ?? false,
    reload: () => {
      reloadCount += 1;
    },
    setAutoRefreshSeconds: (secs) => {
      interval = secs;
    },
  });
  return {
    unregister,
    get reloadCount() {
      return reloadCount;
    },
    get interval() {
      return interval;
    },
  };
}

describe("webPreviewControl", () => {
  beforeEach(() => {
    __resetWebPreviewControlForTest();
  });

  test("wise reload 无参数时优先刷新活跃的非空白标签页", () => {
    const blank = createMockSurface({ tabId: "t0", url: "about:blank#1", active: true });
    const inactive = createMockSurface({
      tabId: "t1",
      url: "https://www.baidu.com/",
      active: false,
    });
    const active = createMockSurface({
      tabId: "t2",
      url: "http://localhost:5173/",
      active: true,
    });

    const res = dispatchWiseReloadWebRequest({
      all: false,
      focus: false,
      reload: true,
      intervalSeconds: 10,
      source: "wise-cli",
    });

    expect(res).toEqual({ affected: 1, openedNew: false });
    expect(blank.reloadCount).toBe(0);
    expect(inactive.reloadCount).toBe(0);
    expect(active.reloadCount).toBe(1);
    expect(active.interval).toBe(10);
  });

  test("wise reload --all 刷新全部非空白标签页并关闭自动刷新", () => {
    const a = createMockSurface({ tabId: "a", url: "https://a.example.com/" });
    const b = createMockSurface({ tabId: "b", url: "https://b.example.com/" });

    const res = dispatchWiseReloadWebRequest({
      all: true,
      focus: false,
      reload: false,
      intervalSeconds: null,
      source: "wise-cli",
    });

    expect(res).toEqual({ affected: 2, openedNew: false });
    expect(a.reloadCount).toBe(0);
    expect(b.reloadCount).toBe(0);
    expect(a.interval).toBeNull();
    expect(b.interval).toBeNull();
  });

  test("wise reload 指定未打开的 URL 时自动打开并暂存自动刷新间隔", () => {
    const opened: string[] = [];
    const res = dispatchWiseReloadWebRequest(
      {
        url: "http://localhost:5173/",
        all: false,
        focus: false,
        reload: true,
        intervalSeconds: 5,
        source: "wise-cli",
      },
      (url) => opened.push(url),
    );

    expect(res).toEqual({ affected: 1, openedNew: true });
    expect(opened).toEqual(["http://localhost:5173/"]);
    expect(consumePendingWebPreviewAutoRefresh("http://localhost:5173")).toBe(5);
    expect(consumePendingWebPreviewAutoRefresh("http://localhost:5173")).toBeUndefined();
  });

  test("wise open --reload --interval 对已打开标签页原地刷新并设置自动刷新", () => {
    const existing = createMockSurface({
      tabId: "t1",
      url: "https://www.baidu.com/",
      active: false,
    });
    const opened: string[] = [];

    const res = handleWiseOpenWebRequest(
      {
        url: "https://www.baidu.com/",
        focus: true,
        reload: true,
        intervalSeconds: 30,
        source: "wise-cli",
      },
      (url) => opened.push(url),
    );

    expect(res).toEqual({ matchedExisting: 1 });
    expect(opened).toEqual(["https://www.baidu.com/"]);
    expect(existing.reloadCount).toBe(1);
    expect(existing.interval).toBe(30);
  });

  test("wise open 刷新当前路由，不重复打开已跳转的活跃标签页或刷新相似地址", () => {
    const url = "https://example.test/Orders?id=A#details";
    const target = createMockSurface({ tabId: "here", url, initialUrl: "https://example.test/", active: true });
    const other = [url.toLowerCase(), url.replace("#details", "#edit"), "https://example.test/else"]
      .map((address, i) => createMockSurface({ tabId: String(i), url: address, initialUrl: url }));
    const opened: string[] = [];
    const result = handleWiseOpenWebRequest(
      { url, focus: true, reload: true, source: "wise-cli" },
      (address) => opened.push(address),
    );
    expect(result.matchedExisting).toBe(1);
    expect(target.reloadCount).toBe(1);
    expect(other.map((surface) => surface.reloadCount)).toEqual([0, 0, 0]);
    expect(opened).toEqual([]);
  });
});
