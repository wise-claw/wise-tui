import { describe, expect, test } from "bun:test";
import {
  resolveExplorerEditorTarget,
  resolveExplorerTerminalDirectory,
} from "./explorerOpenTargets";

describe("explorer open targets", () => {
  test("未选中节点时打开仓库根目录", () => {
    expect(resolveExplorerEditorTarget("/repo", null)).toEqual({
      kind: "workspace",
      path: "/repo",
    });
    expect(resolveExplorerTerminalDirectory("/repo", null)).toBe("/repo");
  });

  test("选中文件时 IDE 定位文件，终端打开其父目录", () => {
    const selection = { path: "src/app/main.ts", isDir: false };
    expect(resolveExplorerEditorTarget("/repo", selection)).toEqual({
      kind: "file",
      rootPath: "/repo",
      relativePath: "src/app/main.ts",
    });
    expect(resolveExplorerTerminalDirectory("/repo", selection)).toBe("/repo/src/app");
  });

  test("选中根目录文件时终端回退到仓库根", () => {
    const selection = { path: "README.md", isDir: false };
    expect(resolveExplorerTerminalDirectory("/repo", selection)).toBe("/repo");
  });

  test("选中目录时 IDE 与终端都指向该目录", () => {
    const selection = { path: "src/app", isDir: true };
    expect(resolveExplorerEditorTarget("/repo", selection)).toEqual({
      kind: "workspace",
      path: "/repo/src/app",
    });
    expect(resolveExplorerTerminalDirectory("/repo", selection)).toBe("/repo/src/app");
  });

  test("仓库路径为空时不产生打开目标", () => {
    expect(resolveExplorerEditorTarget("  ", null)).toBeNull();
    expect(resolveExplorerTerminalDirectory("", null)).toBe("");
  });
});
