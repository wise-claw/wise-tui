import { expect, test } from "bun:test";
import { runAfterWorkspaceSwitch } from "./deferIdle";

test("rapid switches cancel both the delay and the idle callback of the previous selection", () => {
  const saved = { window: globalThis.window, requestIdleCallback: globalThis.requestIdleCallback, cancelIdleCallback: globalThis.cancelIdleCallback };
  const timers = new Map<number, () => void>();
  const idle = new Map<number, () => void>();
  let id = 0;
  Object.assign(globalThis, {
    window: {
      setTimeout(task: () => void) { timers.set(++id, task); return id; },
      clearTimeout(key: number) { timers.delete(key); },
    },
    requestIdleCallback(task: () => void) { idle.set(++id, task); return id; },
    cancelIdleCallback(key: number) { idle.delete(key); },
  });
  try {
    const done: string[] = [];
    const cancelA = runAfterWorkspaceSwitch(() => done.push("a"));
    cancelA();
    expect(timers.size).toBe(0);
    const cancelB = runAfterWorkspaceSwitch(() => done.push("b"));
    timers.forEach((run) => run());
    expect(idle.size).toBe(1);
    cancelB();
    expect(idle.size).toBe(0);
    runAfterWorkspaceSwitch(() => done.push("c"));
    timers.forEach((run) => run());
    expect(done).toEqual([]);
    idle.forEach((run) => run());
    expect(done).toEqual(["c"]);
  } finally {
    Object.assign(globalThis, saved);
  }
});
