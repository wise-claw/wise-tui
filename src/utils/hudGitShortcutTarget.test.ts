import { describe, expect, it } from "vitest";
import { buildWiseHudSessionSnapshot } from "./wiseHudSnapshot";
import { resolveHudGitShortcutTarget } from "./hudGitShortcutTarget";
import type { ClaudeSession } from "../types";

function session(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: "sess-1",
    claudeSessionId: "claude-1",
    repositoryPath: "/tmp/demo",
    repositoryName: "demo",
    model: "gpt-5.4",
    status: "idle",
    messages: [],
    createdAt: 1,
    pendingPrompt: "",
    ...overrides,
  };
}

describe("resolveHudGitShortcutTarget", () => {
  it("优先使用当前会话仓库与执行环境", () => {
    const snapshot = buildWiseHudSessionSnapshot(
      session({ repositoryPath: " /tmp/session ", repositoryName: "会话仓库", executionEngine: "codex-rpc" }),
      "claude",
      {
        repositories: [{ id: 2, name: "选中仓库", path: "/tmp/active" }],
        activeRepositoryId: 2,
      },
    );
    expect(resolveHudGitShortcutTarget(snapshot)).toEqual({
      repositoryPath: "/tmp/session",
      repositoryName: "会话仓库",
      executionEngine: "codex-rpc",
    });
  });

  it("没有会话时回退到当前选中仓库", () => {
    const snapshot = buildWiseHudSessionSnapshot(null, "deepseek", {
      repositories: [{ id: 7, name: "选中仓库", path: " /tmp/active " }],
      activeRepositoryId: 7,
    });
    expect(resolveHudGitShortcutTarget(snapshot)).toEqual({
      repositoryPath: "/tmp/active",
      repositoryName: "选中仓库",
      executionEngine: "claude",
    });
  });

  it("没有可用仓库时返回 null", () => {
    expect(resolveHudGitShortcutTarget(buildWiseHudSessionSnapshot(null))).toBeNull();
  });
});
