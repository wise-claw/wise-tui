import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

type Handler = (event: { payload: string }) => void;
const listeners = new Map<string, Handler>();
const removed: string[] = [];
let finishRegistration: Promise<void>;
mock.module("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: Handler) => {
    listeners.set(name, handler);
    await finishRegistration;
    return () => {
      removed.push(name);
      if (listeners.get(name) === handler) listeners.delete(name);
    };
  },
}));
const { useClaudeInvocationLiveOutput } = await import("./useClaudeInvocationLiveOutput");

test("completion and teardown release pending stream listeners without mixing old output", async () => {
  const dom = new Window();
  const saved = new Map<string, PropertyDescriptor | undefined>();
  let frame: (() => void) | undefined;
  for (const [key, value] of Object.entries({
    window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (fn: () => void) => { frame = fn; return 1; },
    cancelAnimationFrame: () => { frame = undefined; },
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  function Probe({ id }: { id: string }) {
    const output = useClaudeInvocationLiveOutput({ invocationKey: id, enabled: true, parentInvocationFinished: false });
    return <span>{output.stdoutLines.join(",")}</span>;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  let release!: () => void;
  finishRegistration = new Promise<void>((resolve) => { release = resolve; });
  try {
    await act(async () => root.render(<Probe id="old" />));
    const old = listeners.get("claude-output:invocation:old")!;
    await act(async () => root.render(<Probe id="new" />));
    await act(async () => {
      old({ payload: "late" });
      listeners.get("claude-output:invocation:new")!({ payload: "current" });
      listeners.get("claude-complete:invocation:new")!({ payload: "" });
      listeners.get("claude-output:invocation:new")!({ payload: "tail" });
      frame?.();
      await Bun.sleep(150);
      release();
    });
    expect(host.textContent).toBe("current,tail");
    expect(listeners.size).toBe(0);
    expect(removed).toHaveLength(6);
    await act(async () => root.render(<Probe id="active" />));
    expect(listeners.size).toBe(3);
    await act(async () => {
      listeners.get("claude-complete:invocation:active")!({ payload: "" });
      await Bun.sleep(150);
    });
    expect(listeners.size).toBe(0);
  } finally {
    release();
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
