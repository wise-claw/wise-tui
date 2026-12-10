import { describe, expect, test } from "bun:test";
import {
  extractDiffHunkAnchors,
  findActiveDiffHunkIndex,
  resolveDiffHunkJumpIndex,
} from "./gitDiffNavigation";

describe("gitDiffNavigation", () => {
  test("extractDiffHunkAnchors 规范化新增、修改与纯删除块（含文件首行删除）", () => {
    const hunks = extractDiffHunkAnchors([
      // 文件顶部纯删除：modifiedStartLineNumber=0, modifiedEndLineNumber=0
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 2,
        modifiedStartLineNumber: 0,
        modifiedEndLineNumber: 0,
      },
      // 普通修改块
      {
        originalStartLineNumber: 10,
        originalEndLineNumber: 12,
        modifiedStartLineNumber: 8,
        modifiedEndLineNumber: 11,
      },
      // 中间纯删除：modifiedEndLineNumber=0
      {
        originalStartLineNumber: 20,
        originalEndLineNumber: 22,
        modifiedStartLineNumber: 19,
        modifiedEndLineNumber: 0,
      },
    ]);

    expect(hunks).toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 8, endLine: 11 },
      { startLine: 19, endLine: 19 },
    ]);
    expect(extractDiffHunkAnchors(null)).toEqual([]);
    expect(extractDiffHunkAnchors([])).toEqual([]);
  });

  test("findActiveDiffHunkIndex 命中区间并在共享锚点时尊重 preferredIndex", () => {
    const hunks = [
      { startLine: 5, endLine: 8 },
      { startLine: 15, endLine: 15 },
      { startLine: 15, endLine: 15 },
    ];
    expect(findActiveDiffHunkIndex(hunks, 1)).toBe(-1);
    expect(findActiveDiffHunkIndex(hunks, 5)).toBe(0);
    expect(findActiveDiffHunkIndex(hunks, 8)).toBe(0);
    expect(findActiveDiffHunkIndex(hunks, 15)).toBe(1);
    expect(findActiveDiffHunkIndex(hunks, 15, 2)).toBe(2);
  });

  test("resolveDiffHunkJumpIndex 支持块内/块外上下切换与首尾循环", () => {
    const hunks = [
      { startLine: 5, endLine: 8 },
      { startLine: 20, endLine: 24 },
      { startLine: 40, endLine: 42 },
    ];

    // 光标在所有变更块之前
    expect(resolveDiffHunkJumpIndex(hunks, 1, "next")).toBe(0);
    expect(resolveDiffHunkJumpIndex(hunks, 1, "previous")).toBe(2);

    // 光标在两个变更块之间
    expect(resolveDiffHunkJumpIndex(hunks, 12, "next")).toBe(1);
    expect(resolveDiffHunkJumpIndex(hunks, 12, "previous")).toBe(0);

    // 光标在所有变更块之后
    expect(resolveDiffHunkJumpIndex(hunks, 50, "next")).toBe(0);
    expect(resolveDiffHunkJumpIndex(hunks, 50, "previous")).toBe(2);

    // 光标在某个变更块内部
    expect(resolveDiffHunkJumpIndex(hunks, 6, "next")).toBe(1);
    expect(resolveDiffHunkJumpIndex(hunks, 6, "previous")).toBe(2);
    expect(resolveDiffHunkJumpIndex(hunks, 41, "next")).toBe(0);
    expect(resolveDiffHunkJumpIndex(hunks, 41, "previous")).toBe(1);

    // 空列表
    expect(resolveDiffHunkJumpIndex([], 1, "next")).toBe(-1);
  });
});
