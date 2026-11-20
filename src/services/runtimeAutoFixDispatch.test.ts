import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("antd", () => ({
  message: {
    success: mock(() => undefined),
    warning: mock(() => undefined),
    error: mock(() => undefined),
    info: mock(() => undefined),
  },
}));

import {
  dispatchRuntimeAutoFix,
  pruneRuntimeAutoFixDispatchSessions,
  registerPageMonitorReloadOnWorkerComplete,
  resetRuntimeAutoFixDispatchForTests,
  consumeCompletedPageMonitorReloads,
  resetPendingPageMonitorReloadsForTests,
} from "./runtimeAutoFixDispatch";
import type { ClaudeSession } from "../types";

function session(partial: Partial<ClaudeSession> & Pick<ClaudeSession, "id">): ClaudeSession {
  return {
    id: partial.id,
    repositoryPath: partial.repositoryPath ?? "/repo",
    repositoryName: partial.repositoryName ?? "demo",
    status: partial.status ?? "idle",
    messages: partial.messages ?? [],
    claudeSessionId: partial.claudeSessionId ?? null,
    model: partial.model ?? "default",
    connectionKind: partial.connectionKind ?? "streaming",
    ...partial,
  } as ClaudeSession;
}

describe("dispatchRuntimeAutoFix", () => {
  beforeEach(() => resetRuntimeAutoFixDispatchForTests());
  test("reserves a repository before asynchronous creation across monitor sources", async () => {
    let resolveCreate!: (id: string) => void;
    const createSession = mock(() => new Promise<string>((resolve) => { resolveCreate = resolve; }));
    const deps = { getSessions: () => [session({ id: "main" })], createSession, executeSession: () => true };
    const first = dispatchRuntimeAutoFix(deps, { anchorSessionId: "main", prompt: "ERROR first", source: "run-command" });
    expect(await dispatchRuntimeAutoFix(deps, { anchorSessionId: "main", prompt: "ERROR second", source: "page-monitor" })).toBe(false);
    expect(createSession).toHaveBeenCalledTimes(1);
    resolveCreate("worker");
    expect(await first).toBe(true);
  });

  test("blocks an active repair and permits another after completion", async () => {
    const sessions = [session({ id: "main" })];
    const createSession = mock(async () => "worker");
    const deps = { getSessions: () => sessions, createSession, executeSession: () => true };
    const input = { anchorSessionId: "main", prompt: "ERROR first", source: "run-command" as const };
    expect(await dispatchRuntimeAutoFix(deps, input)).toBe(true);
    sessions.push(session({ id: "worker", status: "running" }));
    expect(await dispatchRuntimeAutoFix(deps, input)).toBe(false);
    sessions[1].status = "completed";
    expect(await dispatchRuntimeAutoFix(deps, input)).toBe(true);
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  test("releases the reservation after failed creation", async () => {
    const createSession = mock(async () => { throw new Error("unavailable"); });
    const deps = { getSessions: () => [session({ id: "main" })], createSession, executeSession: () => true };
    const input = { anchorSessionId: "main", prompt: "ERROR first", source: "run-command" as const };
    await expect(dispatchRuntimeAutoFix(deps, input)).rejects.toThrow("unavailable");
    await expect(dispatchRuntimeAutoFix(deps, input)).rejects.toThrow("unavailable");
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  test("creates oneshot worker without switching and executes prompt", async () => {
    const createSession = mock(async () => "worker-1");
    const executeSession = mock(() => true);
    const ok = await dispatchRuntimeAutoFix(
      {
        getSessions: () => [session({ id: "main-1", repositoryName: "demo" })],
        createSession,
        executeSession,
      },
      {
        anchorSessionId: "main-1",
        prompt: "请修复页面错误",
        source: "page-monitor",
        pageMonitorSessionId: "42",
      },
    );
    expect(ok).toBe(true);
    expect(createSession).toHaveBeenCalledTimes(1);
    const createArgs = createSession.mock.calls[0] as unknown as [
      string,
      string,
      { skipActivate?: boolean; connectionKind?: string },
    ];
    expect(createArgs[0]).toBe("/repo");
    expect(createArgs[1]).toContain("/执行环境:页面监控·自动修复");
    expect(createArgs[2]?.skipActivate).toBe(true);
    expect(createArgs[2]?.connectionKind).toBe("oneshot");
    expect(executeSession).toHaveBeenCalledWith("worker-1", "请修复页面错误");
  });

  test("registers pending reload for page-monitor and consumes on idle", async () => {
    resetPendingPageMonitorReloadsForTests();
    await dispatchRuntimeAutoFix(
      {
        getSessions: () => [session({ id: "main-1" })],
        createSession: async () => "worker-reload",
        executeSession: () => true,
      },
      {
        anchorSessionId: "main-1",
        prompt: "fix",
        source: "page-monitor",
        pageMonitorSessionId: "99",
      },
    );
    expect(
      consumeCompletedPageMonitorReloads([
        session({ id: "worker-reload", status: "idle" }),
      ]),
    ).toEqual([]);
    expect(
      consumeCompletedPageMonitorReloads([
        session({ id: "worker-reload", status: "running" }),
      ]),
    ).toEqual([]);
    expect(
      consumeCompletedPageMonitorReloads([
        session({ id: "worker-reload", status: "idle" }),
      ]),
    ).toEqual(["99"]);
    expect(
      consumeCompletedPageMonitorReloads([
        session({ id: "worker-reload", status: "idle" }),
      ]),
    ).toEqual([]);
  });

  test("returns false when executeSession refuses", async () => {
    const ok = await dispatchRuntimeAutoFix(
      {
        getSessions: () => [session({ id: "main-1" })],
        createSession: async () => "worker-2",
        executeSession: () => false,
      },
      {
        anchorSessionId: "main-1",
        prompt: "fix me",
        source: "run-command",
      },
    );
    expect(ok).toBe(false);
  });

  test("pruneRuntimeAutoFixDispatchSessions removes orphaned entries after grace window", () => {
    resetPendingPageMonitorReloadsForTests();
    registerPageMonitorReloadOnWorkerComplete({
      workerSessionId: "ghost-worker",
      pageMonitorSessionId: "77",
    });
    const now = Date.now();
    // Within 3s grace window: retained
    expect(pruneRuntimeAutoFixDispatchSessions(new Set(), now + 1000)).toBe(false);
    // Past 3s grace window: pruned
    expect(pruneRuntimeAutoFixDispatchSessions(new Set(), now + 4000)).toBe(true);
    expect(pruneRuntimeAutoFixDispatchSessions(new Set(), now + 5000)).toBe(false);
  });
});
