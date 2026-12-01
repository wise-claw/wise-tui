import { describe, expect, test } from "bun:test";
import {
  isFileEditorTabDirty,
  mdPreviewReducer,
  planEditorTabRefresh,
  recordFileEditorTabHistory,
  resolveNextActivePathAfterTabClose,
  shouldSeedMarkdownPreviewOnOpen,
  type FileEditorTab,
} from "./useRepositoryFileEditor";

/**
 * `mdPreviewReducer` 的键空间语义单测。
 *
 * 写入/读取必须用同一套 `${rootPath}::${relativePath}` 键，否则会出现"保存时用 rootPath
 * 前缀，读时仅用 relativePath"，导致 md 文件预览分支永不渲染的回归。本组用例同时也是
 * 该 reducer 的契约基线，未来如改键名/拼装策略，必须同步更新断言。
 */
describe("mdPreviewReducer 键空间", () => {
  test("写入 (rootPath, relativePath)=true 后键为 `${rootPath}::${relativePath}`", () => {
    const next = mdPreviewReducer(
      {},
      { rootPath: "/repo/a", relativePath: "README.md", value: true },
    );
    expect(next).toEqual({ "/repo/a::README.md": true });
    // 反例：旧实现（仅按 relativePath 索引）会读到该 raw key —— 现在应不存在。
    expect(next["README.md"]).toBeUndefined();
  });

  test("不同 rootPath 同 relativePath 各自独立，互不覆盖", () => {
    const a = mdPreviewReducer(
      {},
      { rootPath: "/repo/a", relativePath: "README.md", value: true },
    );
    const b = mdPreviewReducer(a, {
      rootPath: "/repo/b",
      relativePath: "README.md",
      value: true,
    });
    expect(b["/repo/a::README.md"]).toBe(true);
    expect(b["/repo/b::README.md"]).toBe(true);
    // 单独关闭其中一项不影响另一项
    const cleared = mdPreviewReducer(b, {
      rootPath: "/repo/a",
      relativePath: "README.md",
      value: false,
    });
    expect(cleared["/repo/a::README.md"]).toBeUndefined();
    expect(cleared["/repo/b::README.md"]).toBe(true);
  });

  test("同 key 真值幂等（不变引用）", () => {
    const a = mdPreviewReducer(
      {},
      { rootPath: "/repo/a", relativePath: "README.md", value: true },
    );
    const b = mdPreviewReducer(a, {
      rootPath: "/repo/a",
      relativePath: "README.md",
      value: true,
    });
    // useState 合并需要引用稳定，否则会无意义触发下游 re-render
    expect(b).toBe(a);
  });

  test("写 false 仅删该 key，其它 key 保留", () => {
    const a = mdPreviewReducer(
      {},
      { rootPath: "/repo/a", relativePath: "x.md", value: true },
    );
    const b = mdPreviewReducer(a, {
      rootPath: "/repo/a",
      relativePath: "y.md",
      value: true,
    });
    const c = mdPreviewReducer(b, {
      rootPath: "/repo/a",
      relativePath: "x.md",
      value: false,
    });
    expect(c["/repo/a::x.md"]).toBeUndefined();
    expect(c["/repo/a::y.md"]).toBe(true);
  });

  test("写 false 在不存在 key 上幂等（引用不变）", () => {
    const a = mdPreviewReducer(
      {},
      { rootPath: "/repo/a", relativePath: "absent.md", value: false },
    );
    expect(a).toEqual({});
    // 第二次写 false 仍引用稳定
    const b = mdPreviewReducer(a, {
      rootPath: "/repo/b",
      relativePath: "another.md",
      value: false,
    });
    expect(b).toEqual({});
    expect(b).toBe(a);
  });
});

describe("shouldSeedMarkdownPreviewOnOpen", () => {
  test("默认预览且无会话偏好时对 .md / .mdx 种入", () => {
    expect(
      shouldSeedMarkdownPreviewOnOpen({
        relativePath: "docs/config.md",
        hasExistingPreference: false,
        defaultOpenMode: "preview",
      }),
    ).toBe(true);
    expect(
      shouldSeedMarkdownPreviewOnOpen({
        relativePath: "page.mdx",
        hasExistingPreference: false,
        defaultOpenMode: "preview",
      }),
    ).toBe(true);
  });

  test("默认编辑、非 md、或已有偏好时不种入", () => {
    expect(
      shouldSeedMarkdownPreviewOnOpen({
        relativePath: "docs/config.md",
        hasExistingPreference: false,
        defaultOpenMode: "edit",
      }),
    ).toBe(false);
    expect(
      shouldSeedMarkdownPreviewOnOpen({
        relativePath: "docs/config.md",
        hasExistingPreference: true,
        defaultOpenMode: "preview",
      }),
    ).toBe(false);
    expect(
      shouldSeedMarkdownPreviewOnOpen({
        relativePath: "src/main.ts",
        hasExistingPreference: false,
        defaultOpenMode: "preview",
      }),
    ).toBe(false);
  });
});

describe("网页预览 tab 的只读守卫", () => {
  const webTab: FileEditorTab = {
    relativePath: "https://example.com/",
    rootPath: "",
    content: "",
    originalContent: "",
    loading: false,
    webPreview: {
      id: "w-test-1",
      initialUrl: "https://example.com/",
      url: "https://example.com/",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoom: 1,
      error: null,
    },
  };

  test("外部磁盘刷新决策跳过 web tab", () => {
    expect(
      planEditorTabRefresh({
        tab: webTab,
        effectiveContent: "",
        diskContent: "whatever",
        isSaving: false,
      }),
    ).toEqual({ kind: "skip", reason: "web" });
  });

  test("web tab 永远不算脏（即使 content 与 originalContent 不同）", () => {
    expect(isFileEditorTabDirty(webTab)).toBe(false);
    expect(isFileEditorTabDirty({ ...webTab, content: "dirty" }, "pending")).toBe(false);
  });
});

