import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ClaudeEngineHandlersDeps } from "./useClaudeSessions.engines";
import type { ClaudeMessage, ClaudeSession } from "../types";

const invoke = mock(async (command: string) =>
  command === "codex_auth_status"
    ? { ready: true, mode: "chatgpt", detail: "Logged in using ChatGPT" }
    : undefined,
);
let releaseListener: (() => void) | undefined;
let delayListeners = false;
let failListeners = false;
const subscriptions: Array<{ event: string; handler: (event: { payload: unknown }) => void; active: boolean }> = [];
const detached = mock(() => {});
mock.module("@tauri-apps/api/core", () => ({
  invoke, isTauri: () => false, transformCallback: () => 0,
  Channel: class {}, PluginListener: class {}, addPluginListener: async () => ({ id: 0 }),
  convertFileSrc: (path: string) => path,
}));
mock.module("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    if (failListeners && event.startsWith("claude-error")) throw new Error("listen failed");
    if (delayListeners) {
      delayListeners = false;
      await new Promise<void>((resolve) => { releaseListener = resolve; });
    }
    const subscription = { event, handler, active: true };
    subscriptions.push(subscription);
    return () => { subscription.active = false; detached(); };
  },
}));
const { createClaudeEngineHandlers } = await import("./useClaudeSessions.engines");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  invoke.mockClear(); detached.mockClear(); releaseListener = undefined;
  delayListeners = false; failListeners = false; subscriptions.length = 0;
});
function harness() {
  const abort = new AbortController();
  const session: ClaudeSession = {
    id: "tab", claudeSessionId: null, repositoryPath: "/tmp/repo", repositoryName: "repo",
    model: "", status: "running", messages: [], createdAt: 0, pendingPrompt: "",
  };
  const deps: ClaudeEngineHandlersDeps = {
    dispatchAbortByTabRef: { current: new Map([["tab", abort]]) },
    streamRuntimeRef: { current: {
      handleOutputForSendTab: () => {}, handleErrorForSendTab: () => {}, handleCompleteForSendTab: () => true,
    } },
    sessionIdMapRef: { current: new Map() }, sessionsRef: { current: [session] },
    claudeInvocationInflightRef: { current: new Map() }, expectedTurnNonceByTabIdRef: { current: new Map([["tab", 1]]) },
    streamingProcessByTabRef: { current: new Map() }, streamingProcessActivityByTabRef: { current: new Map() },
    streamingSessionStreamDetachByTabRef: { current: new Map() }, streamingTargetIdRef: { current: "tab" },
    defaultConnectionKindRef: { current: "oneshot" }, claudeSessionsOptionsRef: { current: undefined },
    detachClaudeInvocationStreamsForTab: (tabId) => {
      for (const [inv, meta] of [...deps.claudeInvocationInflightRef.current]) {
        if (meta.tabId === tabId) { meta.detach(); deps.claudeInvocationInflightRef.current.delete(inv); }
      }
    }, keepInvocationStreamAfterTurnComplete: () => false,
    resolveSpawnExtrasForClaudePrompt: async () => null,
    commitSessions: (update) => { deps.sessionsRef.current = update(deps.sessionsRef.current); },
    scheduleStreamStallTimer: () => {},
  };
  return { abort, deps };
}
const params = { tabSessionId: "tab", turnNonce: 1, invokeConc: null, repositoryPath: "/tmp/repo", prompt: "hello", modelArg: undefined, resumeClaudeSid: null };


function runner(deps: ClaudeEngineHandlersDeps, engine: string) {
  const handlers = createClaudeEngineHandlers(deps);
  return engine === "claude" ? handlers.runClaudeOneshotWithInvocation
    : engine === "codex" ? handlers.runCodexOneshotWithInvocation
    : engine === "codex-rpc" ? handlers.runCodexRpcOneshotWithInvocation
    : engine === "opencode" ? handlers.runOpencodeOneshotWithInvocation
    : engine === "qoder" ? handlers.runQoderOneshotWithInvocation
    : engine === "deepseek" ? handlers.runDeepseekOneshotWithInvocation
    : engine === "codebuddy" ? handlers.runCodebuddyOneshotWithInvocation
    : handlers.runCursorOneshotWithInvocation;
}

