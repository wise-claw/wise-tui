import { describe, expect, test } from "bun:test";
import {
  resolveChatMessageFileForOpen,
  type ChatMessageFileResolveDeps,
} from "./chatMessageFileResolve";

function deps(overrides: Partial<ChatMessageFileResolveDeps> = {}): ChatMessageFileResolveDeps {
  return {
    stat: async () => ({ byteLen: 1, mtimeMs: 1 }),
    search: async () => [],
    ...overrides,
  };
}

describe("resolveChatMessageFileForOpen", () => {
  test("原路径存在时原样返回且不搜索", async () => {
    let searched = false;
    const result = await resolveChatMessageFileForOpen(
      "/repo",
      "src/a.ts",
      deps({ search: async () => { searched = true; return []; } }),
    );
    expect(result).toEqual({ relativePath: "src/a.ts", moved: false });
    expect(searched).toBe(false);
  });

  test("原路径不存在时按文件名搜索并用新路径打开", async () => {
    let query = "";
    const result = await resolveChatMessageFileForOpen(
      "/repo",
      "src/a.ts",
      deps({
        stat: async () => { throw new Error("No such file or directory"); },
        search: async (_repo, fileName) => {
          query = fileName;
          return [{ path: "docs/a.ts", isDir: false }];
        },
      }),
    );
    expect(query).toBe("a.ts");
    expect(result).toEqual({ relativePath: "docs/a.ts", moved: true });
  });

  test("原路径不存在但搜不到时回退原路径", async () => {
    const result = await resolveChatMessageFileForOpen(
      "/repo",
      "src/a.ts",
      deps({ stat: async () => { throw new Error("No such file or directory"); } }),
    );
    expect(result).toEqual({ relativePath: "src/a.ts", moved: false });
  });

  test("搜索候选只是同一文件的不同分隔符写法时不算移动", async () => {
    const result = await resolveChatMessageFileForOpen(
      "/repo",
      "src/a.ts",
      deps({
        stat: async () => { throw new Error("No such file or directory"); },
        search: async () => [{ path: "/src/a.ts", isDir: false }],
      }),
    );
    expect(result).toEqual({ relativePath: "src/a.ts", moved: false });
  });

  test("stat / search 抛错时安全回退原路径", async () => {
    const result = await resolveChatMessageFileForOpen(
      "/repo",
      "src/a.ts",
      deps({
        stat: async () => { throw new Error("boom"); },
        search: async () => { throw new Error("boom"); },
      }),
    );
    expect(result).toEqual({ relativePath: "src/a.ts", moved: false });
  });
});
