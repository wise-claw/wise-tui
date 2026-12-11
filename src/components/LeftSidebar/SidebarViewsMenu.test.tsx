import { describe, expect, test } from "bun:test";
import { formatSidebarViewLabel, SIDEBAR_VIEW_ITEMS } from "./SidebarViewsMenu";

describe("SidebarViewsMenu shortcut labels", () => {
  test("annotates existing shortcuts and leaves items without shortcuts plain", () => {
    expect(SIDEBAR_VIEW_ITEMS.map(formatSidebarViewLabel)).toEqual([
      "源代码管理（⌘G / Ctrl+G）",
      "文件（⌘E / Ctrl+E）",
      "需求（⌥R / Alt+R）",
      "运行面板",
      "会话动态",
      "工作区",
    ]);
  });
});
