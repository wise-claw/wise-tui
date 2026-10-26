import { expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { gitMerge, gitStatus, gitStatusSummary } from "./git";

for (const conflict of [false, true]) {
  test(`merge ${conflict ? "conflict" : "success"} defers full and collapsed-repository refreshes`, async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    const calls: string[] = [];
    mockIPC((command) => {
      calls.push(command);
      if (command === "git_merge") return pending;
      return { branch: "main", staged: [], unstaged: conflict ? [{ path: "conflict.txt", status: "U" }] : [], unstagedCount: conflict ? 1 : 0 };
    });
    try {
      const merge = gitMerge("/repo", "feature").catch((error: Error) => error.message);
      const readers = Array.from({ length: 20 }, () => gitStatus("/repo"));
      const summaries = Array.from({ length: 20 }, () => gitStatusSummary("/repo"));
      expect(calls).toEqual(["git_merge"]);
      if (conflict) fail(new Error("合并产生冲突"));
      else finish();
      expect(await merge).toBe(conflict ? "合并产生冲突" : undefined);
      const full = await Promise.all(readers);
      const compact = await Promise.all(summaries);
      expect(full.every((status) => status.branch === "main" && status.unstaged.length === (conflict ? 1 : 0))).toBe(true);
      expect(compact.every((status) => status.unstagedCount === (conflict ? 1 : 0))).toBe(true);
      expect(calls.filter((command) => command === "git_status")).toHaveLength(1);
      expect(calls.filter((command) => command === "git_status_summary")).toHaveLength(1);
    } finally {
      clearMocks();
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
}
