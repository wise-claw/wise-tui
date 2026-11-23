import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ExecutionEngineStatusBar, LiveRateLabel } from "./ExecutionEngineStatusBar";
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
    setTimeout: (callback: () => void) => { timers.set(++serial, callback); return serial; },
    clearTimeout: (id: number) => timers.delete(id),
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
const rateText = () => renderer!.root.findAllByType("b").find(node => String(node.props.className ?? "").split(" ").includes("app-engine-status__rate"))!.children.join("");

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

test("空闲时隐藏空的实时速率占位符，不把完成的用量当作实时速率", async () => {
  await act(async () => { renderer = create(<ExecutionEngineStatusBar engine="claude" />); });
  expect(value(0)).toBe("—");
  expect(value(1)).toBe("—");
  expect(timers.size).toBe(0);
  expect(renderer!.root.findAllByType("b").some(node => String(node.props.className ?? "").split(" ").includes("app-engine-status__rate"))).toBe(false);
  const current = { id: "tab", messages: [{ id: 1, role: "user", content: "hi", timestamp: 1000 }] } as ClaudeSession;
  await act(async () => {
    recordEngineUsage(current, "claude", { type: "assistant", message: { id: "request-1", usage: { output_tokens: 100 } } }, 3000);
  });
  expect(renderer!.root.findAllByType("b").some(node => String(node.props.className ?? "").split(" ").includes("app-engine-status__rate"))).toBe(false);
});

test("实时速率回显上次实测值，过期标记为旧而非清空", async () => {
  setSystemTime(1000);
  await act(async () => { renderer = create(<LiveRateLabel rate={{ tokensPerSecond: 1, updatedAt: 1000 }} />); });
  expect(rateText()).toBe("约 1.0 tok/s");
  setSystemTime(5000);
  await act(async () => { timers.forEach(callback => callback()); });
  expect(rateText()).toBe("约 1.0 tok/s（旧）");
  await act(async () => renderer!.update(<LiveRateLabel rate={undefined} />));
  expect(rateText()).toBe("—");
});

const quotaLabelCount = () =>
  renderer!.root.findAllByType("span").filter(node =>
    node.children.some(child => typeof child === "string" && /5小时可用|周可用|5小时重置/.test(child)),
  ).length;

test("无额度数据时自动隐藏空额度项，有额度数据时单屏显示、多屏隐藏", async () => {
  await act(async () => { renderer = create(<ExecutionEngineStatusBar engine="claude" />); });
  expect(quotaLabelCount()).toBe(0);
  const activeQuota = {
    fiveHour: { remaining: 82, resetsAt: 1700000000000 },
    weekly: { remaining: 64, resetsAt: 1700500000000 },
    updatedAt: 1700000000000,
    unavailable: false,
  };
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="codex" quotaOverride={activeQuota} />));
  expect(quotaLabelCount()).toBe(3);
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="codex" quotaOverride={activeQuota} hideQuotaWindows />));
  expect(quotaLabelCount()).toBe(0);
  await act(async () => renderer!.update(<ExecutionEngineStatusBar engine="codex" quotaOverride={activeQuota} hideQuotaWindows={false} />));
  expect(quotaLabelCount()).toBe(3);
});
