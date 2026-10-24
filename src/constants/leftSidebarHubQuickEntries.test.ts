import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LEFT_SIDEBAR_HUB_QUICK_ENTRIES,
  normalizeLeftSidebarHubQuickEntries,
  resolveSavedLeftSidebarHubQuickEntries,
} from "./leftSidebarHubQuickEntries";

describe("normalizeLeftSidebarHubQuickEntries", () => {
  test("defaults to hidden", () => {
    expect(DEFAULT_LEFT_SIDEBAR_HUB_QUICK_ENTRIES).toEqual([]);
    expect(normalizeLeftSidebarHubQuickEntries(undefined)).toEqual([
      ...DEFAULT_LEFT_SIDEBAR_HUB_QUICK_ENTRIES,
    ]);
  });

  test("filters unknown ids and preserves canonical order", () => {
    expect(
      normalizeLeftSidebarHubQuickEntries(["claude-plugins", "invalid", "mcp", "skills", "mcp"]),
    ).toEqual(["mcp", "skills", "claude-plugins"]);
  });
});

test("旧默认配置自动隐藏，手动重新开启与自定义选择保留", () => {
  const previous = ["mcp", "skills", "automation", "assistants"];
  expect(resolveSavedLeftSidebarHubQuickEntries(previous, false)).toEqual([]);
  expect(resolveSavedLeftSidebarHubQuickEntries(previous, true)).toEqual(previous);
  expect(resolveSavedLeftSidebarHubQuickEntries(["mcp"], false)).toEqual(["mcp"]);
});
