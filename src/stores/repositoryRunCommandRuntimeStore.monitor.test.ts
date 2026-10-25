import { expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { message } from "antd";
import * as events from "../services/events";
import * as terminal from "../services/terminal";
import {
  startRepositoryRunCommand, syncRepositoryRunCommandFormState,
  setRepositoryRunCommandAutoFixHandler, pruneRepositoryRunCommandRuntime,
} from "./repositoryRunCommandRuntimeStore";
import { REPOSITORY_RUNNER_TERMINAL_ID, resetRunErrorMonitorDedupForTests } from "../utils/repositoryRunCommand";

test("run monitoring does not retry failed dispatches and cancels disabled monitoring", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const dom = new Window();
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  let emit!: Parameters<typeof events.subscribeTerminalOutput>[0];
  const timers = new Map<number, () => void>();
  let timerId = 100000;
  const spies = [
    spyOn(events, "subscribeTerminalOutput").mockImplementation((handler) => { emit = handler; return () => {}; }),
    spyOn(events, "subscribeTerminalExit").mockImplementation(() => () => {}),
    spyOn(terminal, "openTerminalSession").mockResolvedValue(undefined as never),
    spyOn(terminal, "writeTerminalSession").mockResolvedValue(undefined),
    spyOn(message, "warning").mockImplementation(() => (() => {}) as never),
    spyOn(message, "error").mockImplementation(() => (() => {}) as never),
    spyOn(dom, "setTimeout").mockImplementation(((fn: () => void, delay: number) => {
      const id = ++timerId;
      if (delay === 8000) timers.set(id, fn);
      return id;
    }) as typeof dom.setTimeout),
    spyOn(dom, "clearTimeout").mockImplementation((id) => { timers.delete(Number(id)); }),
  ];
  const form = { runCommand: "bun dev", runPreferredUrl: "", runAutoOpenPageEnabled: false, runErrorMonitorEnabled: true };
  const flush = async () => {
    for (const [id, fn] of [...timers]) { timers.delete(id); fn(); }
    await Promise.resolve(); await Promise.resolve();
  };
  const output = (id: number) => emit({ workspaceId: String(id), terminalId: REPOSITORY_RUNNER_TERMINAL_ID, data: "ERROR connection failed\n" });
  try {
    for (const [index, handler] of [mock(() => false), mock(() => { throw new Error("offline"); })].entries()) {
      const repository = { id: 98000 + index, path: `/repo/monitor-${index}` };
      resetRunErrorMonitorDedupForTests();
      setRepositoryRunCommandAutoFixHandler(handler);
      await startRepositoryRunCommand({ repository, commandOverride: "bun dev" });
      syncRepositoryRunCommandFormState(repository.id, repository.path, form);
      output(repository.id); await flush();
      for (let i = 0; i < 20; i++) { output(repository.id); await flush(); }
      expect(handler).toHaveBeenCalledTimes(1);
      await startRepositoryRunCommand({ repository, commandOverride: "bun dev" });
      syncRepositoryRunCommandFormState(repository.id, repository.path, form);
      output(repository.id); await flush();
      expect(handler).toHaveBeenCalledTimes(2);
    }
    const repository = { id: 98002, path: "/repo/monitor-disabled" };
    const handler = mock(() => true);
    setRepositoryRunCommandAutoFixHandler(handler);
    await startRepositoryRunCommand({ repository, commandOverride: "bun dev" });
    syncRepositoryRunCommandFormState(repository.id, repository.path, form);
    output(repository.id);
    const pending = [...timers.values()];
    syncRepositoryRunCommandFormState(repository.id, repository.path, { ...form, runErrorMonitorEnabled: false });
    expect(timers.size).toBe(0);
    for (const fn of pending) fn();
    await flush();
    expect(handler).not.toHaveBeenCalled();
  } finally {
    setRepositoryRunCommandAutoFixHandler(undefined);
    pruneRepositoryRunCommandRuntime(new Set());
    resetRunErrorMonitorDedupForTests();
    for (const spy of spies.reverse()) spy.mockRestore();
    dom.happyDOM.abort();
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
