import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { useRef } from "react";
import { Window } from "happy-dom";
import { act, create } from "react-test-renderer";
import { usePersistentDomScroll } from "./usePersistentDomScroll";
import type { DomScrollSnapshot } from "../stores/fileEditorViewStateStore";

const dom = new Window();
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private callback: ResizeObserverCallback;
  observed = new Set<Element>();
  disconnected = false;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.observed.add(target);
  }
  unobserve(target: Element) {
    this.observed.delete(target);
  }
  disconnect() {
    this.disconnected = true;
    this.observed.clear();
  }
  trigger() {
    if (!this.disconnected) {
      this.callback([], this as unknown as ResizeObserver);
    }
  }
}

function createFakeScrollElement({
  clientHeight = 500,
  maxScrollTop = 2000,
  maxScrollLeft = 500,
}: {
  clientHeight?: number;
  maxScrollTop?: number;
  maxScrollLeft?: number;
} = {}) {
  const listeners = new Map<string, Set<EventListener>>();
  let _scrollTop = 0;
  let _scrollLeft = 0;
  const el = {
    clientHeight,
    scrollHeight: clientHeight + maxScrollTop,
    maxScrollTop,
    maxScrollLeft,
    firstElementChild: {} as Element,
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(v: number) {
      _scrollTop = Math.max(0, Math.min(el.maxScrollTop, v));
    },
    get scrollLeft() {
      return _scrollLeft;
    },
    set scrollLeft(v: number) {
      _scrollLeft = Math.max(0, Math.min(el.maxScrollLeft, v));
    },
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
  return el;
}

beforeAll(() => {
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "ResizeObserver",
    "IS_REACT_ACT_ENVIRONMENT",
  ]) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value =
      key === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : key === "ResizeObserver"
          ? FakeResizeObserver
          : (dom as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterAll(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

beforeEach(() => {
  FakeResizeObserver.instances = [];
});

function ScrollHarness({
  enabled = true,
  read,
  write,
}: {
  enabled?: boolean;
  read: () => DomScrollSnapshot | undefined;
  write: (snapshot: DomScrollSnapshot) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  usePersistentDomScroll({
    elementRef: ref,
    enabled,
    read,
    write,
  });
  return <div ref={ref} />;
}

describe("usePersistentDomScroll", () => {
  test("在卸载并重新挂载后恢复之前的 scrollTop / scrollLeft（模拟 文件 → 消息 → 文件）", () => {
    let stored: DomScrollSnapshot | undefined;
    const firstEl = createFakeScrollElement({ clientHeight: 600, maxScrollTop: 2000 });
    let renderer: ReturnType<typeof create>;

    act(() => {
      renderer = create(
        <ScrollHarness
          read={() => stored}
          write={(next) => {
            stored = next;
          }}
        />,
        { createNodeMock: () => firstEl },
      );
    });

    // 用户向下滚动阅读
    firstEl.scrollTop = 740;
    firstEl.scrollLeft = 20;
    firstEl.dispatch("scroll");
    expect(stored).toEqual({ scrollTop: 740, scrollLeft: 20 });

    // 切到消息（组件卸载）
    act(() => {
      renderer!.unmount();
    });
    expect(stored).toEqual({ scrollTop: 740, scrollLeft: 20 });

    // 切回文件（新 DOM 挂载，初始 scrollTop=0）
    const secondEl = createFakeScrollElement({ clientHeight: 600, maxScrollTop: 2000 });
    act(() => {
      renderer = create(
        <ScrollHarness
          read={() => stored}
          write={(next) => {
            stored = next;
          }}
        />,
        { createNodeMock: () => secondEl },
      );
    });
    expect(secondEl.scrollTop).toBe(740);
    expect(secondEl.scrollLeft).toBe(20);

    act(() => {
      renderer!.unmount();
    });
  });

  test("异步内容（如 md 图片）初始高度不足时，待 ResizeObserver 撑开后自动补恢复，且用户主动滚轮会中止补恢复", () => {
    let stored: DomScrollSnapshot | undefined = { scrollTop: 900, scrollLeft: 0 };
    // 首帧仅撑开到 300px，目标 900 会被钳制
    const el = createFakeScrollElement({ clientHeight: 500, maxScrollTop: 300 });
    let renderer: ReturnType<typeof create>;

    act(() => {
      renderer = create(
        <ScrollHarness
          read={() => stored}
          write={(next) => {
            stored = next;
          }}
        />,
        { createNodeMock: () => el },
      );
    });
    expect(el.scrollTop).toBe(300);
    // 被钳制的临时 scroll 事件不应覆盖原本的 900
    el.dispatch("scroll");
    expect(stored).toEqual({ scrollTop: 900, scrollLeft: 0 });
    expect(FakeResizeObserver.instances.length).toBe(1);

    // 异步图片加载完毕，文档总高度撑开
    el.maxScrollTop = 1800;
    el.scrollHeight = 2300;
    FakeResizeObserver.instances[0]!.trigger();
    expect(el.scrollTop).toBe(900);
    expect(FakeResizeObserver.instances[0]!.disconnected).toBe(true);

    // 恢复完成后用户滚回顶部 0，应如实记录为 0
    el.scrollTop = 0;
    el.dispatch("scroll");
    expect(stored).toEqual({ scrollTop: 0, scrollLeft: 0 });

    act(() => {
      renderer!.unmount();
    });
  });

  test("隐藏态（clientHeight=0 且 scrollHeight=0 且 scrollTop=0）卸载不覆盖之前保存的滚动位置", () => {
    let stored: DomScrollSnapshot | undefined = { scrollTop: 520, scrollLeft: 0 };
    const el = createFakeScrollElement({ clientHeight: 500, maxScrollTop: 2000 });
    let renderer: ReturnType<typeof create>;

    act(() => {
      renderer = create(
        <ScrollHarness
          read={() => stored}
          write={(next) => {
            stored = next;
          }}
        />,
        { createNodeMock: () => el },
      );
    });
    expect(el.scrollTop).toBe(520);

    // 模拟 display:none 导致容器尺寸和滚动位置归零后再卸载
    el.clientHeight = 0;
    el.scrollHeight = 0;
    el.maxScrollTop = 0;
    el.scrollTop = 0;
    act(() => {
      renderer!.unmount();
    });
    expect(stored).toEqual({ scrollTop: 520, scrollLeft: 0 });
  });
});
