import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DragEvent as ReactDragEvent } from "react";
import type { WorkspaceFileTreeRailProps } from "../WorkspaceFileTreeRail";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import { getActivePaneIndex, resetActivePaneIndex } from "../../stores/activePaneIndexStore";
import { MainLayoutResizeHandle } from "../MainLayoutResizeHandle";
import { REPOSITORY_FILE_DROP_OWN_ATTR } from "../../hooks/useRepositoryFileDragOpen";
import {
  WISE_REPOSITORY_FILE_DRAG_MIME,
  setWiseRepositoryFileDragData,
} from "../../utils/repositoryFileDrag";

mock.module("../WorkspaceFileTreeRail", () => ({
  WorkspaceFileTreeRail: (props: WorkspaceFileTreeRailProps) => (
    <aside data-repository={props.repositoryPath}>
      <button title="close" onClick={props.onClose} />
      <button title="open" onClick={() => props.onOpenFile("README.md", {
        fromFileTree: true, fromGitChanges: "unstaged", line: 7,
      })} />
    </aside>
  ),
}));

const { PaneWorkspace, PaneFileTreeWidthContext } = await import("./PaneWorkspace");
const globals = globalThis as unknown as Record<string, unknown>;
const previousGlobals = new Map<string, unknown>();
let renderer: ReactTestRenderer | null = null;

beforeEach(() => {
  const dom = new Window({ url: "http://localhost/" });
  for (const key of ["window", "document"]) {
    previousGlobals.set(key, globals[key]);
    globals[key] = (dom as unknown as Record<string, unknown>)[key];
  }
  resetActivePaneIndex();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  // 拖拽会话是模块级状态：清掉，避免用例之间互相点亮落点提示。
  window.dispatchEvent(new window.Event("dragend"));
  for (const [key, value] of previousGlobals) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
  previousGlobals.clear();
  resetActivePaneIndex();
});

/** 构造一次「文件树文件拖拽」事件：dragstart 的数据走真实工具函数，落点按需伪造 target。 */
function repoFileDragEvent(
  relativePath: string,
  options?: { isDir?: boolean; target?: HTMLElement },
) {
  const isDir = options?.isDir === true;
  const raw = JSON.stringify({ relativePath, isDir });
  const dataTransfer = {
    types: [WISE_REPOSITORY_FILE_DRAG_MIME],
    dropEffect: "none",
    effectAllowed: "uninitialized",
    getData: (type: string) => (type === WISE_REPOSITORY_FILE_DRAG_MIME ? raw : ""),
    setData: () => {},
    clearData: () => {},
  };
  setWiseRepositoryFileDragData(dataTransfer as unknown as DataTransfer, relativePath, { isDir });
  const state = { prevented: false };
  const event = {
    target: options?.target ?? document.createElement("div"),
    preventDefault: () => { state.prevented = true; },
    stopPropagation: () => {},
    dataTransfer,
  };
  return {
    event: event as unknown as ReactDragEvent<HTMLElement>,
    dataTransfer,
    get prevented() { return state.prevented; },
  };
}

function pane(index: number, repositoryPath: string) {  return (
    <PaneWorkspace key={index} paneIndex={index} repositoryPath={repositoryPath} repositoryName={`repo-${index}`}>
      {({ fileTreeRailOpen, onToggleFileTree }) => (
        <button title={`toggle-${index}`} aria-pressed={fileTreeRailOpen} onClick={onToggleFileTree} />
      )}
    </PaneWorkspace>
  );
}

