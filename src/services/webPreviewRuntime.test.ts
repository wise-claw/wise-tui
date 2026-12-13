import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
let invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> = async () =>
  undefined;

mock.module("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ cmd, args });
    return invokeImpl(cmd, args);
  },
}));

mock.module("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

mock.module("../stores/appThemeStore", () => ({
  getAppThemeState: () => ({ dark: false }),
}));

mock.module("./mainWindow", () => ({
  getCurrentMainWorkspaceWindowLabel: () => "main",
}));

const {
  destroyWebPreview,
  ensureWebPreview,
  navigateWebPreview,
  reloadWebPreview,
} = await import("./webPreviewRuntime");

describe("webPreviewRuntime missing-webview recovery", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    invokeCalls.length = 0;
    invokeImpl = async () => undefined;
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
    };
  });

  afterEach(() => {
    destroyWebPreview("tab-ensure");
    destroyWebPreview("tab-nav");
    destroyWebPreview("tab-reload");
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  test("ensureWebPreview 在底层子 webview 已关闭时自动重建", async () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600 };
    await ensureWebPreview("tab-ensure", "https://example.com/a", bounds);
    invokeCalls.length = 0;

    invokeImpl = async (cmd) => {
      if (cmd === "web_preview_set_bounds") {
        throw new Error("网页预览不存在或已关闭");
      }
      return undefined;
    };

    await ensureWebPreview("tab-ensure", "https://example.com/b", bounds);

    const cmds = invokeCalls.map((c) => c.cmd);
    expect(cmds).toContain("web_preview_set_bounds");
    expect(cmds).toContain("web_preview_create");
    const createCall = invokeCalls.find((c) => c.cmd === "web_preview_create");
    expect(createCall?.args?.url).toBe("https://example.com/b");
  });

  test("navigateWebPreview 在底层子 webview 已关闭时自动重建到目标地址", async () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600 };
    await ensureWebPreview("tab-nav", "https://example.com/1", bounds);
    invokeCalls.length = 0;

    invokeImpl = async (cmd) => {
      if (cmd === "web_preview_navigate") {
        throw "网页预览不存在或已关闭";
      }
      return undefined;
    };

    await navigateWebPreview("tab-nav", "https://image.baidu.com/search/index");

    const createCall = invokeCalls.find((c) => c.cmd === "web_preview_create");
    expect(createCall).toBeDefined();
    expect(createCall?.args?.url).toBe("https://image.baidu.com/search/index");
  });

  test("reloadWebPreview 在底层子 webview 已关闭时按最近地址自动重建", async () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600 };
    await ensureWebPreview("tab-reload", "https://example.com/origin", bounds);
    invokeCalls.length = 0;

    invokeImpl = async (cmd) => {
      if (cmd === "web_preview_reload") {
        throw new Error("网页预览不存在或已关闭");
      }
      return undefined;
    };

    await reloadWebPreview("tab-reload");

    const createCall = invokeCalls.find((c) => c.cmd === "web_preview_create");
    expect(createCall).toBeDefined();
    expect(createCall?.args?.url).toBe("https://example.com/origin");
  });
});
