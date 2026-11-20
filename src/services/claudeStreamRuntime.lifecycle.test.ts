import { afterAll, afterEach, beforeAll, describe, expect, mock, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { createClaudeStreamRuntime } from "./claudeStreamRuntime";
import { ONESHOT_DEFERRED_COMPLETE_FORCE_MS } from "../hooks/useClaudeSessions.transcript";
import {
  resolveTabIdForClaudeStream,
  resolveTabIdFromCompletePayload,
} from "../hooks/useClaudeSessions.helpers";
import type { ClaudeSession } from "../types";
import { getEngineMetrics, resetEngineMetricsForTests } from "../stores/executionEngineMetricsStore";

const previousWindow = globalThis.window;
const previousDocument = globalThis.document;
const dom = new Window();
beforeAll(() => {
  Object.assign(globalThis, { window: dom, document: dom.document });
});
afterAll(() => {
  Object.assign(globalThis, { window: previousWindow, document: previousDocument });
  dom.happyDOM.cancelAsync();
});
afterEach(() => setSystemTime());
function harness() {
  const session: ClaudeSession = {
    id: "tab", claudeSessionId: "real", repositoryPath: "/tmp/repo", repositoryName: "repo",
    model: "", status: "running", connectionKind: "oneshot", createdAt: 0, pendingPrompt: "",
    messages: [
      { id: "u", role: "user", content: "hello", timestamp: 1 },
      { id: "a", role: "assistant", content: "done", timestamp: 2, parts: [{ type: "text", text: "done" }] },
    ],
  };
  const deps: Parameters<typeof createClaudeStreamRuntime>[0] = {
    sessionsRef: { current: [session] }, streamingTargetIdRef: { current: "tab" },
    sessionIdMapRef: { current: new Map() }, lastStreamLineBySessionRef: { current: new Map() },
    lastStreamTextBySessionRef: { current: new Map() }, lastUserSendNonceRef: { current: 1 },
    assistantStreamTextByTabRef: { current: new Map() },
    expectedTurnNonceByTabIdRef: { current: new Map([["tab", 1], ["real", 1]]) },
    setSessions: (update) => { deps.sessionsRef.current = update(deps.sessionsRef.current); },
    setActiveSessionId: () => {}, ingestAskUserQuestionFromMessageParts: () => {},
    ingestStreamAssistText: () => {}, ingestTodosFromSessionMessages: () => {},
    finalizeTodosAfterSuccessfulTurn: () => {}, migrateSessionKey: () => {},
    notifyCompletion: mock(() => {}), resolveTabIdForClaudeStream: () => "tab",
    resolveTabIdFromCompletePayload: () => "tab",
    resolveSuccessFromCompletePayload: (payload) => (payload as { success: boolean }).success,
  };
  return { deps, runtime: createClaudeStreamRuntime(deps) };
}

describe("stream completion lifecycle", () => {
  test("流式模型请求完成即更新速度，即使问答仍在执行且窗口在后台", () => {
    resetEngineMetricsForTests();
    setSystemTime(2001);
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "hidden" });
    const { deps, runtime } = harness();
    try {
      runtime.handleOutputForSendTab("tab", { type: "stream_event", event: { type: "message_start", message: { id: "request" } } });
      runtime.handleOutputForSendTab("tab", { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 100 } } });
      expect(deps.sessionsRef.current[0]!.status).toBe("running");
      expect(getEngineMetrics().claude).toEqual({ outputTokens: 100, elapsedMs: 2000, samples: 1, updatedAt: 2001 });
    } finally {
      runtime.dispose();
      resetEngineMetricsForTests();
      Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    }
  });
  test("30 路交错流式一帧提交，完成前刷新不丢其它会话内容", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    const originalRaf = window.requestAnimationFrame;
    const originalCancel = window.cancelAnimationFrame;
    let frame: FrameRequestCallback | undefined;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = () => { frame = undefined; };
    const { deps, runtime } = harness();
    runtime.dispose();
    deps.sessionsRef.current = Array.from({ length: 30 }, (_, index) => ({
      ...deps.sessionsRef.current[0]!, id: `tab-${index}`, claudeSessionId: `real-${index}`,
      executionEngine: "codex", connectionKind: "streaming-resident", messages: [],
    }));
    deps.expectedTurnNonceByTabIdRef!.current = new Map(
      deps.sessionsRef.current.map((s) => [s.id, 1]),
    );
    let commits = 0;
    const bound = createClaudeStreamRuntime({ ...deps,
      resolveTabIdForClaudeStream: (_sessions, _sid, fallback) => fallback ?? null,
      resolveTabIdFromCompletePayload: () => "tab-0",
      setSessions: (update) => { commits++; deps.setSessions(update); },
    });
    const send = (index: number, text: string) => bound.handleOutputForSendTab(`tab-${index}`, {
      type: "stream_event", event: { type: "content_block_delta",
        delta: { type: "text_delta", text } },
    });
    try {
      for (let token = 0; token < 20; token++) {
        for (let index = 0; index < 30; index++) send(index, `${index}:${token} `);
      }
      expect(commits).toBe(0);
      const callback = frame;
      frame = undefined;
      callback?.(0);
      expect(commits).toBe(1);
      for (let index = 0; index < 30; index++) {
        expect(deps.sessionsRef.current[index]!.messages.at(-1)!.content).toBe(
          Array.from({ length: 20 }, (_, token) => `${index}:${token} `).join("").trimEnd(),
        );
        send(index, "final ");
      }
      expect(bound.handleCompleteForSendTab("tab-0", { success: true }, 1)).toBe(true);
      expect(deps.sessionsRef.current[0]!.status).toBe("idle");
      for (let index = 1; index < 30; index++) {
        expect(deps.sessionsRef.current[index]!.status).toBe("running");
        expect(deps.sessionsRef.current[index]!.messages.at(-1)!.content).toEndWith("final");
      }
    } finally {
      bound.dispose();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancel;
    }
  });

  test("completed turns append elapsed time exactly once", () => {
    setSystemTime(new Date(50_001));
    const { deps, runtime } = harness();
    try {
      expect(runtime.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(true);
      expect(deps.sessionsRef.current[0]!.messages.at(-1)?.content).toBe("用时 50秒");
      runtime.handleCompleteForSendTab("tab", { success: true }, 1);
      expect(deps.sessionsRef.current[0]!.messages.filter((message) => message.content.startsWith("用时 "))).toHaveLength(1);
    } finally { runtime.dispose(); }
  });

  test("an empty successful terminal turn settles once while disk recovery remains available", () => {
    const scheduled: Array<() => void> = [];
    const originalSetTimeout = window.setTimeout;
    window.setTimeout = ((callback: () => void) => {
      scheduled.push(callback);
      return scheduled.length;
    }) as typeof window.setTimeout;
    const { deps, runtime } = harness();
    runtime.dispose();
    deps.sessionsRef.current[0]!.repositoryName = "repo/员工:终端01";
    deps.sessionsRef.current[0]!.messages = [deps.sessionsRef.current[0]!.messages[0]!];
    const reload = mock(async () => {});
    const bound = createClaudeStreamRuntime({ ...deps, reloadTranscriptFromDisk: reload });
    try {
      expect(bound.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(true);
      expect(deps.sessionsRef.current[0]!.status).toBe("completed");
      expect(deps.expectedTurnNonceByTabIdRef!.current.size).toBe(0);
      expect(bound.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(false);
      expect(deps.notifyCompletion).toHaveBeenCalledTimes(1);
      for (const callback of scheduled) callback();
      expect(reload).toHaveBeenCalledTimes(3);
    } finally {
      bound.dispose();
      window.setTimeout = originalSetTimeout;
    }
  });

  test("a failed empty turn cannot reuse the previous reply as its preview or hide the failure hint", () => {
    const { deps, runtime } = harness();
    deps.sessionsRef.current[0]!.messages.push({ id: "u2", role: "user", content: "next", timestamp: 3 });
    try {
      expect(runtime.handleCompleteForSendTab("tab", { success: false }, 1)).toBe(true);
      expect(deps.notifyCompletion).toHaveBeenCalledWith(expect.objectContaining({ success: false, previewRaw: "" }));
      expect(deps.sessionsRef.current[0]!.messages.some((message) => message.content.includes("未产出可见回复"))).toBe(true);
      expect(deps.sessionsRef.current[0]!.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    } finally { runtime.dispose(); }
  });

  test("text and reasoning deltas skip history scans while tool updates still publish", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    let frame: FrameRequestCallback | undefined;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = () => { frame = undefined; };
    const { deps, runtime } = harness();
    runtime.dispose();
    const ingest = mock(() => {});
    const bound = createClaudeStreamRuntime({ ...deps, ingestTodosFromSessionMessages: ingest });
    const flush = () => {
      const callback = frame;
      frame = undefined;
      callback?.(0);
    };
    try {
      for (let i = 0; i < 50; i += 1) {
        bound.handleOutputForSendTab("tab", {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: `词${i} ` } },
        });
      }
      bound.handleOutputForSendTab("tab", {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "思考中" } },
      });
      flush();
      expect(ingest).not.toHaveBeenCalled();
      expect(deps.sessionsRef.current[0]!.messages.at(-1)!.content).toContain("词49");
      expect(deps.sessionsRef.current[0]!.messages.at(-1)!.parts).toContainEqual({
        type: "reasoning", text: "思考中",
      });

      for (const name of ["TodoWrite", "ExitPlanMode"]) {
        bound.handleOutputForSendTab("tab", {
          type: "assistant",
          message: { content: [{ type: "tool_use", id: name, name, input: {} }] },
        });
        flush();
      }
      expect(ingest).toHaveBeenCalledTimes(2);
      bound.handleOutputForSendTab("tab", {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "TodoWrite", content: "updated" }] },
      });
      flush();
      expect(ingest).toHaveBeenCalledTimes(3);
      expect(deps.sessionsRef.current[0]!.messages.at(-1)!.parts).toContainEqual(
        expect.objectContaining({ type: "tool_use", id: "TodoWrite", status: "completed", output: "updated" }),
      );
    } finally {
      bound.dispose();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  test("hidden windows commit final status before notifying and consume completion only once", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "hidden" });
    const { deps, runtime } = harness();
    let notifications = 0;
    deps.notifyCompletion = () => {};
    // The runtime captures callbacks at construction, so bind the observer before rebuilding.
    runtime.dispose();
    const bound = createClaudeStreamRuntime({ ...deps, notifyCompletion: () => {
      notifications += 1;
      expect(deps.sessionsRef.current[0]!.status).toBe("completed");
      expect(bound.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(false);
    } });
    try {
      expect(bound.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(true);
      expect(deps.sessionsRef.current[0]!.status).toBe("completed");
      expect(deps.expectedTurnNonceByTabIdRef!.current.size).toBe(0);
      expect(notifications).toBe(1);
      dom.document.dispatchEvent(new dom.Event("visibilitychange"));
      expect(notifications).toBe(1);
    } finally { bound.dispose(); }
  });

  test("an old completion cannot finish a newer turn", () => {
    const { deps, runtime } = harness();
    deps.expectedTurnNonceByTabIdRef!.current = new Map([["tab", 2], ["real", 2]]);
    try {
      expect(runtime.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(false);
      expect(deps.sessionsRef.current[0]!.status).toBe("running");
      expect(deps.notifyCompletion).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });

  test("quiet tool-only output reaches the forced finalizer even after duplicate complete", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    const originalSetTimeout = window.setTimeout;
    window.setTimeout = ((callback: () => void, delay: number) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    }) as typeof window.setTimeout;
    const now = Date.now();
    setSystemTime(now);
    const { deps, runtime } = harness();
    deps.sessionsRef.current[0]!.messages[1]!.parts = [
      { type: "tool_use", id: "tool", name: "Read", input: {}, status: "running" },
    ];
    try {
      expect(runtime.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(false);
      const count = scheduled.length;
      setSystemTime(now + 1000);
      expect(runtime.handleCompleteForSendTab("tab", { success: true }, 1)).toBe(false);
      expect(scheduled).toHaveLength(count);
      const last = scheduled.at(-1)!;
      expect(last.delay).toBeGreaterThanOrEqual(ONESHOT_DEFERRED_COMPLETE_FORCE_MS);
      setSystemTime(now + last.delay);
      last.callback();
      expect(deps.sessionsRef.current[0]!.status).toBe("completed");
      expect(deps.notifyCompletion).toHaveBeenCalledTimes(1);
    } finally {
      runtime.dispose();
      window.setTimeout = originalSetTimeout;
    }
  });

  test("定向通道 handleOutputForSendTab 锁定目标标签，不被共享 claudeSessionId 的前序标签劫持", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    const originalRaf = window.requestAnimationFrame;
    const originalCancel = window.cancelAnimationFrame;
    let frame: FrameRequestCallback | undefined;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = () => { frame = undefined; };
    const { deps, runtime } = harness();
    runtime.dispose();
    deps.sessionsRef.current = [
      { ...deps.sessionsRef.current[0]!, id: "disk-row", claudeSessionId: "shared-uuid", messages: [] },
      { ...deps.sessionsRef.current[0]!, id: "tab-B", claudeSessionId: "shared-uuid", messages: [] },
    ];
    const bound = createClaudeStreamRuntime({
      ...deps,
      resolveTabIdForClaudeStream: (list, lineSid, refTid) =>
        resolveTabIdForClaudeStream(list, lineSid, refTid, deps.sessionIdMapRef.current),
      resolveTabIdFromCompletePayload: (payload, list, refTid) =>
        resolveTabIdFromCompletePayload(payload, list, refTid, deps.sessionIdMapRef.current),
    });
    try {
      bound.handleOutputForSendTab("tab-B", {
        type: "assistant",
        session_id: "shared-uuid",
        message: { content: [{ type: "text", text: "只属于 tab-B 的回复" }] },
      });
      frame?.(0);
      expect(deps.sessionsRef.current[0]!.messages).toHaveLength(0);
      expect(deps.sessionsRef.current[1]!.messages.at(-1)?.content).toBe("只属于 tab-B 的回复");
    } finally {
      bound.dispose();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancel;
    }
  });

  test("单屏全局通道丢弃不属于当前 refTid 的外来 session_id，且完结事件按真实会话 nonce 结算", () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, value: "visible" });
    const originalRaf = window.requestAnimationFrame;
    const originalCancel = window.cancelAnimationFrame;
    let frame: FrameRequestCallback | undefined;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = () => { frame = undefined; };
    const { deps, runtime } = harness();
    runtime.dispose();
    deps.sessionsRef.current = [
      { ...deps.sessionsRef.current[0]!, id: "tab-A", claudeSessionId: "uuid-A", status: "running", messages: [{ id: "uA", role: "user", content: "问A", timestamp: 1 }] },
      { ...deps.sessionsRef.current[0]!, id: "tab-B", claudeSessionId: "uuid-B", status: "running", messages: [{ id: "uB", role: "user", content: "问B", timestamp: 2 }] },
    ];
    deps.streamingTargetIdRef.current = "tab-B";
    deps.expectedTurnNonceByTabIdRef!.current = new Map([["tab-A", 1], ["tab-B", 2]]);
    const bound = createClaudeStreamRuntime({
      ...deps,
      resolveTabIdForClaudeStream: (list, lineSid, refTid) =>
        resolveTabIdForClaudeStream(list, lineSid, refTid, deps.sessionIdMapRef.current),
      resolveTabIdFromCompletePayload: (payload, list, refTid) =>
        resolveTabIdFromCompletePayload(payload, list, refTid, deps.sessionIdMapRef.current),
    });
    try {
      // 外来 session_id 绝不能落进 tab-B
      bound.handleOutput({
        type: "assistant",
        session_id: "uuid-foreign",
        message: { content: [{ type: "text", text: "外来串流内容" }] },
      });
      // 属于 tab-A 的流式行应正确进入 tab-A 而不是 tab-B
      bound.handleOutput({
        type: "assistant",
        session_id: "uuid-A",
        message: { content: [{ type: "text", text: "A 的回复" }] },
      });
      frame?.(0);
      expect(deps.sessionsRef.current[0]!.messages.at(-1)?.content).toBe("A 的回复");
      expect(deps.sessionsRef.current[1]!.messages).toHaveLength(1);
      // tab-A 的 complete 应使用 tab-A 的 nonce 完成 tab-A，不影响正在运行的 tab-B
      bound.handleComplete({ session_id: "uuid-A", success: true });
      expect(deps.sessionsRef.current[0]!.status).toBe("completed");
      expect(deps.sessionsRef.current[1]!.status).toBe("running");
    } finally {
      bound.dispose();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancel;
    }
  });
});
