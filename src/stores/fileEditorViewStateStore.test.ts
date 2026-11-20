import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearAllFileEditorViewStates,
  clearFileEditorTabViewState,
  fileEditorViewStateKey,
  getFileEditorTabViewState,
  updateFileEditorDiffViewState,
  updateFileEditorMonacoViewState,
  updateFileEditorTabViewState,
} from "./fileEditorViewStateStore";

describe("fileEditorViewStateStore", () => {
  beforeEach(() => {
    clearAllFileEditorViewStates();
  });

  test("按 paneIndex + rootPath + relativePath 隔离不同分屏与同名仓库文件", () => {
    const keyPane0RepoA = fileEditorViewStateKey({
      paneIndex: 0,
      rootPath: "/repo-a",
      relativePath: "README.md",
    });
    const keyPane1RepoA = fileEditorViewStateKey({
      paneIndex: 1,
      rootPath: "/repo-a",
      relativePath: "README.md",
    });
    const keyPane0RepoB = fileEditorViewStateKey({
      paneIndex: 0,
      rootPath: "/repo-b",
      relativePath: "README.md",
    });

    updateFileEditorTabViewState(keyPane0RepoA, {
      canvasViewport: { scrollTop: 320, scrollLeft: 0 },
    });
    updateFileEditorTabViewState(keyPane1RepoA, {
      canvasViewport: { scrollTop: 880, scrollLeft: 12 },
    });
    updateFileEditorTabViewState(keyPane0RepoB, {
      canvasViewport: { scrollTop: 45, scrollLeft: 0 },
    });

    expect(getFileEditorTabViewState(keyPane0RepoA)?.canvasViewport).toEqual({
      scrollTop: 320,
      scrollLeft: 0,
    });
    expect(getFileEditorTabViewState(keyPane1RepoA)?.canvasViewport).toEqual({
      scrollTop: 880,
      scrollLeft: 12,
    });
    expect(getFileEditorTabViewState(keyPane0RepoB)?.canvasViewport).toEqual({
      scrollTop: 45,
      scrollLeft: 0,
    });
  });

  test("Monaco 滚动增量更新保留已保存的 viewState 与 lastAppliedFocusKey", () => {
    const key = fileEditorViewStateKey({
      paneIndex: 0,
      rootPath: "/repo",
      relativePath: "build.rs",
    });
    const fakeViewState = { cursorState: [], viewState: {}, contributionsState: {} } as never;

    updateFileEditorMonacoViewState(key, {
      scrollTop: 420,
      scrollLeft: 16,
      viewState: fakeViewState,
      lastAppliedFocusKey: "build.rs:28",
    });
    // 后续实时 onDidScrollChange 仅更新滚动坐标，不清空 viewState / focusKey
    updateFileEditorMonacoViewState(key, {
      scrollTop: 960,
      scrollLeft: 0,
    });

    const saved = getFileEditorTabViewState(key)?.monaco;
    expect(saved?.scrollTop).toBe(960);
    expect(saved?.scrollLeft).toBe(0);
    expect(saved?.viewState).toBe(fakeViewState);
    expect(saved?.lastAppliedFocusKey).toBe("build.rs:28");
  });

  test("对非法或负数滚动值归一化为 0，并支持 Diff 与清理单个 tab", () => {
    const key = fileEditorViewStateKey({
      paneIndex: 0,
      rootPath: "/repo",
      relativePath: "src/app.ts",
    });
    updateFileEditorDiffViewState(key, {
      originalScrollTop: -10,
      originalScrollLeft: Number.NaN,
      modifiedScrollTop: 512,
      modifiedScrollLeft: 24,
    });

    expect(getFileEditorTabViewState(key)?.diff).toEqual({
      originalScrollTop: 0,
      originalScrollLeft: 0,
      modifiedScrollTop: 512,
      modifiedScrollLeft: 24,
    });

    clearFileEditorTabViewState(key);
    expect(getFileEditorTabViewState(key)).toBeUndefined();
  });
});
