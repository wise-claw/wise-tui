import { describe, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import {
  isLikelyCodebuddyResumeId,
  resolveCodebuddyResumeSessionId,
  sessionHasPriorCodebuddyTurn,
} from "./codebuddySessionId";

function makeMsg(role: "user" | "assistant" | "system", content: string): ClaudeSession["messages"][number] {
  return {
    id: "m1",
    role,
    content,
    timestamp: Date.now(),
  };
}

describe("codebuddySessionId", () => {
  test("validates UUIDv7-like CodeBuddy session ids", () => {
    expect(isLikelyCodebuddyResumeId("01a20dbb-1025-733f-999a-594f90603185")).toBe(true);
    expect(isLikelyCodebuddyResumeId("")).toBe(false);
    expect(isLikelyCodebuddyResumeId("bad session id")).toBe(false);
  });

  test("resolves resume id only when session has a prior CodeBuddy turn", () => {
    const sid = "01a20dbb-1025-733f-999a-594f90603185";
    expect(
      resolveCodebuddyResumeSessionId(
        {
          claudeSessionId: sid,
          messages: [makeMsg("system", "Claude Code 执行中…")],
        },
        "tab-1",
      ),
    ).toBeNull();

    const priorMsgs = [makeMsg("system", "CodeBuddy 执行中（新会话，模型：Hy4 flash）…")];
    expect(sessionHasPriorCodebuddyTurn(priorMsgs)).toBe(true);
    expect(
      resolveCodebuddyResumeSessionId(
        {
          claudeSessionId: sid,
          messages: priorMsgs,
        },
        "tab-1",
      ),
    ).toBe(sid);
  });
});
