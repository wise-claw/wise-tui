import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ClaudeSession } from "../types";
import type { SessionActionHandlersDeps } from "./useClaudeSessions.sessionActions";
import { beginSessionTurn, endSessionTurn, hasActiveSessionTurn, observeSessionTurnStatus, subscribeSessionTurns, resetSessionTurnStoreForTests } from "../stores/sessionTurnStore";
import { seedModelProfileStoreCache } from "../stores/modelProfileStoreCache";

mock.module("@tauri-apps/api/core", () => ({
  invoke: async () => undefined,
  isTauri: () => false,
  Channel: class {},
  transformCallback: () => 0,
  PluginListener: class {},
  addPluginListener: async () => ({ id: 0 }),
  convertFileSrc: (path: string) => path,
}));
const { createSessionActionHandlers } = await import("./useClaudeSessions.sessionActions");

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function harness() {
  const session: ClaudeSession = {
    id: "tab", claudeSessionId: null, repositoryPath: "/tmp/repo", repositoryName: "repo",
    model: "", status: "idle", messages: [], createdAt: 0, pendingPrompt: "",
  };
  const deps: SessionActionHandlersDeps = {
    sessionsRef: { current: [session] },
    dispatchAbortByTabRef: { current: new Map() },
    executionTeardownByTabRef: { current: new Map() },
    sessionIdMapRef: { current: new Map() },
    executeSessionRetryCountRef: { current: new Map() },
    recentExecutePromptBySessionRef: { current: new Map() },
    streamingProcessByTabRef: { current: new Map() },
    streamingProcessActivityByTabRef: { current: new Map() },
    streamingTargetIdRef: { current: null },
    streamTurnSeqRef: { current: 0 },
    lastUserSendNonceRef: { current: 0 },
    assistantStreamTextByTabRef: { current: new Map() },
    expectedTurnNonceByTabIdRef: { current: new Map() },
    registryBootstrapDeadlineByClaudeSidRef: { current: new Map() },
    claudeInvocationInflightRef: { current: new Map() },
    pendingTurnFailoverRef: { current: null },
    attemptTurnFailoverAndRetryRef: { current: async () => false },
    claudeSessionsOptionsRef: { current: undefined },
    streamingSessionStreamDetachByTabRef: { current: new Map() },
    diskLoadDoneRef: { current: new Set() },
    diskTailLinesBySessionRef: { current: new Map() },
    workflowRunBySessionRef: { current: new Map() },
    deferredBackgroundCompactRef: { current: new Map() },
    activeSessionId: "tab", setActiveSessionId: () => {},
    setSessions: (action) => {
      deps.sessionsRef.current = typeof action === "function" ? action(deps.sessionsRef.current) : action;
      for (const row of deps.sessionsRef.current) observeSessionTurnStatus(row.id, row.status === "running" || row.status === "connecting");
    },
    commitSessions: (update) => deps.setSessions(update),
    clearStreamStallTimer: mock(() => {}), scheduleStreamStallTimer: mock(() => {}),
    resolveSessionExecutionEngine: () => "claude",
    runClaudeTurnWithContextGuard: mock(async () => {}),
    cancelHostExecutionForTab: mock(async () => {}),
    detachClaudeInvocationsForSessionKey: () => {},
    purgeStreamSidecarsForSession: () => new Set(),
  };
  return { deps, actions: createSessionActionHandlers(deps) };
}

