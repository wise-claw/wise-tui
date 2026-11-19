import { describe, expect, test } from "bun:test";
import { chatMessageFileBasename, pickMovedFileCandidate } from "./chatMessageMovedFile";

describe("chatMessageFileBasename", () => {
  test("支持 / 与 \\ 分隔并去掉前导斜杠", () => {
    expect(chatMessageFileBasename("/repo/src/a.ts")).toBe("a.ts");
    expect(chatMessageFileBasename("C:\\repo\\src\\a.ts")).toBe("a.ts");
    expect(chatMessageFileBasename("src/a.ts")).toBe("a.ts");
  });
});

describe("pickMovedFileCandidate 文件移动后的新位置挑选", () => {
  test("无候选 / 只有目录 / basename 不同都返回 null", () => {
    expect(pickMovedFileCandidate("src/a.ts", [])).toBeNull();
    expect(pickMovedFileCandidate("src/a.ts", [{ path: "src/a.ts", isDir: true }])).toBeNull();
    expect(pickMovedFileCandidate("src/a.ts", [{ path: "src/b.ts", isDir: false }])).toBeNull();
  });

  test("唯一同名候选直接返回（大小写不敏感），路径归一化", () => {
    expect(
      pickMovedFileCandidate("src/A.ts", [{ path: "docs/a.ts", isDir: false }]),
    ).toBe("docs/a.ts");
  });

  test("原路径仍在候选里则原样返回（未真正移动）", () => {
    expect(
      pickMovedFileCandidate("src/a.ts", [
        { path: "src/a.ts", isDir: false },
        { path: "docs/a.ts", isDir: false },
      ]),
    ).not.toBeNull();
  });

  test("多候选时选目录重合度最高者", () => {
    const picked = pickMovedFileCandidate("src/components/app/a.ts", [
      { path: "legacy/a.ts", isDir: false },
      { path: "src/components/a.ts", isDir: false },
      { path: "src/components/app/internal/a.ts", isDir: false },
    ]);
    // internal 与原目录共同前缀 src/components + 共同后缀 app，得分最高
    expect(picked).toBe("src/components/app/internal/a.ts");
  });

  test("分数打平时放弃猜测返回 null", () => {
    expect(
      pickMovedFileCandidate("a.ts", [
        { path: "foo/a.ts", isDir: false },
        { path: "bar/a.ts", isDir: false },
      ]),
    ).toBeNull();
  });
});
