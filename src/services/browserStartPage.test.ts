import { beforeEach, describe, expect, test } from "bun:test";
import {
  BROWSER_START_PAGE_DEFAULT_SETTINGS,
  DEFAULT_BROWSER_SHORTCUTS,
  clearBrowserHistory,
  formatBrowserVisitTime,
  loadBrowserHistory,
  loadBrowserShortcuts,
  loadBrowserStartPageSettings,
  normalizeBrowserShortcuts,
  normalizeBrowserStartPageSettings,
  recordBrowserVisit,
  resolveStartPageInput,
  saveBrowserShortcuts,
  saveBrowserStartPageSettings,
  updateBrowserVisitTitle,
} from "./browserStartPage";

function mockLocalStorage(): void {
  const store: Record<string, string> = {};
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        for (const key of Object.keys(store)) delete store[key];
      },
    },
    configurable: true,
  });
}

describe("browserStartPage", () => {
  beforeEach(() => {
    mockLocalStorage();
  });

  test("settings normalize falls back for invalid payloads", () => {
    expect(normalizeBrowserStartPageSettings(null)).toEqual(BROWSER_START_PAGE_DEFAULT_SETTINGS);
    expect(normalizeBrowserStartPageSettings([1, 2])).toEqual(BROWSER_START_PAGE_DEFAULT_SETTINGS);
    const normalized = normalizeBrowserStartPageSettings({
      engine: "nope",
      backdrop: "neon",
      accentHue: 999,
      motion: "yes",
      showClock: false,
    });
    expect(normalized.engine).toBe("bing");
    expect(normalized.backdrop).toBe("aurora");
    expect(normalized.accentHue).toBe(360);
    expect(normalized.motion).toBe(true);
    expect(normalized.showClock).toBe(false);
  });

  test("settings save/load roundtrip", () => {
    saveBrowserStartPageSettings({ ...BROWSER_START_PAGE_DEFAULT_SETTINGS, engine: "google", accentHue: 160 });
    const loaded = loadBrowserStartPageSettings();
    expect(loaded.engine).toBe("google");
    expect(loaded.accentHue).toBe(160);
  });

  test("shortcuts default seed and normalize", () => {
    expect(loadBrowserShortcuts()).toEqual(DEFAULT_BROWSER_SHORTCUTS);
    const normalized = normalizeBrowserShortcuts([
      { id: "a", name: "Example", url: "https://example.com", hue: 10 },
      { id: "b", name: "Bad", url: "javascript:alert(1)" },
      { id: "c", name: "", url: "https://empty-name.dev" },
      { id: "d", name: "Dup", url: "https://example.com" },
      null,
    ]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]!.url).toBe("https://example.com");
  });

  test("shortcuts save/load roundtrip", () => {
    const custom = [{ id: "x", name: "Wise", url: "https://wise.dev", hue: 200 }];
    saveBrowserShortcuts(custom);
    expect(loadBrowserShortcuts()).toEqual(custom);
  });

  test("resolveStartPageInput routes urls and engine searches", () => {
    expect(resolveStartPageInput("github.com", "bing")).toBe("https://github.com/");
    expect(resolveStartPageInput("https://example.dev/a?b=1", "baidu")).toBe("https://example.dev/a?b=1");
    expect(resolveStartPageInput("localhost:5173", "google")).toBe("http://localhost:5173/");
    expect(resolveStartPageInput("你好 世界", "baidu")).toBe(
      `https://www.baidu.com/s?wd=${encodeURIComponent("你好 世界")}`,
    );
    expect(resolveStartPageInput("rust async", "google")).toBe(
      `https://www.google.com/search?q=${encodeURIComponent("rust async")}`,
    );
    expect(resolveStartPageInput("rust async", "bing")).toBe(
      `https://www.bing.com/search?q=${encodeURIComponent("rust async")}`,
    );
    expect(resolveStartPageInput("   ", "bing")).toBeNull();
    expect(resolveStartPageInput("about:blank", "bing")).toBeNull();
    expect(resolveStartPageInput("ftp://x.dev", "bing")).toBeNull();
  });

  test("history dedupes, caps and updates titles", () => {
    recordBrowserVisit("https://a.dev", "A");
    recordBrowserVisit("https://b.dev", "B");
    recordBrowserVisit("https://a.dev", "A2");
    let history = loadBrowserHistory();
    expect(history).toHaveLength(2);
    expect(history[0]!.url).toBe("https://a.dev");
    expect(history[0]!.title).toBe("A2");

    updateBrowserVisitTitle("https://a.dev", "A3");
    history = loadBrowserHistory();
    expect(history[0]!.title).toBe("A3");
    updateBrowserVisitTitle("https://missing.dev", "Nope");
    expect(loadBrowserHistory()).toHaveLength(2);

    for (let index = 0; index < 30; index += 1) {
      recordBrowserVisit(`https://site-${index}.dev`);
    }
    history = loadBrowserHistory();
    expect(history).toHaveLength(24);
    expect(history[0]!.url).toBe("https://site-29.dev");

    recordBrowserVisit("about:blank");
    expect(loadBrowserHistory()).toHaveLength(24);

    clearBrowserHistory();
    expect(loadBrowserHistory()).toEqual([]);
  });

  test("formatBrowserVisitTime buckets", () => {
    const now = Date.now();
    expect(formatBrowserVisitTime(now - 30_000, now)).toBe("刚刚");
    expect(formatBrowserVisitTime(now - 5 * 60_000, now)).toBe("5 分钟前");
    expect(formatBrowserVisitTime(now - 3 * 3_600_000, now)).toBe("3 小时前");
    expect(formatBrowserVisitTime(now - 2 * 86_400_000, now)).toBe("2 天前");
    const old = new Date(2026, 0, 5).getTime();
    expect(formatBrowserVisitTime(old, now)).toBe("1月5日");
  });
});
