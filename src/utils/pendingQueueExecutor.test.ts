import { describe, expect, test } from "bun:test";
import {
  inferPendingQueueTargetFromPrompt,
  PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
  resolvePendingQueueExecutorDisplayLabel,
  resolveReplayPendingTask,
} from "./pendingQueueExecutor";

describe("pendingQueueExecutor", () => {
  test("main session queue uses executor label without model", () => {
    expect(
      inferPendingQueueTargetFromPrompt([{ type: "text", text: "继续增强" }], "火山 glm-latest"),
    ).toEqual({
      executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
      targetType: "main",
    });
  });

  test("display label ignores legacy model executor labels for main tasks", () => {
    expect(
      resolvePendingQueueExecutorDisplayLabel({
        executorLabel: "火山 glm-latest",
        targetType: "main",
      }),
    ).toBe("主会话");
  });

  test("replay dispatches directly only when the session is idle and the queue is empty", () => {
    for (const sessionStatus of ["idle", "completed", "cancelled", "error", undefined]) {
      expect(resolveReplayPendingTask("继续", { sessionStatus, pendingTaskCount: 0 })).toBeNull();
    }
  });

  test("replay enqueues instead of being silently rejected while the session is busy", () => {
    for (const sessionStatus of ["running", "connecting"]) {
      expect(resolveReplayPendingTask("继续", { sessionStatus, pendingTaskCount: 0 })).toEqual({
        promptText: "继续",
        executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
        targetType: "main",
      });
    }
  });

  test("replay keeps FIFO order behind tasks already waiting in the queue", () => {
    expect(resolveReplayPendingTask("继续", { sessionStatus: "idle", pendingTaskCount: 2 })).toEqual({
      promptText: "继续",
      executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
      targetType: "main",
    });
  });
});
