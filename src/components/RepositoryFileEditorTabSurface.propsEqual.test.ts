import { describe, expect, test } from "bun:test";
import {
  repositoryFileEditorTabSurfacePropsEqual,
  type RepositoryFileEditorTabSurfaceProps,
} from "./RepositoryFileEditorTabSurface";
import type { FileEditorTab } from "../hooks/useRepositoryFileEditor";
import { MONACO_MEDIUM_FILE_CHAR_THRESHOLD } from "../utils/monacoLargeFile";

function makeTab(overrides: Partial<FileEditorTab> = {}): FileEditorTab {
  return {
    relativePath: "src/a.ts",
    rootPath: "/repo",
    content: "hello",
    originalContent: "hello",
    loading: false,
    ...overrides,
  };
}

function makeProps(
  overrides: Partial<RepositoryFileEditorTabSurfaceProps> = {},
): RepositoryFileEditorTabSurfaceProps {
  const noop = () => undefined;
  return {
    tab: makeTab(),
    isActive: false,
    dark: false,
    repositoryPath: "/repo",
    activeSessionId: null,
    onTabContentChange: noop,
    onCloseTab: noop,
    onReloadTab: noop,
    keepAlive: true,
    mdPreviewRequested: false,
    onMdPreviewRequestedChange: noop,
    ...overrides,
  };
}

describe("repositoryFileEditorTabSurfacePropsEqual", () => {
  test("非活跃 medium+ 文件忽略 content 引用变化（同 length）", () => {
    const medium = "x".repeat(MONACO_MEDIUM_FILE_CHAR_THRESHOLD);
    const prev = makeProps({
      isActive: false,
      tab: makeTab({ content: medium, originalContent: medium, contentVersion: 1 }),
    });
    const next = makeProps({
      isActive: false,
      tab: makeTab({ content: medium.slice(), originalContent: medium, contentVersion: 1 }),
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(true);
  });

  test("contentVersion 变化仍触发更新", () => {
    const medium = "x".repeat(MONACO_MEDIUM_FILE_CHAR_THRESHOLD);
    const prev = makeProps({
      isActive: false,
      tab: makeTab({ content: medium, originalContent: medium, contentVersion: 1 }),
    });
    const next = makeProps({
      isActive: false,
      tab: makeTab({ content: medium, originalContent: medium, contentVersion: 2 }),
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(false);
  });

  test("活跃 tab 仍比较 content 引用", () => {
    const prev = makeProps({
      isActive: true,
      tab: makeTab({ content: "a", originalContent: "a" }),
    });
    const next = makeProps({
      isActive: true,
      tab: makeTab({ content: "b", originalContent: "a" }),
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(false);
  });

  test("web tab 状态不变时保持 memo（引用不同的同值 webPreview）", () => {
    const webPreview = {
      id: "w-1",
      initialUrl: "https://a.dev/",
      url: "https://a.dev/",
      title: "A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoom: 1,
      error: null,
    };
    const prev = makeProps({
      tab: makeTab({ relativePath: "https://a.dev/", rootPath: "", content: "", originalContent: "", webPreview }),
    });
    const next = makeProps({
      tab: makeTab({ relativePath: "https://a.dev/", rootPath: "", content: "", originalContent: "", webPreview: { ...webPreview } }),
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(true);
  });

  test("web tab 导航 / 加载 / 缩放变化触发更新", () => {
    const webPreview = {
      id: "w-1",
      initialUrl: "https://a.dev/",
      url: "https://a.dev/",
      title: "A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoom: 1,
      error: null,
    };
    const base = makeTab({ relativePath: "https://a.dev/", rootPath: "", content: "", originalContent: "", webPreview });
    for (const patch of [
      { url: "https://a.dev/p2", canGoBack: true },
      { loading: true },
      { title: "B" },
      { zoom: 1.1 },
      { error: "boom" },
    ]) {
      const prev = makeProps({ tab: base });
      const next = makeProps({
        tab: { ...base, webPreview: { ...webPreview, ...patch } },
        onTabContentChange: prev.onTabContentChange,
        onCloseTab: prev.onCloseTab,
        onReloadTab: prev.onReloadTab,
        onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
      });
      expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(false);
    }
  });

  test("paneIndex 变化触发更新（保证多屏滚动视图键隔离）", () => {
    const prev = makeProps({ paneIndex: 0 });
    const next = makeProps({
      paneIndex: 1,
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, next)).toBe(false);
  });

  test("branchCompare tab 状态不变保持 memo，分支/模式/刷新变化触发更新", () => {
    const branchCompare = {
      repositoryPath: "/repo",
      repositoryName: "wise-tui",
      baseRef: "main",
      headRef: "feat/compare",
      mode: "three-dot" as const,
      refreshNonce: 0,
    };
    const base = makeTab({
      relativePath: "wise-branch-compare://%2Frepo",
      rootPath: "/repo",
      content: "",
      originalContent: "",
      branchCompare,
    });
    const prev = makeProps({ tab: base });
    const same = makeProps({
      tab: { ...base, branchCompare: { ...branchCompare } },
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, same)).toBe(true);

    for (const patch of [
      { baseRef: "develop" },
      { headRef: "feat/other" },
      { mode: "two-dot" as const },
      { refreshNonce: 1 },
    ]) {
      const changed = makeProps({
        tab: { ...base, branchCompare: { ...branchCompare, ...patch } },
        onTabContentChange: prev.onTabContentChange,
        onCloseTab: prev.onCloseTab,
        onReloadTab: prev.onReloadTab,
        onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
      });
      expect(repositoryFileEditorTabSurfacePropsEqual(prev, changed)).toBe(false);
    }
  });

  test("图片预览 tab：imagePreview 引用变化触发更新", () => {
    const imagePreview = {
      src: "data:image/png;base64,AAA",
      siblingImages: ["imgs/a.png", "imgs/b.png"],
      currentIndex: 0,
      loading: false,
      error: null,
    };
    const base = makeTab({
      relativePath: "imgs/a.png",
      rootPath: "/repo",
      content: "",
      originalContent: "",
      imagePreview,
    });
    const prev = makeProps({ tab: base });
    const same = makeProps({
      tab: { ...base },
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, same)).toBe(true);

    const changed = makeProps({
      tab: { ...base, imagePreview: { ...imagePreview, src: "data:image/png;base64,BBB" } },
      onTabContentChange: prev.onTabContentChange,
      onCloseTab: prev.onCloseTab,
      onReloadTab: prev.onReloadTab,
      onMdPreviewRequestedChange: prev.onMdPreviewRequestedChange,
    });
    expect(repositoryFileEditorTabSurfacePropsEqual(prev, changed)).toBe(false);
  });
});
