import { describe, expect, test } from "bun:test";
import { resizeSidebarSectionHeight } from "./sectionResize";

describe("侧栏顶部边界调高", () => {
  test("上拖增高，下拖缩小", () => {
    expect(resizeSidebarSectionHeight(180, -60, 400)).toBe(240);
    expect(resizeSidebarSectionHeight(180, 60, 400)).toBe(120);
  });
  test("保留最小内容高度并限制在可用空间", () => {
    expect(resizeSidebarSectionHeight(180, 300, 400)).toBe(52);
    expect(resizeSidebarSectionHeight(180, -500, 320)).toBe(320);
  });
});