for (const [engine, command, nested] of [
  ["claude", "execute_claude_code", false],
  ["codex", "execute_codex_code", false],
  ["codex-rpc", "execute_codex_rpc", true],
  ["cursor", "execute_cursor_acp", true],
  ["opencode", "execute_opencode_acp", true],
  ["qoder", "execute_qoder_code", false],
  ["deepseek", "execute_deepseek_acp", true],
  ["codebuddy", "execute_codebuddy_acp", true],
] as const) {
  test(`${engine} sends the original prompt through the actual transport`, async () => {
    const { deps } = harness();
    const user: ClaudeMessage = { id: 1, role: "user", content: "修复页面交互", parts: [], timestamp: 1 };
    deps.sessionsRef.current[0]!.messages.push(user);
    await runner(deps, engine)({ ...params, prompt: user.content, contextExecutionEngine: engine, cursorAgentId: null });
    const call = invoke.mock.calls.find(([name]) => name === command);
    expect(call).toBeDefined();
    const args = (call as unknown as [string, Record<string, unknown>])[1];
    const payload = (nested ? args.params : args) as { prompt: string };
    expect(payload.prompt).toBe(user.content);
    expect(deps.sessionsRef.current[0]!.messages[0]).toEqual(user);
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  });
}

for (const mode of ["resume", "streaming", "followup"] as const) {
  test(`Claude ${mode} does not add regression context to continuation`, async () => {
    const { deps } = harness();
    deps.sessionsRef.current[0]!.claudeSessionId = "real";
    if (mode === "followup") deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    const handlers = createClaudeEngineHandlers(deps);
    const run = mode === "resume" ? handlers.runClaudeOneshotWithInvocation : handlers.runClaudeStreamingWithInvocation;
    const prompt = "继续修复刚才的问题";
    await run({ ...params, prompt, resumeClaudeSid: "real" });
    const command = mode === "resume" ? "resume_claude_code" : mode === "streaming" ? "spawn_streaming_session" : "send_user_message_to_session";
    const call = invoke.mock.calls.find(([name]) => name === command);
    expect(call).toBeDefined();
    const args = (call as unknown as [string, Record<string, string>])[1];
    expect(args[mode === "streaming" ? "initialPrompt" : "prompt"]).toContain(prompt);
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  });
}

test("Claude native control commands reach transport unchanged", async () => {
  const { deps } = harness();
  await createClaudeEngineHandlers(deps).runClaudeOneshotWithInvocation({ ...params, prompt: "/compact 保留验收结论" });
  const call = invoke.mock.calls.find(([name]) => name === "execute_claude_code");
  expect((call as unknown as [string, { prompt: string }])[1].prompt).toBe("/compact 保留验收结论");
  for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
});

for (const engine of ["claude", "codex", "codex-rpc", "opencode", "qoder", "deepseek", "codebuddy", "cursor"] as const) {
  test(`${engine} refuses launch and releases partial listeners if event registration fails`, async () => {
    const { deps } = harness();
    failListeners = true;
    await expect(runner(deps, engine)({ ...params, contextExecutionEngine: engine, cursorAgentId: null })).rejects.toThrow("监听注册失败");
    expect(invoke.mock.calls.some(([command]) => command.startsWith("execute_"))).toBe(false);
    expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
    expect(subscriptions.filter((s) => s.active)).toHaveLength(0);
  });

  test(`${engine} retires old turn listeners and ignores their queued callbacks`, async () => {
    const { deps } = harness();
    deps.streamRuntimeRef.current!.handleOutputForSendTab = mock(() => {});
    deps.streamRuntimeRef.current!.handleCompleteForSendTab = mock(() => true);
    const run = runner(deps, engine);
    await run({ ...params, contextExecutionEngine: engine, cursorAgentId: null });
    const previous = [...subscriptions];
    for (let nonce = 2; nonce <= 20; nonce += 1) {
      deps.expectedTurnNonceByTabIdRef.current.set("tab", nonce);
      await run({ ...params, turnNonce: nonce, contextExecutionEngine: engine, cursorAgentId: null });
      expect(deps.claudeInvocationInflightRef.current.size).toBe(1);
      expect(subscriptions.filter((s) => s.active)).toHaveLength(6);
    }
    // Tauri may have already queued callbacks when unlisten finishes.
    for (const old of previous) old.handler({ payload: old.event.startsWith("claude-complete") ? { success: true } : "old output" });
    expect(deps.streamRuntimeRef.current!.handleOutputForSendTab).not.toHaveBeenCalled();
    expect(deps.streamRuntimeRef.current!.handleCompleteForSendTab).not.toHaveBeenCalled();
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  });
}