describe("PaneWorkspace", () => {
  test("each pane opens and closes its own repository tree", () => {
    act(() => {
      renderer = create(
        <RepositoryFileEditorOpenFileContext.Provider value={() => {}}>
          {pane(0, "/repo/first")}{pane(1, "/repo/second")}
        </RepositoryFileEditorOpenFileContext.Provider>,
      );
    });
    act(() => renderer!.root.findByProps({ title: "toggle-1" }).props.onClick());
    expect(renderer!.root.findAllByType("aside").map((node) => node.props["data-repository"])).toEqual(["/repo/second"]);
    expect(renderer!.root.findByProps({ title: "toggle-0" }).props["aria-pressed"]).toBe(false);
    act(() => renderer!.root.findByProps({ title: "close" }).props.onClick());
    expect(renderer!.root.findAllByType("aside")).toHaveLength(0);
  });

  test("reports tree width on toggle, resize and unmount for shared layout", () => {
    const widths: number[] = [];
    act(() => { renderer = create(
      <PaneFileTreeWidthContext.Provider value={(_index, width) => widths.push(width)}>
        <RepositoryFileEditorOpenFileContext.Provider value={() => {}}>
          {pane(1, "/repo/second")}
        </RepositoryFileEditorOpenFileContext.Provider>
      </PaneFileTreeWidthContext.Provider>,
    ); });
    expect(widths.at(-1)).toBe(0);
    act(() => renderer!.root.findByProps({ title: "toggle-1" }).props.onClick());
    expect(widths.at(-1)).toBe(261);
    act(() => renderer!.root.findByType(MainLayoutResizeHandle).props.onWidthChange(300));
    expect(widths.at(-1)).toBe(301);
    act(() => renderer!.unmount());
    renderer = null;
    expect(widths.at(-1)).toBe(0);
  });

  test("same-repository panes keep file and Git opens in the originating pane", () => {
    const opens: Array<[string, GitPanelOpenFileOptions | undefined]> = [];
    act(() => {
      renderer = create(
        <RepositoryFileEditorOpenFileContext.Provider value={(path, options) => opens.push([path, options])}>
          {pane(0, "/repo/shared")}{pane(1, "/repo/shared")}
        </RepositoryFileEditorOpenFileContext.Provider>,
      );
    });
    for (const index of [1, 0]) {
      act(() => renderer!.root.findByProps({ title: `toggle-${index}` }).props.onClick());
      const workspace = renderer!.root.findByProps({ "data-pane-index": index });
      act(() => workspace.findByProps({ title: "open" }).props.onClick());
      expect(getActivePaneIndex()).toBe(index);
    }
    expect(opens).toEqual([1, 0].map((index) => ["README.md", {
      fromFileTree: true, fromGitChanges: "unstaged", line: 7,
      fileRootPath: "/repo/shared", targetPaneIndex: index,
    }]));
  });

  test("repository switching updates the tree and file root; width remains bounded", () => {
    const opens: Array<GitPanelOpenFileOptions | undefined> = [];
    const renderPane = (path: string) => (
      <RepositoryFileEditorOpenFileContext.Provider value={(_path, options) => opens.push(options)}>
        {pane(1, path)}
      </RepositoryFileEditorOpenFileContext.Provider>
    );
    act(() => { renderer = create(renderPane("/repo/old")); });
    act(() => renderer!.root.findByProps({ title: "toggle-1" }).props.onClick());
    act(() => renderer!.root.findByType(MainLayoutResizeHandle).props.onWidthChange(999));
    expect(renderer!.root.findByType(MainLayoutResizeHandle).props.startWidthPx).toBe(480);
    act(() => { renderer!.update(renderPane("/repo/new")); });
    expect(renderer!.root.findByType("aside").props["data-repository"]).toBe("/repo/new");
    act(() => renderer!.root.findByProps({ title: "open" }).props.onClick());
    expect(opens[0]?.fileRootPath).toBe("/repo/new");
    act(() => renderer!.root.findByType(MainLayoutResizeHandle).props.onWidthChange(1));
    expect(renderer!.root.findByType(MainLayoutResizeHandle).props.startWidthPx).toBe(180);
  });

  test("dragging a repository file onto the pane opens it in that pane", () => {
    const opens: Array<[string, GitPanelOpenFileOptions | undefined]> = [];
    act(() => {
      renderer = create(
        <RepositoryFileEditorOpenFileContext.Provider value={(path, options) => opens.push([path, options])}>
          {pane(0, "/repo/first")}{pane(1, "/repo/second")}
        </RepositoryFileEditorOpenFileContext.Provider>,
      );
    });
    const target = renderer!.root.findByProps({ "data-pane-index": 1 });
    const dragOver = repoFileDragEvent("src/panel.ts");
    act(() => target.props.onDragOver(dragOver.event));
    expect(dragOver.prevented).toBe(true);
    expect(dragOver.dataTransfer.dropEffect).toBe("copy");
    // 悬停即显示落点提示，避免用户不知道松手会发生什么。
    expect(renderer!.root.findAllByProps({ className: "app-repo-file-drop" })).toHaveLength(1);
    expect(
      renderer!.root.findAllByProps({ className: "app-repo-file-drop__path" })[0]?.children,
    ).toEqual(["src/panel.ts"]);

    act(() => target.props.onDrop(repoFileDragEvent("src/panel.ts").event));
    expect(opens).toEqual([["src/panel.ts", {
      fromFileTree: true, fileRootPath: "/repo/second", targetPaneIndex: 1,
    }]]);
    expect(getActivePaneIndex()).toBe(1);
    expect(renderer!.root.findAllByProps({ className: "app-repo-file-drop" })).toHaveLength(0);
  });

  test("directory drops and containers owning the drop are left alone", () => {
    const opens: string[] = [];
    act(() => {
      renderer = create(
        <RepositoryFileEditorOpenFileContext.Provider value={(path) => opens.push(path)}>
          {pane(0, "/repo/first")}
        </RepositoryFileEditorOpenFileContext.Provider>,
      );
    });
    const root = renderer!.root.findByProps({ "data-pane-index": 0 });
    const dirDrop = repoFileDragEvent("docs", { isDir: true });
    act(() => root.props.onDrop(dirDrop.event));
    expect(dirDrop.prevented).toBe(false);

    // 输入框 / 文件树自己处理落点（插入 @ 引用、移动文件），整屏打开要让开。
    const ownTarget = document.createElement("div");
    ownTarget.setAttribute(REPOSITORY_FILE_DROP_OWN_ATTR, "attach");
    const ownDrop = repoFileDragEvent("README.md", { target: ownTarget });
    act(() => root.props.onDrop(ownDrop.event));
    expect(ownDrop.prevented).toBe(false);
    expect(opens).toEqual([]);
  });
});
