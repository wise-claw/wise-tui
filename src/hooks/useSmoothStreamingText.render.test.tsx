import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useSmoothStreamingText } from "./useSmoothStreamingText";

let root: Root;
let container: HTMLElement;
let callbacks = new Map<number, FrameRequestCallback>();
let nextId = 1;
let now = 0;
let saved: Record<string, unknown> = {};
const keys = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"];

function Host({ text, streaming }: { text: string; streaming: boolean }) {
  return <div>{useSmoothStreamingText(text, streaming)}</div>;
}
function frame() {
  now += 33;
  const pending = [...callbacks.values()];
  callbacks.clear();
  act(() => { for (const callback of pending) callback(now); });
}

beforeEach(() => {
  for (const key of keys) saved[key] = (globalThis as Record<string, unknown>)[key];
  const win = new Window({ url: "http://localhost" });
  Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
  callbacks = new Map(); nextId = 1; now = 0;
  globalThis.requestAnimationFrame = (callback) => { const id = nextId++; callbacks.set(id, callback); return id; };
  globalThis.cancelAnimationFrame = (id) => { callbacks.delete(id); };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  for (const key of keys) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

describe("streaming message presentation", () => {
  test("shows updates immediately when reduced motion is enabled", () => {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
    act(() => root.render(<Host text="开始" streaming />));
    act(() => root.render(<Host text="开始显示完整内容" streaming />));
    expect(container.textContent).toBe("开始显示完整内容");
    expect(callbacks.size).toBe(0);
  });
  test("smooths appended output but immediately shows replacements and completed text", () => {
    act(() => root.render(<Host text="开始" streaming />));
    const target = "开始" + "追加文字".repeat(20);
    act(() => root.render(<Host text={target} streaming />));
    expect(container.textContent).toBe("开始");
    frame();
    expect(container.textContent!.length).toBeGreaterThan(2);
    expect(container.textContent!.length).toBeLessThan(target.length);
    for (let i = 0; i < 50 && container.textContent !== target; i++) frame();
    expect(container.textContent).toBe(target);
    act(() => root.render(<Host text="替换内容" streaming />));
    expect(container.textContent).toBe("替换内容");
    act(() => root.render(<Host text="替换内容，最终文本" streaming={false} />));
    expect(container.textContent).toBe("替换内容，最终文本");
    expect(callbacks.size).toBe(0);
  });
});