test("persistent Claude follow-ups keep one session subscription and reject disposed callbacks", async () => {
  const { deps } = harness();
  deps.sessionsRef.current[0]!.claudeSessionId = "real";
  deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
  deps.streamRuntimeRef.current!.handleOutputForSendTab = mock(() => {});
  const run = createClaudeEngineHandlers(deps).runClaudeStreamingWithInvocation;
  await run(params);
  const previous = [...subscriptions];
  await run({ ...params, turnNonce: 2 });
  expect(deps.claudeInvocationInflightRef.current.size).toBe(1);
  expect(subscriptions.filter((s) => s.active)).toHaveLength(3);
  for (const old of previous) old.handler({ payload: "old" });
  expect(deps.streamRuntimeRef.current!.handleOutputForSendTab).not.toHaveBeenCalled();
  for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
});

test("persistent follow-up registers listeners while reply language loads", async () => {
  const language = await import("../services/sessionDisplayLanguage");
  let releaseLanguage!: () => void;
  const load = spyOn(language, "ensureSessionDisplayLanguageLoaded").mockImplementation(
    () => new Promise((resolve) => { releaseLanguage = () => resolve("auto"); }),
  );
  try {
    const { deps } = harness();
    deps.sessionsRef.current[0]!.claudeSessionId = "real";
    deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    const pending = createClaudeEngineHandlers(deps).runClaudeStreamingWithInvocation(params);
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(subscriptions.filter((item) => item.active)).toHaveLength(3);
    expect(invoke.mock.calls.some(([command]) => command === "send_user_message_to_session")).toBe(false);
    releaseLanguage();
    await pending;
    expect(invoke.mock.calls.some(([command]) => command === "send_user_message_to_session")).toBe(true);
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  } finally {
    load.mockRestore();
  }
});

test("cancelling a persistent follow-up during language loading releases its listeners", async () => {
  const language = await import("../services/sessionDisplayLanguage");
  let releaseLanguage!: () => void;
  const load = spyOn(language, "ensureSessionDisplayLanguageLoaded").mockImplementation(
    () => new Promise((resolve) => { releaseLanguage = () => resolve("auto"); }),
  );
  try {
    const { abort, deps } = harness();
    deps.sessionsRef.current[0]!.claudeSessionId = "real";
    deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    const pending = createClaudeEngineHandlers(deps).runClaudeStreamingWithInvocation(params);
    await tick();
    abort.abort();
    releaseLanguage();
    await expect(pending).rejects.toThrow();
    expect(invoke.mock.calls.some(([command]) => command === "send_user_message_to_session")).toBe(false);
    expect(subscriptions.filter((item) => item.active)).toHaveLength(0);
    expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
  } finally {
    load.mockRestore();
  }
});

for (const engine of ["codex", "codex-rpc"] as const) {
  test(`${engine} interactive turns use the steerable app-server transport`, async () => {
    const { deps } = harness();
    deps.claudeSessionsOptionsRef.current = {
      resolveExecutionEngineRef: { current: () => engine },
    };
    await createClaudeEngineHandlers(deps).invokeClaudeTurn(params);
    expect(invoke.mock.calls.some(([command]) => command === "execute_codex_rpc")).toBe(true);
    expect(invoke.mock.calls.some(([command]) => command === "execute_codex_code")).toBe(false);
  });
}

test("Codex starts its authentication probe while listeners register", async () => {
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  try {
    const { deps } = harness();
    delayListeners = true;
    const pending = createClaudeEngineHandlers(deps).runCodexRpcOneshotWithInvocation({
      ...params, contextExecutionEngine: "codex-rpc",
    });
    await tick();
    expect(invoke.mock.calls.some(([command]) => command === "codex_auth_status")).toBe(true);
    expect(invoke.mock.calls.some(([command]) => command === "execute_codex_rpc")).toBe(false);
    releaseListener!();
    await pending;
    expect(invoke.mock.calls.some(([command]) => command === "execute_codex_rpc")).toBe(true);
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  } finally {
    Date.now = realNow;
    await (await import("../services/codex")).getCodexAuthStatus(true);
  }
});

