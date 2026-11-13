import { beforeEach, describe, expect, test } from "bun:test";
import type { PendingExecutionTask } from "../types";
import {
  enqueuePendingTaskExternally,
  registerPendingTaskQueueEnqueueHandler,
  resetPendingTaskQueueExternalEnqueueForTests,
  setPendingTaskQueueExternalEnqueueStorageForTests,
} from "./pendingTaskQueueExternalEnqueue";

const queueByKey = new Map<string, PendingExecutionTask[]>();
const writeFailureKeys = new Set<string>();

function storageKey(sessionId: string, repositoryPath: string): string {
  return `${repositoryPath}::${sessionId}`;
}

const draft = {
  promptText: "继续跑测试",
  executorLabel: "主会话",
  targetType: "main" as const,
};

function storedPrompts(sessionId: string, repositoryPath: string): string[] {
  return (queueByKey.get(storageKey(sessionId, repositoryPath)) ?? []).map(
    (task) => task.promptText,
  );
}

describe("enqueuePendingTaskExternally", () => {
  beforeEach(() => {
    queueByKey.clear();
    writeFailureKeys.clear();
    resetPendingTaskQueueExternalEnqueueForTests();
    setPendingTaskQueueExternalEnqueueStorageForTests({
      read: async (sessionId, repositoryPath) =>
        queueByKey.get(storageKey(sessionId, repositoryPath)) ?? [],
      write: async (sessionId, repositoryPath, tasks) => {
        const key = storageKey(sessionId, repositoryPath);
        if (writeFailureKeys.has(key)) return false;
        queueByKey.set(key, tasks);
        return true;
      },
    });
  });

  test("delegates to the registered foreground queue handler", async () => {
    const received: Array<typeof draft> = [];
    const row: PendingExecutionTask = { ...draft, id: "ptq_live", createdAt: 1 };
    const unregister = registerPendingTaskQueueEnqueueHandler("session-1", (task) => {
      received.push(task);
      return row;
    });

    const result = await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(result).toBe(row);
    expect(received).toEqual([draft]);
    expect(queueByKey.size).toBe(0);
    unregister();
  });

  test("appends to the stored queue when no foreground owner is registered", async () => {
    const result = await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(result?.id).toBeTruthy();
    expect(result?.createdAt).toBeGreaterThan(0);
    expect(storedPrompts("session-1", "/repo")).toEqual(["继续跑测试"]);
  });

  test("keeps every message when enqueued concurrently without an owner", async () => {
    await Promise.all([
      enqueuePendingTaskExternally({
        sessionId: "session-1",
        repositoryPath: "/repo",
        task: { ...draft, promptText: "第一条" },
      }),
      enqueuePendingTaskExternally({
        sessionId: "session-1",
        repositoryPath: "/repo",
        task: { ...draft, promptText: "第二条" },
      }),
    ]);

    expect(storedPrompts("session-1", "/repo")).toEqual(["第一条", "第二条"]);
  });

  test("preserves existing stored tasks and isolates sessions", async () => {
    queueByKey.set(storageKey("session-1", "/repo"), [
      { ...draft, promptText: "已在队列", id: "ptq_old", createdAt: 1 },
    ]);

    await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });
    await enqueuePendingTaskExternally({
      sessionId: "session-2",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(storedPrompts("session-1", "/repo")).toEqual(["已在队列", "继续跑测试"]);
    expect(storedPrompts("session-2", "/repo")).toEqual(["继续跑测试"]);
  });

  test("returns null when the stored queue write fails", async () => {
    writeFailureKeys.add(storageKey("session-1", "/repo"));

    const result = await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(result).toBeNull();
  });

  test("falls back to the stored queue after the foreground handler unregisters", async () => {
    const unregister = registerPendingTaskQueueEnqueueHandler(
      "session-1",
      (task) => ({ ...task, id: "ptq_live", createdAt: 1 }),
    );
    unregister();

    await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(storedPrompts("session-1", "/repo")).toEqual(["继续跑测试"]);
  });

  test("keeps the remaining pane handler when one of two registers unmounts", async () => {
    const first = registerPendingTaskQueueEnqueueHandler("session-1", (task) => ({
      ...task,
      id: "ptq_first",
      createdAt: 1,
    }));
    registerPendingTaskQueueEnqueueHandler("session-1", (task) => ({
      ...task,
      id: "ptq_second",
      createdAt: 2,
    }));

    first();
    const result = await enqueuePendingTaskExternally({
      sessionId: "session-1",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(result?.id).toBe("ptq_second");
    expect(queueByKey.size).toBe(0);
  });

  test("rejects an empty session id", async () => {
    const result = await enqueuePendingTaskExternally({
      sessionId: "   ",
      repositoryPath: "/repo",
      task: draft,
    });

    expect(result).toBeNull();
    expect(queueByKey.size).toBe(0);
  });
});
