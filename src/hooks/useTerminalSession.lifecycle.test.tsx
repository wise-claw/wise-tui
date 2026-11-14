import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { Window } from "happy-dom";
import type { Repository } from "../types";

const dom = new Window();
const outputListeners = new Set<unknown>();
const exitListeners = new Set<unknown>();
const themeListeners = new Set<unknown>();
let themeDark = true;
const themeMarkers: (string | null)[] = [];
function subscribe(set: Set<unknown>, listener: unknown) {
  set.add(listener);
  return () => { set.delete(listener); };
}
mock.module("../services/events", () => ({
  subscribeTerminalOutput: (listener: unknown) => subscribe(outputListeners, listener),
  subscribeTerminalExit: (listener: unknown) => subscribe(exitListeners, listener),
}));
mock.module("../stores/terminalThemeStore", () => ({
  getTerminalThemeState: () => ({ dark: themeDark }),
  subscribeTerminalTheme: (listener: unknown) => subscribe(themeListeners, listener),
}));

// 这里只验证订阅/观察器/终端实例的释放，不验证 xterm 渲染，
// 因此用替身避开 happy-dom 缺失的 canvas 测量能力。
class FakeTerminal {
  static instances: FakeTerminal[] = [];
  cols: number;
  rows: number;
  unicode = { activeVersion: "" };
  options: Record<string, unknown> = {};
  disposed = false;
  opened: unknown = null;
  writes: string[] = [];
  private dataHandlers: unknown[] = [];
  private resizeHandlers: unknown[] = [];
  constructor(options: { cols?: number; rows?: number } = {}) {
    this.cols = options.cols ?? 80;
    this.rows = options.rows ?? 24;
    FakeTerminal.instances.push(this);
  }
  loadAddon(addon: { activate?: (term: unknown) => void }) { addon.activate?.(this); }
  open(container: unknown) { this.opened = container; }
  write(data: string) { this.writes.push(data); }
  onData(handler: unknown) { this.dataHandlers.push(handler); return { dispose() {} }; }
  onResize(handler: unknown) { this.resizeHandlers.push(handler); return { dispose() {} }; }
  attachCustomKeyEventHandler() {}
  hasSelection() { return false; }
  getSelection() { return ""; }
  selectAll() {}
  scrollLines() {}
  focus() {}
  dispose() {
    this.disposed = true;
    this.dataHandlers.length = 0;
    this.resizeHandlers.length = 0;
  }
}
class FakeFitAddon {
  activate() {}
  fit() {}
  dispose() {}
}
class FakeAddon {
  activate() {}
  dispose() {}
}
mock.module("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: FakeFitAddon }));
mock.module("@xterm/addon-unicode11", () => ({ Unicode11Addon: FakeAddon }));
mock.module("@xterm/addon-web-links", () => ({ WebLinksAddon: FakeAddon }));

let rejectAttach: (reason: Error) => void;
let resolveAttach: (value: unknown) => void;
let resolveOpen: () => void;
const attach = mock(() => new Promise((resolve, reject) => { resolveAttach = resolve; rejectAttach = reject; }));
const open = mock(() => new Promise<void>((resolve) => { resolveOpen = resolve; }));
const close = mock(async () => {});
mock.module("../services/terminal", () => ({
  attachTerminalSession: attach, openTerminalSession: open, closeTerminalSession: close,
  resizeTerminalSession: async () => {}, writeTerminalSession: async () => {},
}));
const { useTerminalSession } = await import("./useTerminalSession");

const observers = new Set<unknown>();
class Observer {
  observe() { observers.add(this); }
  disconnect() { observers.delete(this); }
}
const previous = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  const globals = {
    window: dom, document: dom.document, Element: dom.Element,
    ResizeObserver: Observer, MutationObserver: Observer,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    // 只暴露 --terminal-background，并记录读取时宿主上的主题标记，
    // 用来断言调色板是在 DOM 提交之后才读的。
    getComputedStyle: (node: Element) => ({
      getPropertyValue: (name: string) => {
        if (name !== "--terminal-background") return "";
        const marker = node?.getAttribute?.("data-probe-theme") ?? null;
        themeMarkers.push(marker);
        return marker === "light" ? "#eff1f5" : "#1e1e2e";
      },
    }),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.cancelAsync();
});

