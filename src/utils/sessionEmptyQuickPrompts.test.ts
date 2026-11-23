import { describe, expect, test } from "bun:test";
import {
  buildEmptySessionQuickPrompts,
  resolveEmptySessionContextSummary,
} from "./sessionEmptyQuickPrompts";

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

  test("builds repository-scoped quick prompts when bound to a repository", () => {
    const prompts = buildEmptySessionQuickPrompts({
      repositoryName: "wise-tui",
      repositoryPath: "/Users/sjl/Documents/github/wise-tui",
    });
    expect(prompts).toHaveLength(4);
    expect(prompts.map((item) => item.id)).toEqual([
      "starter-architecture",
      "starter-review",
      "starter-debug",
      "starter-plan",
    ]);
    expect(prompts[0]!.prompt).toContain("「wise-tui」");
  });

  test("builds general quick prompts when no repository is bound", () => {
    const prompts = buildEmptySessionQuickPrompts({
      repositoryName: "",
      repositoryPath: "",
    });
    expect(prompts).toHaveLength(4);
    expect(prompts.every((item) => !item.prompt.includes("当前仓库"))).toBe(true);
  });
});
