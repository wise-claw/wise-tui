import { describe, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import {
  resolveTabIdForClaudeStream,
  resolveTabIdFromCompletePayload,
} from "./useClaudeSessions.helpers";

function makeSession(id: string, claudeSessionId: string | null): ClaudeSession {
  return {
    id,
    claudeSessionId,
    repositoryPath: "/repo",
    repositoryName: "repo",
    model: "",
    status: "running",
    createdAt: 0,
    pendingPrompt: "",
    messages: [],
  };
}

describe("resolveTabIdForClaudeStream", () => {
  test("maps stdout session_id to tab before claudeSessionId is committed on session row", () => {
    const map = new Map([["tab_temp", "uuid-real"]]);
    const sessions = [makeSession("tab_temp", null)];
    expect(resolveTabIdForClaudeStream(sessions, "uuid-real", "tab_temp", map)).toBe("tab_temp");
  });

  test("allows first-turn init lineSid to bind a brand new tab without claudeSessionId", () => {
    const sessions = [makeSession("tab-new", null)];
    expect(resolveTabIdForClaudeStream(sessions, "uuid-first", "tab-new")).toBe("tab-new");
  });

  test("drops foreign lineSid instead of leaking into refTid that already belongs to another session", () => {
    const sessions = [
      makeSession("tab-A", "uuid-A"),
      makeSession("tab-B", "uuid-B"),
    ];
    // uuid-foreign 不属于任何已知标签；tab-B 已绑定 uuid-B，绝不能回落污染 tab-B。
    expect(resolveTabIdForClaudeStream(sessions, "uuid-foreign", "tab-B")).toBeNull();
  });

  test("prefers exact session.id match over another tab's claudeSessionId", () => {
    const sessions = [
      makeSession("tab-A", "tab-B"),
      makeSession("tab-B", "uuid-B"),
    ];
    expect(resolveTabIdForClaudeStream(sessions, "tab-B", null)).toBe("tab-B");
  });
});

// 多屏护栏：全局 handleOutput / handleComplete 在 isMultiPaneRef.current 为 true 时，
// 以 refTid=null 调用下列解析函数，仅靠行内 / payload 的 session_id 匹配真实会话，匹配不到则返回 null（丢弃），
// 防止多屏并行时 streamingTargetIdRef 单值兜底把别屏的流式行串到当前屏。
describe("resolveTabIdForClaudeStream multi-pane guard (refTid=null)", () => {
  const sessions = [
    makeSession("tab-A", "uuid-A"),
    makeSession("tab-B", "uuid-B"),
  ];

  test("lineSid 匹配到会话时返回该会话 id（正常路由）", () => {
    expect(resolveTabIdForClaudeStream(sessions, "uuid-A", null)).toBe("tab-A");
    expect(resolveTabIdForClaudeStream(sessions, "uuid-B", null)).toBe("tab-B");
  });

  test("lineSid 为 null（如 codex 构造的流式行不带 claude session_id）时返回 null（丢弃，不串屏）", () => {
    expect(resolveTabIdForClaudeStream(sessions, null, null)).toBeNull();
  });

  test("lineSid 不匹配任何会话时返回 null（丢弃，不串屏）", () => {
    expect(resolveTabIdForClaudeStream(sessions, "uuid-unknown", null)).toBeNull();
  });
});

describe("resolveTabIdFromCompletePayload multi-pane guard (refTid=null)", () => {
  const sessions = [
    makeSession("tab-A", "uuid-A"),
    makeSession("tab-B", "uuid-B"),
  ];

  test("payload 带 session_id 且匹配到会话时返回该会话 id", () => {
    expect(resolveTabIdFromCompletePayload({ sessionId: "uuid-A" }, sessions, null)).toBe("tab-A");
    expect(
      resolveTabIdFromCompletePayload({ session_id: "uuid-B", success: true }, sessions, null),
    ).toBe("tab-B");
  });

  test("payload 带 session_id 但无会话匹配时返回裸 sid（调用方需校验为真实会话）", () => {
    expect(
      resolveTabIdFromCompletePayload({ sessionId: "uuid-orphan" }, sessions, null),
    ).toBe("uuid-orphan");
  });

  test("payload 为 boolean 或无 session_id 时返回 null（丢弃，不串屏）", () => {
    expect(resolveTabIdFromCompletePayload(true, sessions, null)).toBeNull();
    expect(resolveTabIdFromCompletePayload({}, sessions, null)).toBeNull();
  });

  test("payload session_id 为 unknown 时返回 null（丢弃）", () => {
    expect(resolveTabIdFromCompletePayload({ sessionId: "unknown" }, sessions, null)).toBeNull();
  });
});