describe("关闭文件标签时回到之前打开的文件（MRU 历史）", () => {
  const tabsOf = (...paths: string[]) => paths.map((relativePath) => ({ relativePath }));

  test("依次打开 A → B → C 后关闭 C，回到 B 而非首个文件 A", () => {
    let history: string[] = [];
    history = recordFileEditorTabHistory(history, "LoginLogApiImpl.java");
    history = recordFileEditorTabHistory(history, "LoginLogApi.java");
    history = recordFileEditorTabHistory(history, "LoginLogCreateReqDTO.java");

    const step1 = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("LoginLogApiImpl.java", "LoginLogApi.java", "LoginLogCreateReqDTO.java"),
      closedPath: "LoginLogCreateReqDTO.java",
      currentActivePath: "LoginLogCreateReqDTO.java",
      activeHistory: history,
    });
    expect(step1.nextActivePath).toBe("LoginLogApi.java");
    expect(step1.nextHistory).toEqual(["LoginLogApiImpl.java", "LoginLogApi.java"]);

    const step2 = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("LoginLogApiImpl.java", "LoginLogApi.java"),
      closedPath: "LoginLogApi.java",
      currentActivePath: step1.nextActivePath,
      activeHistory: step1.nextHistory,
    });
    expect(step2.nextActivePath).toBe("LoginLogApiImpl.java");
    expect(step2.nextHistory).toEqual(["LoginLogApiImpl.java"]);

    const step3 = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("LoginLogApiImpl.java"),
      closedPath: "LoginLogApiImpl.java",
      currentActivePath: step2.nextActivePath,
      activeHistory: step2.nextHistory,
    });
    expect(step3.nextActivePath).toBeNull();
    expect(step3.nextHistory).toEqual([]);
  });

  test("切回旧 tab 后再打开新文件，关闭新文件按真实激活顺序依次回退", () => {
    // 打开顺序：A → B → C，再切回 A，再从 A 跳转到 D
    let history: string[] = [];
    for (const p of ["A.ts", "B.ts", "C.ts", "A.ts", "D.ts"]) {
      history = recordFileEditorTabHistory(history, p);
    }
    expect(history).toEqual(["B.ts", "C.ts", "A.ts", "D.ts"]);

    const afterCloseD = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts", "C.ts", "D.ts"),
      closedPath: "D.ts",
      currentActivePath: "D.ts",
      activeHistory: history,
    });
    expect(afterCloseD.nextActivePath).toBe("A.ts");

    const afterCloseA = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts", "C.ts"),
      closedPath: "A.ts",
      currentActivePath: afterCloseD.nextActivePath,
      activeHistory: afterCloseD.nextHistory,
    });
    expect(afterCloseA.nextActivePath).toBe("C.ts");

    const afterCloseC = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("B.ts", "C.ts"),
      closedPath: "C.ts",
      currentActivePath: afterCloseA.nextActivePath,
      activeHistory: afterCloseA.nextHistory,
    });
    expect(afterCloseC.nextActivePath).toBe("B.ts");
  });

  test("关闭非当前激活 tab 时保持当前激活不变，并从历史栈移除已关闭文件", () => {
    const res = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts", "C.ts"),
      closedPath: "B.ts",
      currentActivePath: "C.ts",
      activeHistory: ["A.ts", "B.ts", "C.ts"],
    });
    expect(res.nextActivePath).toBe("C.ts");
    expect(res.nextHistory).toEqual(["A.ts", "C.ts"]);

    const afterCloseC = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "C.ts"),
      closedPath: "C.ts",
      currentActivePath: res.nextActivePath,
      activeHistory: res.nextHistory,
    });
    expect(afterCloseC.nextActivePath).toBe("A.ts");
  });

  test("历史栈为空时兜底选择关闭位置的相邻 tab（优先左侧，关闭首项选新首项）", () => {
    const closeRight = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts", "C.ts"),
      closedPath: "C.ts",
      currentActivePath: "C.ts",
      activeHistory: [],
    });
    expect(closeRight.nextActivePath).toBe("B.ts");

    const closeFirst = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts", "C.ts"),
      closedPath: "A.ts",
      currentActivePath: "A.ts",
      activeHistory: [],
    });
    expect(closeFirst.nextActivePath).toBe("B.ts");
  });

  test("recordFileEditorTabHistory 对重复尾部路径保持引用稳定且幂等", () => {
    const initial = recordFileEditorTabHistory([], "A.ts");
    const same = recordFileEditorTabHistory(initial, "A.ts");
    expect(same).toBe(initial);
    const sameOnNull = recordFileEditorTabHistory(initial, null);
    expect(sameOnNull).toBe(initial);
  });

  test("加载失败回滚时（closedPath 尚未落入 prevTabs）仍可回到之前激活的文件", () => {
    const res = resolveNextActivePathAfterTabClose({
      prevTabs: tabsOf("A.ts", "B.ts"),
      closedPath: "Missing.ts",
      currentActivePath: "Missing.ts",
      activeHistory: ["B.ts", "A.ts", "Missing.ts"],
    });
    expect(res.nextActivePath).toBe("A.ts");
    expect(res.nextHistory).toEqual(["B.ts", "A.ts"]);
  });
});
