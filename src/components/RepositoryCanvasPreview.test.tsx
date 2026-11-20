import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, create } from "react-test-renderer";
import { Button, Select } from "antd";
import { RepositoryCanvasPreview } from "./RepositoryCanvasPreview";
import { clearAllFileEditorViewStates, fileEditorViewStateKey } from "../stores/fileEditorViewStateStore";

const dom = new Window();
const saved = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  for (const key of ["window", "document", "HTMLElement", "Element", "Node", "ShadowRoot", "SVGElement", "KeyboardEvent", "MessageEvent", "getComputedStyle", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

test("Canvas isolates scripts, fits viewport, refreshes and reflects updated content", () => {
  let renderer: ReturnType<typeof create>;
  act(() => { renderer = create(<RepositoryCanvasPreview path="demo.html" content="<button>First</button>" />); });
  const root = renderer!.root;
  // 整页 HTML 用「预览」文案，而不是 Markdown/SVG 的「画布」
  expect(root.findByType("section").props["aria-label"]).toBe("demo.html 预览");
  expect([root.findAllByType(Button)[0].props.children].flat().join("")).toBe("刷新预览");
  const initialFrame = root.findByType("iframe");
  expect(initialFrame.props.sandbox).toBe("allow-scripts");
  expect(initialFrame.props.referrerPolicy).toBe("no-referrer");
  expect(initialFrame.props.srcDoc).toContain("First");
  expect(root.findByType("iframe").props.style.width).toBe("100%");
  act(() => root.findAllByType(Button)[0].props.onClick());
  expect(root.findByType("iframe")).not.toBe(initialFrame);
  act(() => renderer!.update(<RepositoryCanvasPreview path="demo.html" content="<h1>Updated</h1>" />));
  expect(root.findByType("iframe").props.srcDoc).toContain("Updated");
  expect(root.findByType("iframe").props.style.width).toBe("100%");
  act(() => root.findByType(Select).props.onChange(75));
  expect(root.findByType("iframe").props.style.zoom).toBe(0.75);
  act(() => root.findAllByType(Button)[1].props.onClick());
  expect(root.findByType("section").props.className).toContain("app-canvas--expanded");
  act(() => root.findAllByType(Button)[1].props.onClick());
  expect(root.findByType("section").props.className).not.toContain("app-canvas--expanded");
  act(() => renderer!.unmount());
});

test("Canvas holds focus for panel shortcuts and replays forwarded iframe keys", () => {
  const frameWindow = {} as Window;
  let focusCalls = 0;
  const createNodeMock = (element: { type: unknown }) => {
    if (element.type === "iframe") return { contentWindow: frameWindow };
    if (element.type === "section") return { focus: () => { focusCalls += 1; } };
    return null;
  };
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(<RepositoryCanvasPreview path="demo.svg" content="<svg xmlns='http://www.w3.org/2000/svg'/>" />, { createNodeMock });
  });
  const root = renderer!.root;
  // 挂载即聚焦容器，⌘W 的 panel.contains(activeElement) 才能命中
  expect(focusCalls).toBe(1);
  expect(root.findByType("section").props.tabIndex).toBe(-1);
  expect(root.findByType("section").props["aria-label"]).toBe("demo.svg 画布");

  const section = root.findByType("section");
  act(() => section.props.onMouseDown({ target: document.body }));
  expect(focusCalls).toBe(2);
  act(() => section.props.onMouseDown({ target: document.createElement("a") }));
  expect(focusCalls).toBe(2);
  act(() => section.props.onMouseDown({ target: document.createElement("iframe") }));
  expect(focusCalls).toBe(2);

  const seen: KeyboardEvent[] = [];
  const onKey = (event: Event) => seen.push(event as KeyboardEvent);
  window.addEventListener("keydown", onKey);
  const post = (data: unknown, source: unknown) => {
    const message = new MessageEvent("message", { data });
    Object.defineProperty(message, "source", { value: source });
    act(() => { window.dispatchEvent(message); });
  };
  post({ type: "wise-canvas-keydown", key: "w", code: "KeyW", metaKey: true }, frameWindow);
  expect(seen.length).toBe(1);
  expect(seen[0].key).toBe("w");
  expect(seen[0].code).toBe("KeyW");
  expect(seen[0].metaKey).toBe(true);
  // 非本 iframe 的消息不重放
  post({ type: "wise-canvas-keydown", key: "w", code: "KeyW", metaKey: true }, {});
  expect(seen.length).toBe(1);
  // Esc 直接收起展开画布，不重放到 window（避免误触全局 Esc）
  act(() => root.findAllByType(Button)[1].props.onClick());
  expect(root.findByType("section").props.className).toContain("app-canvas--expanded");
  post({ type: "wise-canvas-keydown", key: "Escape", code: "Escape" }, frameWindow);
  expect(root.findByType("section").props.className).not.toContain("app-canvas--expanded");
  expect(seen.length).toBe(1);
  window.removeEventListener("keydown", onKey);
  act(() => renderer!.unmount());
});

