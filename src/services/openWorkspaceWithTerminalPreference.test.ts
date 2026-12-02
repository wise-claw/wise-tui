import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { repositoryRunCommandStorageKeys } from "../utils/repositoryRunCommand";

const appSettings = new Map<string, string>();
const invokeMock = mock(async (..._args: unknown[]) => undefined);
const openWorkspaceWithOpenAppTargetMock = mock(async (..._args: unknown[]) => undefined);
const ensureMacTerminalsDetectedMock = mock(async () => [
  { id: "ghostty", label: "Ghostty", appName: "Ghostty" },
]);
const hydrateTerminalAppPreferenceMock = mock(async () => undefined);
const resolveStoredTerminalOpenTargetMock = mock(() => ({
  id: "ghostty",
  label: "Ghostty",
  appName: "Ghostty",
}));

mock.module("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

mock.module("./appSettingsStore", () => ({
  getAppSetting: mock(async (key: string) => appSettings.get(key) ?? null),
  setAppSetting: mock(async (key: string, value: string) => {
    appSettings.set(key, value);
  }),
  deleteAppSetting: mock(async (key: string) => {
    appSettings.delete(key);
  }),
}));

mock.module("./openWorkspaceWithPreference", () => ({
  OPEN_WORKSPACE_ERROR: {
    EMPTY_PATH: "EMPTY_PATH",
    NOT_CONFIGURED: "NOT_CONFIGURED",
    NO_TARGET: "NO_TARGET",
  },
  openWorkspaceWithOpenAppTarget: openWorkspaceWithOpenAppTargetMock,
}));

mock.module("./macosTerminal", () => ({
  isMacPlatform: () => true,
  ensureMacTerminalsDetected: ensureMacTerminalsDetectedMock,
  detectedMacTerminalToOpenTarget: (terminal: { id: string; label: string; appName: string }) => ({
    id: terminal.id,
    label: terminal.label,
    kind: "app",
    appName: terminal.appName,
    args: [],
  }),
}));

mock.module("./terminalAppPreference", () => ({
  hydrateTerminalAppPreference: hydrateTerminalAppPreferenceMock,
  resolveStoredTerminalOpenTarget: resolveStoredTerminalOpenTargetMock,
}));

const {
  GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY,
  resetExternalTerminalPreExecCacheForTest,
} = await import("./externalTerminalPreExecCommand");

const {
  readStoredExternalTerminalRunCommand,
  tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand,
} = await import("./openWorkspaceWithTerminalPreference");

describe("openWorkspaceWithTerminalPreference", () => {
  const originalWindow = globalThis.window;
  let storage: Map<string, string>;

  beforeEach(() => {
    appSettings.clear();
    storage = new Map<string, string>();
    invokeMock.mockClear();
    openWorkspaceWithOpenAppTargetMock.mockClear();
    resetExternalTerminalPreExecCacheForTest();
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
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  });

  test("readStoredExternalTerminalRunCommand returns trimmed stored command for workspace path", () => {
    const path = "/Users/demo/wise-tui";
    const { terminalRunKey } = repositoryRunCommandStorageKeys(path);
    expect(terminalRunKey).not.toBeNull();
    storage.set(terminalRunKey!, "  bun run tauri:dev  ");

    expect(readStoredExternalTerminalRunCommand(` ${path} `)).toBe("bun run tauri:dev");
    expect(readStoredExternalTerminalRunCommand("/Users/demo/other")).toBe("");
  });

  test("executes configured command when opening workspace in default terminal", async () => {
    const path = "/Users/demo/wise-tui";
    const { terminalRunKey } = repositoryRunCommandStorageKeys(path);
    storage.set(terminalRunKey!, "bun run dev");

    const result = await tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(path);

    expect(result).toEqual({ ok: true });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("macos_open_terminal_with_command", {
      appName: "Ghostty",
      path,
      command: "bun run dev",
    });
    expect(openWorkspaceWithOpenAppTargetMock).not.toHaveBeenCalled();
  });

  test("falls back to opening terminal without command when none is configured", async () => {
    const path = "/Users/demo/wise-tui";

    const result = await tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(path);

    expect(result).toEqual({ ok: true });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(openWorkspaceWithOpenAppTargetMock).toHaveBeenCalledTimes(1);
    expect(openWorkspaceWithOpenAppTargetMock).toHaveBeenCalledWith(path, {
      id: "ghostty",
      label: "Ghostty",
      kind: "app",
      appName: "Ghostty",
      args: [],
    });
  });

  test("falls back to global default pre-exec command when workspace has no override", async () => {
    const path = "/Users/demo/wise-tui";
    appSettings.set(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY, "nvm use 20\nclaude");

    const result = await tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(path);

    expect(result).toEqual({ ok: true });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("macos_open_terminal_with_command", {
      appName: "Ghostty",
      path,
      command: "nvm use 20\nclaude",
    });
  });

  test("workspace command overrides global default pre-exec command", async () => {
    const path = "/Users/demo/wise-tui";
    appSettings.set(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY, "nvm use 20\nclaude");
    const { terminalRunKey } = repositoryRunCommandStorageKeys(path);
    storage.set(terminalRunKey!, "  bun run dev \r\n\n echo ok ");

    const result = await tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(path);

    expect(result).toEqual({ ok: true });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("macos_open_terminal_with_command", {
      appName: "Ghostty",
      path,
      command: "bun run dev\necho ok",
    });
  });
});
