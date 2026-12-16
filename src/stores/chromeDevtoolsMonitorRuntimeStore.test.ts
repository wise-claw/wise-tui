import { expect, test } from "bun:test";
import { mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import {
  getPageMonitorRuntimeSnapshot,
  prunePageMonitorRuntimeSessions,
  resetPageMonitorRuntimeForTests,
  startPageMonitor,
  stopPageMonitor,
  subscribePageMonitorRuntimeForSession,
} from "./chromeDevtoolsMonitorRuntimeStore";

test("stop during Chrome startup waits for native registration and never revives the monitor", async () => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const dom = new Window();
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  const sessionId = "monitor-start-stop";
  const commands: string[] = [];
  const statuses: string[] = [];
  let finishStart!: () => void;
  try {
    mockIPC((cmd) => {
      if (cmd === "chrome_devtools_monitor_start") {
        commands.push("start");
        return new Promise<void>((resolve) => { finishStart = resolve; });
      }
      if (cmd === "chrome_devtools_monitor_stop") commands.push("stop");
      return null;
    }, { shouldMockEvents: true });
    const unsubscribe = subscribePageMonitorRuntimeForSession(sessionId, () => {
      statuses.push(getPageMonitorRuntimeSnapshot(sessionId).status);
    });
    const input = { sessionId, url: "https://example.test" };
    const starting = startPageMonitor(input);
    const stopping = stopPageMonitor(sessionId);
    await startPageMonitor(input);
    expect(commands).toEqual(["start"]);
    expect(prunePageMonitorRuntimeSessions(new Set())).toBe(0);
    finishStart();
    await Promise.all([starting, stopping]);
    expect(commands).toEqual(["start", "stop"]);
    expect(statuses).toEqual(["starting", "stopping", "idle"]);
    unsubscribe();
    expect(prunePageMonitorRuntimeSessions(new Set())).toBe(1);
  } finally {
    resetPageMonitorRuntimeForTests();
    await dom.happyDOM.close();
    if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
