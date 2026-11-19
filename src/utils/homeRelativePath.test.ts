import { describe, expect, mock, test } from "bun:test";

const homeDirMock = mock(async () => "/Users/test/");
mock.module("@tauri-apps/api/path", () => ({
  homeDir: homeDirMock,
}));

const { expandHomeRelativePath, isHomeRelativePath } = await import("./homeRelativePath");

describe("isHomeRelativePath", () => {
  test("识别 ~ 与 ~/ 前缀", () => {
    expect(isHomeRelativePath("~")).toBe(true);
    expect(isHomeRelativePath("~/.claude/settings.json")).toBe(true);
    expect(isHomeRelativePath("  ~/.wise/tabs.json  ")).toBe(true);
  });

  test("仓库相对路径与绝对路径不算 home 相对路径", () => {
    expect(isHomeRelativePath("src/a.ts")).toBe(false);
    expect(isHomeRelativePath("/tmp/a.ts")).toBe(false);
    expect(isHomeRelativePath("C:\\repo\\a.ts")).toBe(false);
  });
});

describe("expandHomeRelativePath", () => {
  test("~/ 展开为 home 绝对路径并去掉 home 尾部斜杠", async () => {
    expect(await expandHomeRelativePath("~/.claude/settings.json")).toBe(
      "/Users/test/.claude/settings.json",
    );
  });

  test("单独的 ~ 展开为 home 目录", async () => {
    expect(await expandHomeRelativePath("~")).toBe("/Users/test");
  });

  test("非 home 路径原样返回且不触发 homeDir", async () => {
    homeDirMock.mockClear();
    expect(await expandHomeRelativePath("/tmp/a.ts")).toBe("/tmp/a.ts");
    expect(await expandHomeRelativePath("src/a.ts")).toBe("src/a.ts");
    expect(homeDirMock).not.toHaveBeenCalled();
  });
});
