import { describe, expect, test } from "bun:test";
import type { ClaudeSession, EmployeeItem, Repository } from "../types";
import { resolveExecutionToolsContext } from "./executionToolsContext";

const repository = { id: 1, name: "demo", path: "/repo/demo", executionEngine: "claude" } as Repository;
const session = { id: "main", repositoryPath: "/repo/demo", repositoryName: "demo" } as ClaudeSession;
const base: Parameters<typeof resolveExecutionToolsContext>[0] = {
  sessions: [session], activeSessionId: "main", repositories: [repository], employees: [],
  activeRepository: repository, activeProject: null, activeWorkspaceFocus: "repository",
  paneCount: 1, focusedPaneIndex: null, primaryPaneRuntime: null, extraPanes: [], defaultEngine: "claude",
};

describe("execution tools context", () => {
  test("follows the session override instead of the repository environment", () => {
    expect(resolveExecutionToolsContext({ ...base, sessions: [{ ...session, executionEngine: "codex-rpc" }] })).toEqual({
      engine: "codex-rpc", repositoryPath: "/repo/demo",
    });
  });

  test("follows repository changes for sessions without an override", () => {
    const updated = { ...repository, executionEngine: "opencode" as const };
    expect(resolveExecutionToolsContext({ ...base, repositories: [updated], activeRepository: updated }).engine).toBe("opencode");
  });

  test("resolves an employee environment using the same rules as the composer", () => {
    const employee = { id: "e1", name: "Alice", enabled: true, executionEngine: "cursor" } as EmployeeItem;
    expect(resolveExecutionToolsContext({
      ...base, employees: [employee], sessions: [{ ...session, repositoryName: "demo / 员工:Alice" }],
    }).engine).toBe("cursor");
  });

  test("follows the focused extra pane, including its repository scope", () => {
    const extraSession = { ...session, id: "extra", repositoryPath: "/repo/other", executionEngine: "claude" as const };
    const input = { ...base, sessions: [session, extraSession], paneCount: 2,
      extraPanes: [{ sessionId: "extra", repositoryId: 2, executionEngine: "gemini" as const }],
      repositories: [repository, { ...repository, id: 2, path: "/repo/other" }],
    };
    expect(resolveExecutionToolsContext({ ...input, focusedPaneIndex: 1 })).toEqual({ engine: "gemini", repositoryPath: "/repo/other" });
    expect(resolveExecutionToolsContext({ ...input, focusedPaneIndex: 0 }).engine).toBe("claude");
  });

  test("applies the primary pane override only while multiple panes are present", () => {
    const input = { ...base, primaryPaneRuntime: { executionEngine: "deepseek" as const } };
    expect(resolveExecutionToolsContext({ ...input, paneCount: 2 }).engine).toBe("deepseek");
    expect(resolveExecutionToolsContext(input).engine).toBe("claude");
  });

  test("ignores a stale focused pane after returning to a single pane", () => {
    expect(resolveExecutionToolsContext({ ...base, focusedPaneIndex: 1,
      extraPanes: [{ sessionId: "missing", repositoryId: null, executionEngine: "qoder" }],
    }).engine).toBe("claude");
  });

  test("uses repository and application defaults when there is no active session", () => {
    expect(resolveExecutionToolsContext({ ...base, sessions: [], activeSessionId: null }).engine).toBe("claude");
    expect(resolveExecutionToolsContext({ ...base, sessions: [], activeSessionId: null, activeRepository: null, defaultEngine: "qoder" }).engine).toBe("qoder");
  });
});