test("Markdown Canvas preserves viewport scrollTop and zoom across unmount/remount", () => {
  clearAllFileEditorViewStates();
  const viewStateKey = fileEditorViewStateKey({
    paneIndex: 0,
    rootPath: "/repo",
    relativePath: "AGENTS.md",
  });
  const makeViewportMock = () => {
    const listeners = new Map<string, Set<EventListener>>();
    return {
      clientHeight: 500,
      scrollHeight: 2400,
      scrollTop: 0,
      scrollLeft: 0,
      firstElementChild: null,
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type: string) {
        for (const fn of listeners.get(type) ?? []) {
          fn(new Event(type));
        }
      },
    };
  };

  const firstViewport = makeViewportMock();
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <RepositoryCanvasPreview path="AGENTS.md" content="# Title" viewStateKey={viewStateKey}>
        <article>body</article>
      </RepositoryCanvasPreview>,
      {
        createNodeMock: (element: { type: unknown; props?: { className?: string } }) => {
          if (element.type === "div" && element.props?.className === "app-canvas__viewport") {
            return firstViewport;
          }
          return null;
        },
      },
    );
  });

  // 调整缩放并向下滚动
  act(() => renderer!.root.findByType(Select).props.onChange(125));
  firstViewport.scrollTop = 680;
  firstViewport.dispatch("scroll");

  // 切换到消息（卸载）
  act(() => renderer!.unmount());

  // 切回文件（重新挂载）
  const secondViewport = makeViewportMock();
  act(() => {
    renderer = create(
      <RepositoryCanvasPreview path="AGENTS.md" content="# Title" viewStateKey={viewStateKey}>
        <article>body</article>
      </RepositoryCanvasPreview>,
      {
        createNodeMock: (element: { type: unknown; props?: { className?: string } }) => {
          if (element.type === "div" && element.props?.className === "app-canvas__viewport") {
            return secondViewport;
          }
          return null;
        },
      },
    );
  });

  expect(secondViewport.scrollTop).toBe(680);
  expect(renderer!.root.findByType(Select).props.value).toBe(125);

  act(() => renderer!.unmount());
  clearAllFileEditorViewStates();
});

test("floating chrome omits top toolbar, renders bottom-right zoom/refresh pill, and respects showExpand=false", () => {
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <RepositoryCanvasPreview path="guide.md" content="# Doc" chromeMode="floating" showExpand={false}>
        <article>doc</article>
      </RepositoryCanvasPreview>,
    );
  });
  const root = renderer!.root;
  expect(root.findByType("section").props.className).toContain("app-canvas--floating-chrome");
  expect(root.findAllByProps({ className: "app-canvas__toolbar" })).toHaveLength(0);
  expect(root.findAllByProps({ className: "app-canvas__floating-controls" })).toHaveLength(1);
  // 只有刷新按钮，不重复渲染展开画布按钮
  const buttons = root.findAllByType(Button);
  expect(buttons).toHaveLength(1);
  expect(buttons[0].props["aria-label"]).toBe("刷新画布");

  act(() => root.findByType(Select).props.onChange(150));
  expect(root.findByType(Select).props.value).toBe(150);

  act(() => renderer!.unmount());
});