function Probe({ visible = true, closeOnUnmount = false }: { visible?: boolean; closeOnUnmount?: boolean }) {
  const api = useTerminalSession({
    workspaceId: "workspace", activeTerminalId: "terminal", isVisible: visible,
    activeRepository: { path: "/tmp" } as Repository,
    focusRequestVersion: 0, closeOnUnmount,
  });
  // xterm 自己注入终端 DOM，宿主节点必须没有 React 子节点。
  return createElement("div", { ref: api.containerRef });
}
function createNodeMock(element: { type: string }) {
  const node = dom.document.createElement(element.type);
  Object.defineProperties(node, { clientWidth: { value: 640 }, clientHeight: { value: 480 } });
  return node;
}
async function waitUntil(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
  }
  throw new Error("terminal bootstrap did not reach expected state");
}
function expectReleased() {
  expect(outputListeners.size).toBe(0);
  expect(exitListeners.size).toBe(0);
  expect(themeListeners.size).toBe(0);
  expect(observers.size).toBe(0);
  expect(FakeTerminal.instances.every((term) => term.disposed)).toBe(true);
}

for (const outcome of ["success", "missing"] as const) {
  test(`unmount during attach releases subscriptions immediately (${outcome})`, async () => {
    attach.mockClear(); open.mockClear(); close.mockClear();
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(createElement(Probe), { createNodeMock }); });
    await waitUntil(() => attach.mock.calls.length === 1);
    expect(outputListeners.size).toBe(1);
    expect(observers.size).toBe(1);
    await act(async () => { renderer.unmount(); });
    expectReleased();
    await act(async () => {
      if (outcome === "success") resolveAttach({ cursor: 0, replay: "" });
      else rejectAttach(new Error("terminal session not found"));
    });
    expect(open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expectReleased();
  });
}

test("unmount during open releases UI resources and closes a late PTY when requested", async () => {
  attach.mockClear(); open.mockClear(); close.mockClear();
  let renderer!: ReturnType<typeof create>;
  await act(async () => { renderer = create(createElement(Probe, { closeOnUnmount: true }), { createNodeMock }); });
  await waitUntil(() => attach.mock.calls.length === 1);
  await act(async () => { rejectAttach(new Error("terminal session not found")); });
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => { renderer.unmount(); });
  expectReleased();
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => { resolveOpen(); });
  expect(close).toHaveBeenCalledTimes(2);
  expect(attach).toHaveBeenCalledTimes(1);
  expectReleased();
});

test("repeated hide/show while attach is pending does not accumulate subscriptions", async () => {
  let renderer!: ReturnType<typeof create>;
  await act(async () => { renderer = create(createElement(Probe, { visible: false }), { createNodeMock }); });
  try {
    for (let i = 0; i < 30; i++) {
      attach.mockClear();
      await act(async () => { renderer.update(createElement(Probe, { visible: true })); });
      await waitUntil(() => attach.mock.calls.length === 1);
      expect(outputListeners.size).toBe(1);
      const reject = rejectAttach;
      await act(async () => { renderer.update(createElement(Probe, { visible: false })); });
      expectReleased();
      await act(async () => { reject(new Error("terminal session not found")); });
      expectReleased();
    }
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("theme emit before the DOM commits defers the palette read to the next frame", async () => {
  attach.mockClear(); open.mockClear(); close.mockClear();
  themeDark = true;
  let renderer!: ReturnType<typeof create>;
  await act(async () => { renderer = create(createElement(Probe), { createNodeMock }); });
  await waitUntil(() => attach.mock.calls.length === 1);
  await act(async () => { resolveAttach({ cursor: 0, replay: "" }); });
  const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
  const container = term.opened as HTMLElement;
  container.setAttribute("data-probe-theme", "dark");
  themeMarkers.length = 0;

  // store 在 setState updater 内同步 emit，此时 React 还没提交新的主题属性。
  themeDark = false;
  await act(async () => {
    for (const listener of [...themeListeners]) (listener as () => void)();
  });
  expect(themeMarkers).toEqual([]);

  container.setAttribute("data-probe-theme", "light");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  expect(themeMarkers).toEqual(["light"]);
  expect(term.options.theme).toMatchObject({ background: "#eff1f5" });

  await act(async () => { renderer.unmount(); });
  themeDark = true;
  expectReleased();
});