import { expect, test } from "bun:test";
import { composerArrowShortcut } from "./composerArrowShortcut";
const event = { key: "ArrowUp", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false };
test("普通上下箭头恢复与清空输入", () => {
  expect(composerArrowShortcut(event)).toBe("up");
  expect(composerArrowShortcut({ ...event, key: "ArrowDown" })).toBe("down");
});
test("会话切换、选择、系统快捷键和输入法不触发清空", () => {
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing"] as const) {
    expect(composerArrowShortcut({ ...event, key: "ArrowDown", [modifier]: true })).toBeNull();
  }
  expect(composerArrowShortcut({ ...event, key: "Enter" })).toBeNull();
});