for (const engine of ["codex", "codex-rpc"] as const) {
  test(`${engine} rechecks a missing auth result before showing the login prompt`, async () => {
    const codex = await import("../services/codex");
    const guide = await import("../services/codexAuthGuide");
    const status = spyOn(codex, "getCodexAuthStatus")
      .mockResolvedValueOnce({ ready: false, mode: "missing", detail: "old" })
      .mockResolvedValue({ ready: true, mode: "api_key", detail: "logged in" });
    const prompt = spyOn(guide, "promptCodexApiKeyLogin").mockResolvedValue();
    try {
      const { deps } = harness();
      delayListeners = true;
      const handlers = createClaudeEngineHandlers(deps);
      const run = engine === "codex" ? handlers.runCodexOneshotWithInvocation : handlers.runCodexRpcOneshotWithInvocation;
      const pending = run({ ...params, contextExecutionEngine: engine });
      await tick();
      expect(status).toHaveBeenCalledTimes(1);
      releaseListener!();
      await pending;
      expect(status).toHaveBeenCalledTimes(2);
      expect(prompt).not.toHaveBeenCalled();
      for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
    } finally {
      status.mockRestore();
      prompt.mockRestore();
    }
  });
}

test("cancelling during Claude spawn configuration prevents launch and releases listeners", async () => {
  const { abort, deps } = harness();
  let release!: () => void;
  deps.resolveSpawnExtrasForClaudePrompt = () => new Promise<null>((resolve) => { release = () => resolve(null); });
  const pending = createClaudeEngineHandlers(deps).runClaudeOneshotWithInvocation(params);
  await tick();
  abort.abort();
  release();
  await expect(pending).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
  expect(detached).toHaveBeenCalledTimes(6);
});

test("Claude prepares spawn configuration while event listeners are registering", async () => {
  const { deps } = harness();
  delayListeners = true;
  const prepare = mock(async () => null);
  deps.resolveSpawnExtrasForClaudePrompt = prepare;
  const pending = createClaudeEngineHandlers(deps).runClaudeOneshotWithInvocation(params);
  await tick();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalled();
  releaseListener!();
  await pending;
  expect(invoke.mock.calls.some(([command]) => command === "execute_claude_code")).toBe(true);
});

for (const mode of ["oneshot", "streaming", "followup"] as const) {
  test(`${mode} prepares listeners while context planning runs, and waits before sending`, async () => {
    const { deps } = harness();
    if (mode === "followup") {
      deps.sessionsRef.current[0]!.claudeSessionId = "real";
      deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    }
    let release!: () => void;
    const beforeSpawn = () => new Promise<void>((resolve) => { release = resolve; });
    const handlers = createClaudeEngineHandlers(deps);
    const run = mode === "oneshot" ? handlers.runClaudeOneshotWithInvocation : handlers.runClaudeStreamingWithInvocation;
    const pending = run({ ...params, beforeSpawn });
    await tick();
    expect(subscriptions.filter((item) => item.active)).toHaveLength(mode === "followup" ? 3 : 6);
    expect(invoke.mock.calls.some(([command]) => command.startsWith("execute_") || command === "spawn_streaming_session" || command === "send_user_message_to_session")).toBe(false);
    release();
    await pending;
    expect(invoke.mock.calls.length).toBeGreaterThan(0);
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  });
}

test("a failed context plan releases listeners and does not spawn", async () => {
  const { deps } = harness();
  await expect(createClaudeEngineHandlers(deps).runClaudeOneshotWithInvocation({
    ...params, beforeSpawn: async () => { throw new Error("planning failed"); },
  })).rejects.toThrow("planning failed");
  expect(invoke).not.toHaveBeenCalled();
  expect(subscriptions.filter((item) => item.active)).toHaveLength(0);
  expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
});

for (const mode of ["oneshot", "streaming", "followup"] as const) {
  test(`${mode} cancellation during context planning prevents launch and releases listeners`, async () => {
    const { abort, deps } = harness();
    if (mode === "followup") {
      deps.sessionsRef.current[0]!.claudeSessionId = "real";
      deps.streamingProcessByTabRef.current.set("tab", { claudeSessionId: "real" });
    }
    let release!: () => void;
    const beforeSpawn = () => new Promise<void>((resolve) => { release = resolve; });
    const handlers = createClaudeEngineHandlers(deps);
    const run = mode === "oneshot" ? handlers.runClaudeOneshotWithInvocation : handlers.runClaudeStreamingWithInvocation;
    const pending = run({ ...params, beforeSpawn });
    await tick();
    abort.abort();
    release();
    await expect(pending).rejects.toThrow();
    expect(invoke.mock.calls.some(([command]) => command.startsWith("execute_") || command === "spawn_streaming_session" || command === "send_user_message_to_session")).toBe(false);
    expect(subscriptions.filter((item) => item.active)).toHaveLength(0);
    expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
  });
}

