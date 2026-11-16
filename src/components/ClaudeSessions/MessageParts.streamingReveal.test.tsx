import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessagePartsDisplay } from "./MessageParts";
import type { MessagePart } from "../../types";

let root: Root;
let container: HTMLElement;
let callbacks = new Map<number, FrameRequestCallback>();
let nextId = 1;
let now = 0;
let saved: Record<string, unknown> = {};
const keys = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"];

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

describe("streaming message parts reveal", () => {
  test("whole-message burst types out instead of popping in", () => {
    const text = "修好了。根因是起录链路串行等待，丢掉了开头音频。".repeat(12);
    const parts: MessagePart[] = [{ type: "text", text }];
    act(() => root.render(
      <MessagePartsDisplay parts={parts} streaming inlinePendingHint={false} streamId="sess:1" />,
    ));
    expect(container.textContent).toBe("");
    frame();
    const partial = container.textContent!;
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(text.length);
    expect(text.startsWith(partial)).toBe(true);
    for (let i = 0; i < 300 && container.textContent !== text; i++) frame();
    expect(container.textContent).toBe(text);
  });
  test("completed history renders immediately", () => {
    const text = "历史消息整段展示。".repeat(10);
    const parts: MessagePart[] = [{ type: "text", text }];
    act(() => root.render(
      <MessagePartsDisplay parts={parts} streaming={false} inlinePendingHint={false} streamId="sess:2" />,
    ));
    expect(container.textContent).toBe(text);
    expect(callbacks.size).toBe(0);
  });
  test("remount resumes reveal progress for the same stream id", () => {
    const text = "虚拟列表滚出再滚回时不应重播已读正文。".repeat(12);
    const parts: MessagePart[] = [{ type: "text", text }];
    const node = (
      <MessagePartsDisplay parts={parts} streaming inlinePendingHint={false} streamId="sess:3" />
    );
    act(() => root.render(node));
    frame();
    frame();
    const partial = container.textContent!;
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(text.length);
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(node));
    expect(container.textContent).toBe(partial);
    for (let i = 0; i < 300 && container.textContent !== text; i++) frame();
    expect(container.textContent).toBe(text);
  });
});