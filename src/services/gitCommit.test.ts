import { expect, mock, test } from "bun:test";
import { gitCommit } from "./git";

test("normal commit makes only the commit IPC and does not run any code-review gate", async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = globals.window;
  const invoke = mock(async (command: string) => {
    if (command !== "git_commit") throw new Error(`unexpected review: ${command}`);
    return "commit-id";
  });
  globals.window = { __TAURI_INTERNALS__: { invoke } };
  try {
    expect(await gitCommit("/repo", "feat: normal commit")).toBe("commit-id");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("git_commit", { path: "/repo", message: "feat: normal commit" }, undefined);
  } finally { globals.window = original; }
});
