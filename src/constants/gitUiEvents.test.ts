import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  matchGitPopoverToggleShortcut,
  requestTopbarGitPopoverToggle,
  WISE_TOPBAR_GIT_POPOVER_TOGGLE,
} from "./gitUiEvents";

const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
let dom: Window;

beforeEach(() => {
  dom = new Window();
  for (const key of ["window", "CustomEvent"]) {
    saved.set(key, globals[key]);
    globals[key] = (dom as unknown as Record<string, unknown>)[key];
  }
});

afterEach(() => {
  for (const [key, value] of saved) globals[key] = value;
  saved.clear();
  dom.happyDOM.cancelAsync();
});

function key(overrides: Record<string, unknown> = {}) {
  return {
    code: "KeyG",
    key: "g",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    repeat: false,
    ...overrides,
  } as Parameters<typeof matchGitPopoverToggleShortcut>[0];
}

test("⌘G / Ctrl+G 精确匹配，⇧⌘G、⌥G、输入法组合与重复按下不触发", () => {
  expect(matchGitPopoverToggleShortcut(key())).toBe(true);
  expect(matchGitPopoverToggleShortcut(key({ metaKey: false, ctrlKey: true }))).toBe(true);
  expect(matchGitPopoverToggleShortcut(key({ key: "G" }))).toBe(true);
  expect(matchGitPopoverToggleShortcut(key({ code: "", key: "g" }))).toBe(true);
  expect(matchGitPopoverToggleShortcut(key({ shiftKey: true }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ metaKey: false, ctrlKey: true, shiftKey: true }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ altKey: true }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ isComposing: true }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ repeat: true }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ code: "KeyH", key: "h" }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ metaKey: false, ctrlKey: false }))).toBe(false);
  expect(matchGitPopoverToggleShortcut(key({ metaKey: true, ctrlKey: true }))).toBe(false);
});

test("请求事件带上目标 pane 索引，供顶栏触发器只切换活动 pane", () => {
  const panes: number[] = [];
  const handle = (event: Event) => {
    panes.push((event as CustomEvent<{ paneIndex: number }>).detail.paneIndex);
  };
  dom.addEventListener(WISE_TOPBAR_GIT_POPOVER_TOGGLE, handle);
  requestTopbarGitPopoverToggle(2);
  expect(panes).toEqual([2]);
  dom.removeEventListener(WISE_TOPBAR_GIT_POPOVER_TOGGLE, handle);
});
