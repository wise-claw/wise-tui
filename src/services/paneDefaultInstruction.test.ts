import { expect, test, mock, beforeEach } from "bun:test";

const settings = new Map<string, string>();
mock.module("./appSettingsStore", () => ({
  getAppSetting: async (key: string) => settings.get(key) ?? null,
  setAppSetting: async (key: string, value: string) => { settings.set(key, value); },
}));
mock.module("./wiseDefaultConfigStore", () => ({
  loadComposerDefaultInstructionFromStore: async () => "/global",
}));
const { loadPaneDefaultInstruction, savePaneDefaultInstruction } = await import("./paneDefaultInstruction");
beforeEach(() => {
  settings.clear();
  if (typeof window === "undefined") Object.assign(globalThis, { window: new EventTarget() });
});

test("每屏独立保存默认指令，未配置的屏保留全局默认", async () => {
  expect(await loadPaneDefaultInstruction(0)).toBe("/global");
  await savePaneDefaultInstruction(0, " /autopilot ");
  await savePaneDefaultInstruction(1, "/review");
  expect(await loadPaneDefaultInstruction(0)).toBe("/autopilot");
  expect(await loadPaneDefaultInstruction(1)).toBe("/review");
  expect(await loadPaneDefaultInstruction(2)).toBe("/global");
});

test("清空仅禁用本屏指令，重新读取不回退到全局", async () => {
  await savePaneDefaultInstruction(0, "");
  expect(await loadPaneDefaultInstruction(0)).toBe("");
  expect(await loadPaneDefaultInstruction(1)).toBe("/global");
});
