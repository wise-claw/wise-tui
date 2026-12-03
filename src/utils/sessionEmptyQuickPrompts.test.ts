import { describe, expect, test } from "bun:test";
import { resolveEmptySessionContextSummary } from "./sessionEmptyQuickPrompts";

describe("sessionEmptyQuickPrompts", () => {
  test("resolves repository label from name or path fallback and engine label", () => {
    expect(
      resolveEmptySessionContextSummary({
        repositoryName: "wise-tui",
        repositoryPath: "/Users/sjl/Documents/github/wise-tui",
        executionEngine: "antigravity",
      }),
    ).toEqual({
      repositoryLabel: "wise-tui",
      repositoryPath: "/Users/sjl/Documents/github/wise-tui",
      engineLabel: "Antigravity CLI",
    });

    expect(
      resolveEmptySessionContextSummary({
        repositoryName: "",
        repositoryPath: "/tmp/demo-repo/",
        executionEngine: "claude",
      }),
    ).toEqual({
      repositoryLabel: "demo-repo",
      repositoryPath: "/tmp/demo-repo/",
      engineLabel: "Claude Code",
    });
  });
});
