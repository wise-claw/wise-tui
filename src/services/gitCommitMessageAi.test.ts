import { describe, expect, it, mock } from "bun:test";
import type { ClaudeSession, GitStatusResponse } from "../types";
import {
  generateGitCommitMessageByAi,
  resolveGitCommitAiEngineChain,
} from "./gitCommitMessageAi";

function makeStatus(partial: Partial<GitStatusResponse> = {}): GitStatusResponse {
  return {
    staged: [],
    unstaged: [{ path: "a.ts", status: "M", additions: 1, deletions: 0 }],
    branch: "main",
    additions: 1,
    deletions: 0,
    ahead: 0,
    behind: 0,
    upstream: "origin/main",
    ...partial,
  };
}

function makeSession(partial: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: "sess-1",
    claudeSessionId: null,
    repositoryPath: "/repo",
    repositoryName: "repo",
    model: "",
    status: "idle",
    messages: [],
    createdAt: 1000,
    pendingPrompt: "",
    ...partial,
  };
}

describe("resolveGitCommitAiEngineChain", () => {
  it("uses only the repository engine without adding a global default", () => {
    expect(
      resolveGitCommitAiEngineChain({
        repositoryEngine: "codex-rpc",
      }),
    ).toEqual(["codex-rpc"]);
    expect(
      resolveGitCommitAiEngineChain({
        repositoryEngine: "cursor",
      }),
    ).toEqual(["cursor"]);
  });

  it("defaults to claude only when the repository engine is omitted or null", () => {
    expect(resolveGitCommitAiEngineChain({})).toEqual(["claude"]);
    expect(resolveGitCommitAiEngineChain({ repositoryEngine: null })).toEqual(["claude"]);
  });
});

describe("generateGitCommitMessageByAi", () => {
  it("uses only the repository engine and does not retry a global default engine on failure", async () => {
    const invokeEngine = mock(async () => ({
      success: false,
      outputLines: [],
      errorLines: ["codex unavailable"],
    }));
    const onEngineRetry = mock(() => undefined);

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "codex-rpc",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "@@ -1 +1 @@",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
      onEngineRetry,
    });

    expect(result.aiFailed).toBe(true);
    expect(result.engineUsed).toBe("codex-rpc");
    expect(result.failureReason).toBe("codex unavailable");
    expect(invokeEngine).toHaveBeenCalledTimes(1);
    expect(invokeEngine.mock.calls[0]?.[0]?.executionEngine).toBe("codex-rpc");
    expect(onEngineRetry).not.toHaveBeenCalled();
  });

  it("passes the explicit model to the repository engine", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [JSON.stringify({ type: "result", result: "feat: 使用显式模型" })],
      errorLines: [],
    }));

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "codex-rpc",
      model: "gpt-5.4-codex",
      getSessions: () => [
        makeSession({ executionEngine: "codex-rpc", model: "older-model" }),
      ],
      getEngineDefaultModel: () => "default-model",
      getDiffContext: async () => "",
      getClaudeModel: async () => "claude-fallback",
      invokeEngine: invokeEngine as never,
    });

    expect(result.aiFailed).toBe(false);
    expect(result.engineUsed).toBe("codex-rpc");
    expect(invokeEngine.mock.calls[0]?.[0]?.model).toBe("gpt-5.4-codex");
  });

  it("uses the matching live session model when explicit model is omitted", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [JSON.stringify({ type: "result", result: "feat: 使用会话模型" })],
      errorLines: [],
    }));

    await generateGitCommitMessageByAi({
      repositoryPath: "/repo/",
      status: makeStatus(),
      repositoryEngine: "cursor",
      getSessions: () => [
        makeSession({ id: "old", createdAt: 100, executionEngine: "cursor", model: "cursor-old" }),
        makeSession({ id: "new", createdAt: 500, executionEngine: "cursor", model: "cursor-latest" }),
      ],
      getEngineDefaultModel: () => "cursor-default",
      getDiffContext: async () => "",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
    });

    expect(invokeEngine.mock.calls[0]?.[0]?.executionEngine).toBe("cursor");
    expect(invokeEngine.mock.calls[0]?.[0]?.model).toBe("cursor-latest");
  });

  it("ignores live session model when session engine differs from repository engine and falls back to engine default", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [JSON.stringify({ type: "result", result: "feat: 回退引擎默认模型" })],
      errorLines: [],
    }));

    await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "codex-rpc",
      getSessions: () => [
        makeSession({ executionEngine: "claude", model: "claude-sonnet-4" }),
      ],
      getEngineDefaultModel: (engine) => (engine === "codex-rpc" ? "o3-codex" : null),
      getDiffContext: async () => "",
      getClaudeModel: async () => "claude-settings-model",
      invokeEngine: invokeEngine as never,
    });

    expect(invokeEngine.mock.calls[0]?.[0]?.executionEngine).toBe("codex-rpc");
    expect(invokeEngine.mock.calls[0]?.[0]?.model).toBe("o3-codex");
  });

  it("falls back to getClaudeModel for claude when no explicit, session, or engine default model exists", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [JSON.stringify({ type: "result", result: "feat: 使用 Claude 配置模型" })],
      errorLines: [],
    }));

    await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "claude",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "",
      getClaudeModel: async () => "claude-opus-4-6",
      invokeEngine: invokeEngine as never,
    });

    expect(invokeEngine.mock.calls[0]?.[0]?.executionEngine).toBe("claude");
    expect(invokeEngine.mock.calls[0]?.[0]?.model).toBe("claude-opus-4-6");
  });

  it("concatenates streamed assistant tokens instead of keeping a truncated prefix", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "feat: 推送支持复" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "用草稿并在失败后弹窗" }] },
        }),
      ],
      errorLines: [],
    }));

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "claude",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
    });

    expect(result.aiFailed).toBe(false);
    expect(result.message).toBe("feat: 推送支持复用草稿并在失败后弹窗");
  });

  it("prefers the concatenated stream over a truncated result snapshot", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [
        JSON.stringify({ type: "result", result: "feat: 推送支持复" }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "feat: 推送支持复" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "用草稿并在失败后弹窗" }] },
        }),
      ],
      errorLines: [],
    }));

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "claude",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
    });

    expect(result.message).toBe("feat: 推送支持复用草稿并在失败后弹窗");
  });

  it("parses Codex assistant envelopes and fullwidth-colon summaries", async () => {
    const invokeEngine = mock(async () => ({
      success: true,
      outputLines: [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "feat：优化 Git 面板推送" }],
          },
        }),
      ],
      errorLines: [],
    }));

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "claude",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
    });

    expect(result).toEqual({
      message: "feat: 优化 Git 面板推送",
      aiFailed: false,
      engineUsed: "claude",
    });
  });

  it("returns the rule fallback after the repository engine fails", async () => {
    const invokeEngine = mock(async () => {
      throw new Error("Cursor ACP unavailable");
    });

    const result = await generateGitCommitMessageByAi({
      repositoryPath: "/repo",
      status: makeStatus(),
      repositoryEngine: "cursor",
      getSessions: () => [],
      getEngineDefaultModel: () => null,
      getDiffContext: async () => "",
      getClaudeModel: async () => null,
      invokeEngine: invokeEngine as never,
    });

    expect(result.aiFailed).toBe(true);
    expect(result.engineUsed).toBe("cursor");
    expect(result.failureReason).toBe("Cursor ACP unavailable");
    expect(result.message).toContain("feat:");
    expect(invokeEngine).toHaveBeenCalledTimes(1);
  });
});
