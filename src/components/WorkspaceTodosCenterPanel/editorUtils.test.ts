import { describe, expect, test } from "bun:test";
import {
  buildDueDatePresets,
  countEditorCharacters,
  deriveFallbackTitleFromMarkdown,
  dueAtToLocalInput,
  localInputToDueAt,
} from "./editorUtils";

describe("deriveFallbackTitleFromMarkdown", () => {
  test("extracts plain text first line", () => {
    expect(deriveFallbackTitleFromMarkdown("补充学习资料\n第二行")).toBe("补充学习资料");
  });

  test("strips heading markers and leading empty lines", () => {
    expect(deriveFallbackTitleFromMarkdown("\n\n  ## 季度复盘计划 \n正文")).toBe("季度复盘计划");
  });

  test("strips bold, links, list markers, and task checkboxes", () => {
    expect(deriveFallbackTitleFromMarkdown("- [ ] **重点**：查看 [设计稿](https://example.com)")).toBe(
      "重点：查看 设计稿",
    );
  });

  test("skips image-only lines and returns fallback when empty", () => {
    expect(
      deriveFallbackTitleFromMarkdown("![截图](data:image/png;base64,abc123)\n\n实际标题"),
    ).toBe("实际标题");
    expect(deriveFallbackTitleFromMarkdown("![截图](data:image/png;base64,abc123)")).toBe("无标题");
    expect(deriveFallbackTitleFromMarkdown('<img src="data:image/png;base64,abc" />')).toBe("无标题");
    expect(deriveFallbackTitleFromMarkdown("   \n\t  ")).toBe("无标题");
  });

  test("truncates long lines to 80 characters", () => {
    const longLine = "测".repeat(120);
    expect(deriveFallbackTitleFromMarkdown(longLine)).toHaveLength(80);
  });
});

describe("countEditorCharacters", () => {
  test("counts Chinese and English characters ignoring whitespace", () => {
    expect(countEditorCharacters("你好 世界\nHello\tAI")).toBe(11);
  });

  test("strips markdown and html base64 images so counts stay accurate", () => {
    const hugeBase64 = "A".repeat(2000);
    const md = `前文 ![图](data:image/png;base64,${hugeBase64}) <img src="data:image/jpeg;base64,${hugeBase64}" width="300" /> 后文`;
    expect(countEditorCharacters(md)).toBe(4);
  });

  test("returns 0 for empty or image-only input", () => {
    expect(countEditorCharacters("")).toBe(0);
    expect(countEditorCharacters("![图](/Users/demo/a.png)")).toBe(0);
  });
});

describe("buildDueDatePresets", () => {
  test("returns 4 unique chronological local datetime presets in the morning", () => {
    const morning = new Date(2026, 11, 31, 9, 30, 0, 0).getTime(); // Thursday morning
    const presets = buildDueDatePresets(morning);
    expect(presets).toHaveLength(4);
    expect(presets[0]?.label).toBe("今天 18:00");
    expect(presets[1]?.label).toBe("明天 10:00");
    for (let i = 0; i < presets.length; i += 1) {
      const preset = presets[i]!;
      expect(preset.timestamp).toBeGreaterThan(morning);
      expect(preset.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      expect(localInputToDueAt(preset.value)).toBe(preset.timestamp);
      if (i > 0) {
        expect(preset.timestamp).toBeGreaterThan(presets[i - 1]!.timestamp);
      }
    }
  });

  test("returns 4 unique chronological presets in the late evening", () => {
    const lateEvening = new Date(2026, 11, 31, 21, 15, 0, 0).getTime(); // Thursday 21:15
    const presets = buildDueDatePresets(lateEvening);
    expect(presets).toHaveLength(4);
    expect(presets[0]?.label).toBe("今晚 22:00");
    for (let i = 1; i < presets.length; i += 1) {
      expect(presets[i]!.timestamp).toBeGreaterThan(presets[i - 1]!.timestamp);
    }
  });

  test("returns 4 unique chronological presets past 22:00 including Sunday night", () => {
    const sunNight = new Date(2026, 11, 27, 23, 30, 0, 0).getTime(); // Sunday 23:30
    const presets = buildDueDatePresets(sunNight);
    expect(presets).toHaveLength(4);
    expect(presets[0]?.label).toBe("明天 10:00");
    for (let i = 0; i < presets.length; i += 1) {
      expect(presets[i]!.timestamp).toBeGreaterThan(sunNight);
      expect(dueAtToLocalInput(presets[i]!.timestamp)).toBe(presets[i]!.value);
      if (i > 0) {
        expect(presets[i]!.timestamp).toBeGreaterThan(presets[i - 1]!.timestamp);
      }
    }
  });
});
