import { afterEach, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import * as logic from "../services/collaboration/executionBridge";
import { normalizeCollabError } from "../services/collaboration/errors";
import { getCollabSessionSpawnExtras, migrateCollabSessionBindings } from "../stores/collabSessionSpawnStore";

(globalThis as any).window = globalThis;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let sessions: any[] = [];
let queued: any[] = [];
let changed: ((id: string | null) => void) | null = null;
const finish = mock(async () => ({}));
const migrate = mock(async () => {});
const materialize = mock(async (): Promise<string | null> => null);
const cancel = mock(() => {});
const createSession = mock(async () => "hook-group-tmp");
const execute = mock(() => {
  migrateCollabSessionBindings("hook-group-tmp", "hook-group-native");
  sessions = [{ id: "hook-group-native", claudeSessionId: "hook-group-native", status: "running" }];
  return true;
});
mock.module("../services/collaboration", () => ({
  ...logic, materializeCollabAttemptMcp: materialize, migrateCollabExecutionSession: migrate,
  normalizeCollabError,
  bindCollabSession: mock(async () => ({})), claimCollabTask: mock(async () => ({ claimed: queued.shift() ?? null })),
  confirmCollabLaunch: mock(async () => ({ proceed: true })), finishCollabAttempt: finish,
  getCollabAutomationSettings: () => ({ paused: false, globalLimit: 4 }), hydrateCollabAutomationSettings: async () => ({}),
  heartbeatCollabAttempt: mock(async () => ({ stopRequested: true })), listActiveCollabAttempts: async () => [],
  markCollabStopPending: async () => ({}), reconcileCollabAttempt: async () => null, restoreCollabAttemptSpawn: async () => ({}),
  onCollabChanged: async (fn: typeof changed) => { changed = fn; return () => { changed = null; }; },
}));
mock.module("../services/claude", () => ({ materializeClaudeSpawnMcpConfig: async () => null, listRunningClaudeSessions: async () => [] }));
mock.module("../services/mainWindow", () => ({ isCurrentPrimaryMainWorkspaceWindowSync: () => true }));
mock.module("../services/automationPauseStore", () => ({ hydrateAutomationPause: async () => ({}), isGlobalAutomationPaused: () => false }));
mock.module("../stores/claudeSessionsLiveStore", () => ({ getClaudeSessionsSnapshot: () => sessions }));
mock.module("../stores/collabUiStore", () => ({ registerCollabDiscussionHandler: () => {} }));
const { useCollaborationExecutionBridge } = await import("./useCollaborationExecutionBridge");
const params = { createSessionRef: { current: createSession }, executeSessionRef: { current: execute }, cancelSessionRef: { current: cancel }, closeSessionRef: { current: mock(async () => {}) } };
let renderer: ReactTestRenderer | null = null;
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
function Harness({ ready }: { ready: boolean }) { useCollaborationExecutionBridge({ ...params, tabsHydrated: ready }); return null; }
function task(id: string) {
  return { attempt: { id, fencingToken: 7 }, task: { id: `task-${id}` }, requirementId: "r", repository: { path: "/tmp" }, sessionName: "test",
    prompt: "协作任务", spawn: { engineId: "claude", model: null, addDirs: [], appendSystemPrompt: "独立身份", mcpServerKeys: [], mcpExtraConfigPaths: [], strictMcpConfig: true } };
}
afterEach(async () => {
  await act(async () => { renderer?.unmount(); await tick(); }); renderer = null;
  queued = []; sessions = []; finish.mockClear(); migrate.mockClear(); materialize.mockClear(); cancel.mockClear(); createSession.mockClear(); execute.mockClear();
});

test("waits for tabs hydration, preserves spawn identity across native id migration, and stops the correct session", async () => {
  queued = [task("migration")];
  await act(async () => { renderer = create(createElement(Harness, { ready: false })); await tick(); });
  expect(createSession).not.toHaveBeenCalled();
  await act(async () => { renderer!.update(createElement(Harness, { ready: true })); await tick(); });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(getCollabSessionSpawnExtras("hook-group-native")?.appendSystemPrompt).toBe("独立身份");
  await act(async () => { changed?.("r"); await new Promise((resolve) => setTimeout(resolve, 2150)); });
  expect(migrate).toHaveBeenCalledWith("hook-group-tmp", "hook-group-native");
  expect(cancel).toHaveBeenCalledWith("hook-group-native");
  expect(finish).not.toHaveBeenCalled();
  sessions[0]!.status = "cancelled";
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
  expect(finish.mock.calls[0]![0]).toMatchObject({ attemptId: "migration", outcome: "stopped" });
});

test("an explicitly selected MCP that fails materialization cannot silently launch without it", async () => {
  const claimed = task("missing-mcp"); claimed.spawn.mcpServerKeys = ["hub-server"];
  queued = [claimed];
  await act(async () => { renderer = create(createElement(Harness, { ready: true })); await tick(); });
  expect(materialize).toHaveBeenCalledWith("missing-mcp", 7);
  expect(createSession).not.toHaveBeenCalled();
  expect(finish.mock.calls[0]![0]).toMatchObject({ attemptId: "missing-mcp", outcome: "error" });
});

test("unknown engines fail explicitly instead of launching the default engine", async () => {
  const claimed = task("unknown-engine"); claimed.spawn.engineId = "missing-engine"; queued = [claimed];
  await act(async () => { renderer = create(createElement(Harness, { ready: true })); await tick(); });
  expect(createSession).not.toHaveBeenCalled();
  expect(finish.mock.calls[0]![0]).toMatchObject({ attemptId: "unknown-engine", outcome: "error", message: "不支持的执行引擎：missing-engine" });
});


test("a fast turn completed between watch ticks settles successfully instead of timing out and running twice", async () => {
  queued = [task("fast-turn")];
  execute.mockImplementationOnce(() => {
    migrateCollabSessionBindings("hook-group-tmp", "hook-group-native");
    sessions = [{ id: "hook-group-native", claudeSessionId: "hook-group-native", status: "idle", turnTiming: { startedAt: Date.now(), completedAt: Date.now() } }];
    return true;
  });
  await act(async () => { renderer = create(createElement(Harness, { ready: true })); await tick(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
  expect(finish.mock.calls[0]![0]).toMatchObject({ attemptId: "fast-turn", outcome: "completed" });
  expect(execute).toHaveBeenCalledTimes(1);
});

test("group turns launch with the original message and finish with the original assistant reply", async () => {
  const claimed = task("original-group-turn");
  Object.assign(claimed.task, { spec: { groupId: "group-original" }, executorAgentId: "member-original" });
  claimed.spawn.engineId = "codex";
  claimed.prompt = "  你好\n\n请保留原文  ";
  queued = [claimed];
  const reply = "  你好！\n\n```text\n完整回答\n```\n  ";
  execute.mockImplementationOnce(() => {
    migrateCollabSessionBindings("hook-group-tmp", "hook-group-native");
    sessions = [{ id: "hook-group-native", claudeSessionId: "hook-group-native", status: "idle",
      messages: [{ role: "user", content: claimed.prompt }, { role: "assistant", content: reply }],
      turnTiming: { startedAt: Date.now(), completedAt: Date.now() } }];
    return true;
  });
  await act(async () => { renderer = create(createElement(Harness, { ready: true })); await tick(); });
  expect(createSession.mock.calls[0]?.[2]).toMatchObject({ skipActivate: true, isSide: true, groupExecution: { groupId: "group-original", agentId: "member-original" } });
  expect(execute.mock.calls[0]?.[1]).toBe(claimed.prompt);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2150)); });
  expect(finish.mock.calls[0]?.[0]).toMatchObject({ attemptId: "original-group-turn", reply, outcome: "completed" });
});


test("global agent launches in its own directory without a repository", async () => {
  queued = [{ ...task("global-agent"), repository: null, workingDirectory: "/tmp/wise-global-agent" }];
  await act(async () => { renderer = create(createElement(Harness, { ready: true })); await tick(); });
  expect(createSession.mock.calls[0]?.[0]).toBe("/tmp/wise-global-agent");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();
});
