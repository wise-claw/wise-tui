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

const eventHandlers = new Map<string, (event: { payload: unknown }) => void>();

mock.module("@tauri-apps/api/event", () => ({
  listen: async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    eventHandlers.set(eventName, handler);
    return () => {
      eventHandlers.delete(eventName);
    };
  },
}));

mock.module("../stores/appThemeStore", () => ({
  getAppThemeState: () => ({ dark: false }),
}));

mock.module("./mainWindow", () => ({
  getCurrentMainWorkspaceWindowLabel: () => "main",
  isPrimaryMainWorkspaceWindowLabel: (label?: string | null) => !label || label === "main",
}));

const {
  destroyWebPreview,
  ensureWebPreview,
  navigateWebPreview,
  reloadWebPreview,
  subscribeWebPreview,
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

  const bounds = { x: 10, y: 20, width: 800, height: 600 };

  test("初始化尚未完成就关闭的标签不创建原生窗口", async () => {
    const pending = ensureWebPreview("tab-ensure", "https://example.com", bounds);
    destroyWebPreview("tab-ensure");
    await pending;
    expect(invokeCalls.some(({ cmd }) => cmd === "web_preview_create")).toBe(false);
  });

  test("重挂相同标签等待旧实例销毁，并合并同时发起的创建", async () => {
    const changes: string[] = [];
    let complete!: () => void;
    const started = new Promise<void>((resolve) => {
      invokeImpl = async (cmd) => {
        if (cmd === "web_preview_close") changes.push("close");
        if (cmd !== "web_preview_create") return;
        changes.push("create");
        if (changes.length === 1) {
          await new Promise<void>((finish) => { complete = finish; resolve(); });
        }
      };
    });
    const open = () => ensureWebPreview("tab-ensure", "https://example.com", bounds);
    const first = open();
    await started;
    destroyWebPreview("tab-ensure");
    const again = [open(), open()];
    await Promise.resolve();
    complete();
    await Promise.all([first, ...again]);
    expect(changes).toEqual(["create", "close", "create"]);
  });

  test("关闭后迟到的导航、刷新和尺寸错误不会重建标签", async () => {
    const id = "tab-nav";
    await ensureWebPreview(id, "https://example.com", bounds);
    invokeCalls.length = 0;
    let fail!: () => void;
    const result = new Promise<void>((_, reject) => {
      fail = () => reject(new Error("网页预览不存在或已关闭"));
    });
    invokeImpl = async (cmd) => {
      if (cmd !== "web_preview_close") return result;
    };
    const pending = [
      navigateWebPreview(id, "https://example.com/b"),
      reloadWebPreview(id),
      ensureWebPreview(id, "https://example.com", bounds),
    ];
    await Promise.resolve();
    destroyWebPreview(id);
    fail();
    await Promise.all(pending);
    expect(invokeCalls.map(({ cmd }) => cmd)).toEqual([
      "web_preview_navigate", "web_preview_reload", "web_preview_set_bounds", "web_preview_close",
    ]);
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

  test("转发 load-error 与 process-terminated 事件给订阅者", async () => {
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeWebPreview("tab-ensure", (ev) => {
      received.push(ev as unknown as Record<string, unknown>);
    });
    await ensureWebPreview("tab-ensure", "https://example.com", bounds);
    eventHandlers.get("web-preview://load-error")?.({
      payload: {
        label: "web-preview-tab-ensure",
        url: "https://bad.example",
        domain: "NSURLErrorDomain",
        code: -1003,
        message: "无法找到主机",
      },
    });
    eventHandlers.get("web-preview://process-terminated")?.({
      payload: {
        label: "web-preview-tab-ensure",
        url: "https://example.com",
        recovered: true,
        crashCount: 1,
        error: null,
      },
    });
    unsubscribe();
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      type: "load-error",
      url: "https://bad.example",
      domain: "NSURLErrorDomain",
      code: -1003,
      message: "无法找到主机",
    });
    expect(received[1]).toEqual({
      type: "process-terminated",
      url: "https://example.com",
      recovered: true,
      crashCount: 1,
      error: null,
    });
  });
});
