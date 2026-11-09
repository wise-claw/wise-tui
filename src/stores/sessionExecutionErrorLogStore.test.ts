import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ClaudeMessage, ClaudeSession } from "../types";
import { publishClaudeSessions } from "./claudeSessionsLiveStore";
import {
  getSessionExecutionErrorRecords,
  removeSessionExecutionErrorRecords,
  resetSessionExecutionErrorLogForTests,
  resolveSessionErrorText,
  startSessionExecutionErrorLogCapture,
} from "./sessionExecutionErrorLogStore";

const globals = globalThis as unknown as Record<string, unknown>;

function installStorage(): void {
  const data = new Map<string, string>();
  globals.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    clear: () => data.clear(),
  };
}

function sessionWith(status: ClaudeSession["status"], messages: ClaudeMessage[]): ClaudeSession {
  return {
    id: "tab-1",
    claudeSessionId: "claude-1",
    repositoryPath: "/repo",
    repositoryName: "wise",
    model: "default",
    status,
    messages,
    createdAt: 1,
    pendingPrompt: "",
    executionEngine: "opencode",
  } as ClaudeSession;
}

const userMessage: ClaudeMessage = { id: 1, role: "user", content: "修复登录", parts: [], timestamp: 10 };
const errorMessage: ClaudeMessage = {
  id: 2,
  role: "assistant",
  content: "OpenCode ACP 错误: This API key has expired.",
  parts: [],
  timestamp: 20,
};

beforeEach(() => {
  installStorage();
  resetSessionExecutionErrorLogForTests();
});

afterEach(() => {
  resetSessionExecutionErrorLogForTests();
  delete globals.localStorage;
});

test("从 assistant 消息中识别执行错误文本", () => {
  expect(resolveSessionErrorText(sessionWith("error", [userMessage, errorMessage]))).toBe(
    "OpenCode ACP 错误: This API key has expired.",
  );
});

test("没有错误消息的会话不进入记录列表", () => {
  expect(resolveSessionErrorText(sessionWith("error", []))).toBe("");
  const stop = startSessionExecutionErrorLogCapture();
  publishClaudeSessions([sessionWith("running", [])]);
  publishClaudeSessions([sessionWith("error", [])]);
  expect(getSessionExecutionErrorRecords()).toHaveLength(0);
  stop();
});

test("状态转入 error 时记录，删除后同会话再次报错可重新记录", () => {
  const stop = startSessionExecutionErrorLogCapture();
  publishClaudeSessions([sessionWith("running", [userMessage])]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);

  expect(getSessionExecutionErrorRecords()).toHaveLength(1);
  const record = getSessionExecutionErrorRecords()[0]!;
  expect(record.sessionId).toBe("tab-1");
  expect(record.sessionTitle).toBe("修复登录");
  expect(record.errorText).toContain("API key has expired");
  expect(record.repositoryName).toBe("wise");

  removeSessionExecutionErrorRecords([record.id]);
  expect(getSessionExecutionErrorRecords()).toHaveLength(0);

  publishClaudeSessions([sessionWith("running", [userMessage])]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);
  expect(getSessionExecutionErrorRecords()).toHaveLength(1);

  stop();
});

test("删除的记录在重新启动采集时不会从仍是 error 的会话回填", () => {
  const stop = startSessionExecutionErrorLogCapture();
  publishClaudeSessions([sessionWith("running", [userMessage])]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);
  removeSessionExecutionErrorRecords(getSessionExecutionErrorRecords().map((record) => record.id));
  stop();

  const stopAgain = startSessionExecutionErrorLogCapture();
  expect(getSessionExecutionErrorRecords()).toHaveLength(0);
  stopAgain();
});

test("删除后短暂离开快照再以 error 回来不复活，经过 running 再报错才重新记录", () => {
  const stop = startSessionExecutionErrorLogCapture();
  publishClaudeSessions([sessionWith("running", [userMessage])]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);
  removeSessionExecutionErrorRecords(getSessionExecutionErrorRecords().map((record) => record.id));

  publishClaudeSessions([]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);
  expect(getSessionExecutionErrorRecords()).toHaveLength(0);

  publishClaudeSessions([sessionWith("running", [userMessage])]);
  publishClaudeSessions([sessionWith("error", [userMessage, errorMessage])]);
  expect(getSessionExecutionErrorRecords()).toHaveLength(1);
  stop();
});
