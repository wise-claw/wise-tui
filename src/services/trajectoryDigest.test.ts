import { describe, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import {
  buildTrajectoryDigestFromSession,
  redactSensitiveText,
  shouldTriggerAutoDistillation,
} from "./trajectoryDigest";

function makeSession(overrides?: Partial<ClaudeSession>): ClaudeSession {
  return {
    id: "sess_speech_demo",
    claudeSessionId: null,
    repositoryPath: "/Users/demo/wise-tui",
    repositoryName: "wise-tui",
    model: "Deepseek-V4.1-Flash",
    status: "completed",
    executionEngine: "codex-rpc",
    createdAt: Date.now(),
    pendingPrompt: "",
    messages: [
      {
        id: 1,
        role: "user",
        content: "按住快捷键后，要等会才更准。如果立即说话，就会不大准。",
        parts: [{ type: "text", text: "按住快捷键后，要等会才更准。如果立即说话，就会不大准。" }],
        timestamp: 1000,
      },
      {
        id: 2,
        role: "assistant",
        content:
          "修好了。根因是起录链路串行等待权限与后端会话创建，修改了 src/hooks/useComposerSpeechDictation.ts 和 src/services/composerMicrophone.ts，先开麦预滚 + 缓存麦克风权限。",
        parts: [
          {
            type: "tool_use",
            id: "t1",
            name: "Edit",
            input: { file_path: "/Users/demo/wise-tui/src/hooks/useComposerSpeechDictation.ts" },
            status: "completed",
          },
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "bunx tsc -p tsconfig.app.json --noEmit && bun test src/services/composerMicrophone.test.ts" },
            output: "29 pass, 0 fail",
            status: "completed",
          },
          {
            type: "text",
            text: "修好了。根因是起录链路串行等待权限与后端会话创建，修改了 src/hooks/useComposerSpeechDictation.ts 和 src/services/composerMicrophone.ts，先开麦预滚 + 缓存麦克风权限。",
          },
        ],
        timestamp: 2000,
      },
    ],
    ...overrides,
  };
}

describe("trajectoryDigest", () => {
  test("extracts touched paths, verification signals, corrections, and hard success verdict", () => {
    const digest = buildTrajectoryDigestFromSession({ session: makeSession() });
    expect(digest.verdict).toBe("success");
    expect(digest.verdictConfidence).toBe("hard");
    expect(digest.userCorrections.length).toBe(1);
    expect(digest.touchedPaths).toContain("src/hooks/useComposerSpeechDictation.ts");
    expect(digest.touchedPaths).toContain("src/services/composerMicrophone.ts");
    expect(digest.verificationSignals.length).toBe(1);
    expect(digest.verificationSignals[0].passed).toBe(true);

    const gate = shouldTriggerAutoDistillation(digest);
    expect(gate.shouldDistill).toBe(true);
  });

  test("skips pure small-talk session in local value gate", () => {
    const session = makeSession({
      messages: [
        { id: 1, role: "user", content: "你好", parts: [{ type: "text", text: "你好" }], timestamp: 1 },
        { id: 2, role: "assistant", content: "你好，有什么可以帮你？", parts: [{ type: "text", text: "你好，有什么可以帮你？" }], timestamp: 2 },
      ],
    });
    const digest = buildTrajectoryDigestFromSession({ session });
    expect(digest.verdict).toBe("unknown");
    expect(shouldTriggerAutoDistillation(digest).shouldDistill).toBe(false);
  });

  test("slices incremental window from cursor and detects explicit repo rule intent", () => {
    const base = makeSession();
    base.messages.push(
      {
        id: 3,
        role: "user",
        content: "以后记住这个仓库约定：所有组件禁止直接调用 invoke，必须走 src/services。",
        parts: [{ type: "text", text: "以后记住这个仓库约定：所有组件禁止直接调用 invoke，必须走 src/services。" }],
        timestamp: 3000,
      },
      {
        id: 4,
        role: "assistant",
        content: "好的，后续新增功能将严格通过 src/services 封装 Tauri IPC 调用。",
        parts: [{ type: "text", text: "好的，后续新增功能将严格通过 src/services 封装 Tauri IPC 调用。" }],
        timestamp: 4000,
      },
    );
    const digest = buildTrajectoryDigestFromSession({ session: base, fromMessageIndex: 2 });
    expect(digest.windowRange).toEqual({ fromMessageIndex: 2, toMessageIndex: 4 });
    expect(digest.explicitRuleIntents.length).toBe(1);
    expect(shouldTriggerAutoDistillation(digest).shouldDistill).toBe(true);
  });

  test("redacts API keys and bearer tokens", () => {
    const redacted = redactSensitiveText(
      "Authorization: Bearer abcdef1234567890xyz and key sk-proj_1234567890abcdef1234",
    );
    expect(redacted).not.toContain("abcdef1234567890xyz");
    expect(redacted).not.toContain("sk-proj_1234567890abcdef1234");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[REDACTED_API_KEY]");
  });
});