test("a spawn configuration error releases all already registered listeners", async () => {
  const { deps } = harness();
  deps.resolveSpawnExtrasForClaudePrompt = async () => { throw new Error("config failed"); };
  await expect(createClaudeEngineHandlers(deps).runClaudeOneshotWithInvocation(params)).rejects.toThrow("config failed");
  expect(invoke).not.toHaveBeenCalled();
  expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
  expect(detached).toHaveBeenCalledTimes(6);
});

for (const engine of ["codex", "codex-rpc", "opencode", "qoder", "deepseek", "codebuddy", "cursor"] as const) {
  test(`cancelling while ${engine} listeners register prevents process launch and stale UI updates`, async () => {
    const { abort, deps } = harness();
    delayListeners = true;
    const handlers = createClaudeEngineHandlers(deps);
    const input = { ...params, contextExecutionEngine: engine };
    const run = engine === "codex" ? handlers.runCodexOneshotWithInvocation
      : engine === "codex-rpc" ? handlers.runCodexRpcOneshotWithInvocation
      : engine === "opencode" ? handlers.runOpencodeOneshotWithInvocation
      : engine === "qoder" ? handlers.runQoderOneshotWithInvocation
      : engine === "deepseek" ? handlers.runDeepseekOneshotWithInvocation
      : engine === "codebuddy" ? handlers.runCodebuddyOneshotWithInvocation
      : handlers.runCursorOneshotWithInvocation;
    const pending = run(input);
    await tick();
    const messagesBeforeCancel = deps.sessionsRef.current[0]!.messages.length;
    abort.abort();
    releaseListener!();
    await expect(pending).rejects.toThrow();
    expect(invoke.mock.calls.some(([command]) => command.startsWith("execute_"))).toBe(false);
    expect(deps.sessionsRef.current[0]!.messages).toHaveLength(messagesBeforeCancel);
    expect(deps.claudeInvocationInflightRef.current.size).toBe(0);
    expect(detached).toHaveBeenCalledTimes(6);
  });
}

test("Codex group messages keep user text verbatim and send group context separately", async () => {
  const { registerCollabSessionBinding, releaseCollabSessionBinding } = await import("../stores/collabSessionSpawnStore");
  const { deps } = harness();
  deps.claudeSessionsOptionsRef.current = { resolveExecutionEngineRef: { current: () => "codex" } };
  const original = "  开发页面\n\n```text\n原文内容\n```\n  ";
  const context = "群成员身份与运行上下文";
  registerCollabSessionBinding("tab", { kind: "attempt", attemptId: "raw-attempt", fencingToken: 1,
    taskId: "raw-task", requirementId: "raw-requirement", groupId: "raw-group", extras: { appendSystemPrompt: context } });
  try {
    await createClaudeEngineHandlers(deps).invokeClaudeTurn({ ...params, prompt: original });
    const call = invoke.mock.calls.find(([name]) => name === "execute_codex_rpc") as unknown as [string, { params: { prompt: string; systemContext: string } }];
    expect(call[1].params.prompt).toBe(original);
    expect(call[1].params.systemContext).toBe(context);
  } finally {
    releaseCollabSessionBinding("tab");
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  }
});

test("Codex preserves reply language in systemContext even when group context is present", async () => {
  const language = await import("../services/sessionDisplayLanguage");
  const load = spyOn(language, "ensureSessionDisplayLanguageLoaded").mockResolvedValue("zh-CN");
  const { registerCollabSessionBinding, releaseCollabSessionBinding } = await import("../stores/collabSessionSpawnStore");
  const { deps } = harness();
  deps.claudeSessionsOptionsRef.current = { resolveExecutionEngineRef: { current: () => "codex" } };
  const original = "登录很容易就丢失";
  const context = "群成员身份与运行上下文";
  registerCollabSessionBinding("tab", { kind: "attempt", attemptId: "lang-attempt", fencingToken: 1,
    taskId: "lang-task", requirementId: "lang-requirement", groupId: "lang-group", extras: { appendSystemPrompt: context } });
  try {
    await createClaudeEngineHandlers(deps).invokeClaudeTurn({ ...params, prompt: original });
    const call = invoke.mock.calls.find(([name]) => name === "execute_codex_rpc") as unknown as [string, { params: { prompt: string; systemContext: string } }];
    expect(call[1].params.prompt).toBe(original);
    expect(call[1].params.systemContext).toContain(context);
    expect(call[1].params.systemContext).toContain("简体中文");
  } finally {
    load.mockRestore();
    releaseCollabSessionBinding("tab");
    for (const meta of deps.claudeInvocationInflightRef.current.values()) meta.detach();
  }
});
