import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const appSettings = new Map<string, string>();
const getAppSettingMock = mock(async (key: string) => appSettings.get(key) ?? null);
const setAppSettingMock = mock(async (key: string, value: string) => {
  appSettings.set(key, value);
});
const deleteAppSettingMock = mock(async (key: string) => {
  appSettings.delete(key);
});

mock.module("./appSettingsStore", () => ({
  getAppSetting: getAppSettingMock,
  setAppSetting: setAppSettingMock,
  deleteAppSetting: deleteAppSettingMock,
}));

const {
  GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY,
  clearWorkspaceExternalTerminalPreExecCommand,
  formatPreExecCommandPreview,
  getGlobalExternalTerminalPreExecCommandSync,
  hydrateGlobalExternalTerminalPreExecCommand,
  normalizePreExecCommandText,
  readWorkspaceExternalTerminalPreExecCommand,
  resetExternalTerminalPreExecCacheForTest,
  resolveEffectiveExternalTerminalPreExecCommand,
  setGlobalExternalTerminalPreExecCommand,
  splitPreExecCommandLines,
  subscribeExternalTerminalPreExecChange,
  writeWorkspaceExternalTerminalPreExecCommand,
} = await import("./externalTerminalPreExecCommand");

describe("externalTerminalPreExecCommand", () => {
  const originalWindow = globalThis.window;
  let storage: Map<string, string>;

  beforeEach(() => {
    appSettings.clear();
    storage = new Map<string, string>();
    getAppSettingMock.mockClear();
    setAppSettingMock.mockClear();
    deleteAppSettingMock.mockClear();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storage.set(key, value);
          },
          removeItem: (key: string) => {
            storage.delete(key);
          },
        },
      },
    });
    resetExternalTerminalPreExecCacheForTest();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  });

  test("normalizes multi-line commands by trimming and dropping blank lines", () => {
    expect(normalizePreExecCommandText("  nvm use 20 \r\n\n  claude  \r  ")).toBe(
      "nvm use 20\nclaude",
    );
    expect(splitPreExecCommandLines("  nvm use 20 \n\n  bun run dev  ")).toEqual([
      "nvm use 20",
      "bun run dev",
    ]);
    expect(normalizePreExecCommandText("   \n\r\n  ")).toBe("");
  });

  test("formats preview for single-line and multi-line commands", () => {
    expect(formatPreExecCommandPreview("")).toBe("");
    expect(formatPreExecCommandPreview("bun run dev")).toBe("bun run dev");
    expect(formatPreExecCommandPreview("nvm use 20\nclaude")).toBe("nvm use 20 等 2 条");
    expect(formatPreExecCommandPreview("a".repeat(50), 10)).toBe(`${"a".repeat(10)}…`);
  });

  test("hydrates and persists global default command and notifies subscribers", async () => {
    appSettings.set(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY, "  nvm use 20 \r\n claude ");
    const events: number[] = [];
    const unsubscribe = subscribeExternalTerminalPreExecChange(() => events.push(1));

    const hydrated = await hydrateGlobalExternalTerminalPreExecCommand();
    expect(hydrated).toBe("nvm use 20\nclaude");
    expect(getGlobalExternalTerminalPreExecCommandSync()).toBe("nvm use 20\nclaude");
    expect(events.length).toBe(1);

    await setGlobalExternalTerminalPreExecCommand("source .venv/bin/activate\npytest");
    expect(setAppSettingMock).toHaveBeenCalledWith(
      GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY,
      "source .venv/bin/activate\npytest",
    );
    expect(getGlobalExternalTerminalPreExecCommandSync()).toBe(
      "source .venv/bin/activate\npytest",
    );
    expect(events.length).toBe(2);

    await setGlobalExternalTerminalPreExecCommand("   \n  ");
    expect(deleteAppSettingMock).toHaveBeenCalledWith(
      GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY,
    );
    expect(getGlobalExternalTerminalPreExecCommandSync()).toBe("");
    unsubscribe();
  });

  test("resolves workspace override over global default and falls back when cleared", async () => {
    const repoPath = "/Users/demo/album";
    await setGlobalExternalTerminalPreExecCommand("nvm use 20\nclaude");

    expect(resolveEffectiveExternalTerminalPreExecCommand(repoPath)).toEqual({
      command: "nvm use 20\nclaude",
      source: "global",
      workspaceCommand: "",
      globalCommand: "nvm use 20\nclaude",
    });

    writeWorkspaceExternalTerminalPreExecCommand(repoPath, "  pnpm dev \n echo ready ");
    expect(readWorkspaceExternalTerminalPreExecCommand(repoPath)).toBe("pnpm dev\necho ready");
    expect(resolveEffectiveExternalTerminalPreExecCommand(repoPath)).toEqual({
      command: "pnpm dev\necho ready",
      source: "workspace",
      workspaceCommand: "pnpm dev\necho ready",
      globalCommand: "nvm use 20\nclaude",
    });

    clearWorkspaceExternalTerminalPreExecCommand(repoPath);
    expect(readWorkspaceExternalTerminalPreExecCommand(repoPath)).toBe("");
    expect(resolveEffectiveExternalTerminalPreExecCommand(repoPath)).toEqual({
      command: "nvm use 20\nclaude",
      source: "global",
      workspaceCommand: "",
      globalCommand: "nvm use 20\nclaude",
    });
  });
});
