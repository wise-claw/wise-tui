import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ExecutionEngineStatusBar } from "./ExecutionEngineStatusBar";
import { recordEngineUsage, resetEngineMetricsForTests } from "../../stores/executionEngineMetricsStore";
import type { ClaudeSession } from "../../types";

const globals = globalThis as unknown as Record<string, unknown>;
const previousWindow = globals.window;
const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
const timers = new Map<number, () => void>();
let serial = 0;
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  resetEngineMetricsForTests();
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.window = {
    setInterval: (callback: () => void) => { timers.set(++serial, callback); return serial; },
    clearInterval: (id: number) => timers.delete(id),
  };
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  globals.window = previousWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  timers.clear();
  setSystemTime();
  resetEngineMetricsForTests();
});
const value = (index: number) => renderer!.root.findAllByType("b")[index]!.children.join("");

test("左侧计时实时增长，完成后冻结并清理定时器，新发送从零开始", async () => {
  setSystemTime(1000);
  await act(async () => { renderer = create(<ExecutionEngineStatusBar engine="claude" turnTiming={{ startedAt: 1000, completedAt: null }} />); });
  expect(value(0)).toBe("0秒");
  expect(timers.size).toBe(1);
  setSystemTime(16000);
  await act(async () => { timers.forEach(callback => callback()); });
  expect(value(0)).toBe("15秒");
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="claude" turnTiming={{ startedAt: 1000, completedAt: 21000 }} />));
  expect(value(0)).toBe("20秒");
  expect(timers.size).toBe(0);
  setSystemTime(100000);
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="claude" turnTiming={{ startedAt: 1000, completedAt: 21000 }} />));
  expect(value(0)).toBe("20秒");
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="claude" turnTiming={{ startedAt: 100000, completedAt: null }} />));
  expect(value(0)).toBe("0秒");
  expect(timers.size).toBe(1);
});

test("空闲显示占位符，请求返回用量后右侧立即显示速度", async () => {
  await act(async () => { renderer = create(<ExecutionEngineStatusBar engine="claude" />); });
  expect(value(0)).toBe("—");
  expect(value(1)).toBe("—");
  expect(timers.size).toBe(0);
  const current = { id: "tab", messages: [{ id: 1, role: "user", content: "hi", timestamp: 1000 }] } as ClaudeSession;
  await act(async () => {
    recordEngineUsage(current, "claude", { type: "assistant", message: { id: "request-1", usage: { output_tokens: 100 } } }, 3000);
  });
  expect(value(1)).toBe("50.0 tok/s");
});