beforeEach(resetSessionTurnStoreForTests);
describe("session dispatch lifecycle", () => {
  test("a rejected missing session never starts later in the background", async () => {
    const { deps, actions } = harness();
    expect(actions.executeSession("missing", "hello")).toBe(false);
    deps.sessionsRef.current.push({ ...deps.sessionsRef.current[0]!, id: "missing" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(deps.runClaudeTurnWithContextGuard).not.toHaveBeenCalled();
    expect(deps.executeSessionRetryCountRef.current.size).toBe(0);
  });
  test("empty input is rejected without creating a turn or bubble", () => {
    const { deps, actions } = harness();
    expect(actions.executeSession("tab", "  ")).toBe(false);
    expect(hasActiveSessionTurn("tab")).toBe(false);
    expect(deps.sessionsRef.current[0]!.messages).toHaveLength(0);
  });
  test("repeated clicks spawn once; a different message stays with its caller", () => {
    const { deps, actions } = harness();
    expect(actions.executeSession("tab", "hello")).toBe(true);
    expect(actions.executeSession("tab", "hello")).toBe(true);
    expect(actions.executeSession("tab", "next")).toBe(false);
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledTimes(1);
    expect(deps.sessionsRef.current[0]!.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
  test("blocked fresh dispatch does not erase the existing process mapping", () => {
    const { deps, actions } = harness();
    deps.sessionIdMapRef.current.set("tab", "real");
    deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    deps.claudeSessionsOptionsRef.current = { beforeSpawnClaudeRef: { current: () => ({ ok: false, message: "blocked" }) } };
    expect(actions.executeTerminalSession("tab", "hello")).toBe(false);
    expect(deps.sessionIdMapRef.current.get("tab")).toBe("real");
    expect(deps.streamingProcessByTabRef.current.has("tab")).toBe(true);
  });
  test("late failure of a superseded turn cannot overwrite the new turn", async () => {
    const { deps, actions } = harness();
    const old = deferred();
    deps.runClaudeTurnWithContextGuard = mock(() => old.promise);
    const bound = createSessionActionHandlers(deps);
    bound.executeSession("tab", "old");
    endSessionTurn("tab");
    beginSessionTurn("tab");
    deps.pendingTurnFailoverRef.current = { ...deps.pendingTurnFailoverRef.current!, prompt: "new", turnNonce: 999 };
    old.reject(new Error("old startup failed"));
    await tick();
    expect(deps.sessionsRef.current[0]!.status).toBe("running");
    expect(deps.pendingTurnFailoverRef.current?.prompt).toBe("new");
    expect(hasActiveSessionTurn("tab")).toBe(true);
  });
  test("startup failure allows immediate retry of the same text", async () => {
    const { deps } = harness();
    deps.runClaudeTurnWithContextGuard = mock(async () => { throw new Error("spawn failed"); });
    const actions = createSessionActionHandlers(deps);
    actions.executeSession("tab", "hello");
    await tick();
    expect(hasActiveSessionTurn("tab")).toBe(false);
    expect(actions.executeSession("tab", "hello")).toBe(true);
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledTimes(2);
    await tick();
  });
  test("cancel blocks a new spawn until the old host cancellation completes", async () => {
    const { deps } = harness();
    const stop = deferred();
    deps.cancelHostExecutionForTab = mock(() => stop.promise);
    const actions = createSessionActionHandlers(deps);
    actions.executeSession("tab", "hello");
    const signal = deps.dispatchAbortByTabRef.current.get("tab")!.signal;
    actions.cancelSession("tab");
    expect(signal.aborted).toBe(true);
    expect(actions.executeSession("tab", "next")).toBe(false);
    expect(hasActiveSessionTurn("tab")).toBe(true);
    let wokeAfterStop = false;
    const unsubscribe = subscribeSessionTurns(() => {
      if (!hasActiveSessionTurn("tab")) wokeAfterStop = true;
    });
    stop.resolve();
    await deps.executionTeardownByTabRef.current.get("tab");
    unsubscribe();
    expect(wokeAfterStop).toBe(true);
    expect(actions.executeSession("tab", "next")).toBe(true);
  });
  test("blocked send rejects before clearing buffers or advancing the nonce", async () => {
    const { deps, actions } = harness();
    deps.assistantStreamTextByTabRef.current.set("tab", "keep");
    deps.claudeSessionsOptionsRef.current = { beforeSpawnClaudeRef: { current: () => ({ ok: false, message: "blocked" }) } };
    await expect(actions.sendMessageToSession("tab", "hello")).rejects.toThrow("blocked");
    expect(deps.streamTurnSeqRef.current).toBe(0);
    expect(deps.assistantStreamTextByTabRef.current.get("tab")).toBe("keep");
    expect(hasActiveSessionTurn("tab")).toBe(false);
  });
  test("send registers a turn and clears it on failure", async () => {
    const { deps } = harness();
    const run = deferred();
    deps.runClaudeTurnWithContextGuard = mock(() => run.promise);
    const actions = createSessionActionHandlers(deps);
    const pending = actions.sendMessageToSession("tab", "hello");
    expect(hasActiveSessionTurn("tab")).toBe(true);
    run.reject(new Error("failed"));
    await expect(pending).rejects.toThrow("failed");
    expect(hasActiveSessionTurn("tab")).toBe(false);
    expect(deps.clearStreamStallTimer).toHaveBeenCalledWith("tab");
  });
  test("send refuses an active turn before changing its signal, nonce, buffers or history", async () => {
    const { deps, actions } = harness();
    actions.executeSession("tab", "first");
    const controller = deps.dispatchAbortByTabRef.current.get("tab");
    const nonce = deps.expectedTurnNonceByTabIdRef.current.get("tab");
    deps.assistantStreamTextByTabRef.current.set("tab", "partial reply");
    await expect(actions.sendMessageToSession("tab", "second")).rejects.toThrow("仍在执行");
    expect(deps.dispatchAbortByTabRef.current.get("tab")).toBe(controller);
    expect(controller?.signal.aborted).toBe(false);
    expect(deps.expectedTurnNonceByTabIdRef.current.get("tab")).toBe(nonce);
    expect(deps.assistantStreamTextByTabRef.current.get("tab")).toBe("partial reply");
    expect(deps.sessionsRef.current[0]!.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledTimes(1);
  });
  test("send uses the synchronous turn gate even before running status is observed", async () => {
    const { deps, actions } = harness();
    beginSessionTurn("tab");
    await expect(actions.sendMessageToSession("tab", "hello")).rejects.toThrow("仍在执行");
    expect(deps.runClaudeTurnWithContextGuard).not.toHaveBeenCalled();
  });
  test("send accepts backend session aliases and dispatches to the stable tab", async () => {
    const { deps, actions } = harness();
    deps.sessionsRef.current[0]!.claudeSessionId = "real";
    await actions.sendMessageToSession("real", "hello");
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledWith(expect.objectContaining({ tabSessionId: "tab", resumeClaudeSid: "real" }));
    expect(hasActiveSessionTurn("tab")).toBe(true);
    expect(hasActiveSessionTurn("real")).toBe(false);
  });
  test("the resolved Gemini engine dispatches through the turn guard and keeps its own model", async () => {
    const { deps } = harness();
    seedModelProfileStoreCache({
      profiles: [],
      activeProfileId: null,
      activeCodexProfileId: null,
      activeOpencodeProfileId: null,
      effectiveModel: "claude-opus-4-8",
      effectiveCodexModel: null,
      effectiveOpencodeModel: null,
    });
    deps.sessionsRef.current[0] = {
      ...deps.sessionsRef.current[0]!,
      executionEngine: "gemini",
      model: "gemini-2.5-pro",
    };
    deps.resolveSessionExecutionEngine = () => "gemini";
    const run = deferred();
    deps.runClaudeTurnWithContextGuard = mock(() => run.promise);
    expect(createSessionActionHandlers(deps).executeSession("tab", "hello")).toBe(true);
    await tick();
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledWith(
      expect.objectContaining({ tabSessionId: "tab", modelArg: "gemini-2.5-pro" }),
    );
    expect(hasActiveSessionTurn("tab")).toBe(true);
    run.resolve();
    await tick();
  });
  test("Gemini follow-up registers a turn and dispatches through the turn guard", async () => {
    const { deps } = harness();
    deps.sessionsRef.current[0] = {
      ...deps.sessionsRef.current[0]!,
      executionEngine: "gemini",
      model: "gemini-2.5-flash",
    };
    deps.resolveSessionExecutionEngine = () => "gemini";
    await createSessionActionHandlers(deps).sendMessageToSession("tab", "hello");
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledWith(
      expect.objectContaining({ tabSessionId: "tab", prompt: "hello", modelArg: "gemini-2.5-flash" }),
    );
    expect(hasActiveSessionTurn("tab")).toBe(true);
    expect(deps.sessionsRef.current[0]!.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
  test("close cancels the host and late startup rejection cannot restore the removed tab", async () => {
    const { deps } = harness();
    const run = deferred();
    deps.runClaudeTurnWithContextGuard = mock(() => run.promise);
    const actions = createSessionActionHandlers(deps);
    actions.executeSession("tab", "hello");
    actions.closeSession("tab");
    expect(deps.cancelHostExecutionForTab).toHaveBeenCalledWith("tab", null);
    expect(deps.sessionsRef.current).toHaveLength(0);
    run.reject(new Error("late failure"));
    await tick();
    expect(deps.sessionsRef.current).toHaveLength(0);
    expect(hasActiveSessionTurn("tab")).toBe(false);
  });
  test("send passes normalized slash commands to execution", async () => {
    const { deps, actions } = harness();
    await actions.sendMessageToSession("tab", "  /compact  ");
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledWith(expect.objectContaining({ prompt: "/compact" }));
  });

  test("deepseek keeps the dsh catalog model instead of the Claude profile model", async () => {
    const { deps } = harness();
    seedModelProfileStoreCache({
      profiles: [],
      activeProfileId: null,
      activeCodexProfileId: null,
      activeOpencodeProfileId: null,
      effectiveModel: "claude-opus-4-8",
      effectiveCodexModel: null,
      effectiveOpencodeModel: null,
    });
    const dshModel = '["deepseek-official","deepseek-flash"]';
    deps.sessionsRef.current[0] = {
      ...deps.sessionsRef.current[0]!,
      executionEngine: "deepseek",
      model: dshModel,
    };
    deps.resolveSessionExecutionEngine = () => "deepseek";
    const run = deferred();
    deps.runClaudeTurnWithContextGuard = mock(() => run.promise);
    const actions = createSessionActionHandlers(deps);
    actions.executeSession("tab", "hello");
    await tick();
    expect(deps.runClaudeTurnWithContextGuard).toHaveBeenCalledWith(
      expect.objectContaining({ modelArg: dshModel }),
    );
    run.resolve();
    await tick();
  });

});
