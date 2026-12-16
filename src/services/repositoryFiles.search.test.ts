import { expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { Channel } from "@tauri-apps/api/core";
import {
  searchRepositoryFiles,
  searchRepositoryFileContents,
  type RepositoryExplorerEntry,
} from "./repositoryFiles";

test("取消旧搜索仅停止对应请求，过期预览和最终结果都不会覆盖当前搜索", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { crypto } });
  type Request = {
    requestId: string;
    relativeDir: string;
    onProgress: Channel<RepositoryExplorerEntry[]>;
  };
  const searches: Request[] = [];
  const cancelled: string[] = [];
  const finish: Array<(rows: RepositoryExplorerEntry[]) => void> = [];
  mockIPC((command, args) => {
    const request = args as Request;
    if (command === "cancel_repository_search") {
      cancelled.push(request.requestId);
      return;
    }
    searches.push(request);
    return new Promise<RepositoryExplorerEntry[]>((resolve) => finish.push(resolve));
  });

  try {
    const first = new AbortController();
    const second = new AbortController();
    const previews: string[] = [];
    const onProgress = (rows: RepositoryExplorerEntry[]) => previews.push(rows[0].path);
    const old = searchRepositoryFiles("/repo", "a", "src", { signal: first.signal, onProgress });
    const rows = [{ path: "src/abc.ts", isDir: false }];
    searches[0].onProgress.onmessage(rows);
    first.abort();
    expect(await old).toEqual([]);
    const current = searchRepositoryFiles("/repo", "abc", "src", { signal: second.signal, onProgress });
    expect(searches[1].requestId).not.toBe(searches[0].requestId);
    expect(searches[1].relativeDir).toBe("src");
    searches[0].onProgress.onmessage(rows);
    finish[1](rows);
    expect(await current).toEqual(rows);
    searches[1].onProgress.onmessage(rows);
    second.abort();
    finish[0](rows);
    expect(previews).toEqual(["src/abc.ts"]);
    expect(cancelled).toEqual([searches[0].requestId]);

    const content = new AbortController();
    const pending = searchRepositoryFileContents("/repo", "abc", undefined, { signal: content.signal });
    content.abort();
    finish[2]([]);
    await pending;
    expect(cancelled[1]).toBe(searches[2].requestId);
    await searchRepositoryFiles("/repo", "xyz", undefined, { signal: content.signal });
    expect(searches).toHaveLength(3);
  } finally {
    clearMocks();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
