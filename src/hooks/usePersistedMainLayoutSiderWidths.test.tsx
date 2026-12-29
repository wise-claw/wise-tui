import { afterEach, describe, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import { useLayoutEffect } from "react";
import { Window } from "happy-dom";
import {
  MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX,
  MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX,
  MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY,
} from "../constants/mainLayoutWidths";
import { usePersistedMainLayoutSiderWidths } from "./usePersistedMainLayoutSiderWidths";

type HookValue = ReturnType<typeof usePersistedMainLayoutSiderWidths>;

let activeDom: Window | null = null;
let originalWindow: typeof globalThis.window | undefined;
let originalLocalStorage: typeof globalThis.localStorage | undefined;

function setupDom(innerWidth: number) {
  originalWindow = globalThis.window;
  originalLocalStorage = globalThis.localStorage;
  const dom = new Window({ url: "http://localhost:16088/" });
  activeDom = dom;
  Object.defineProperty(dom, "innerWidth", { value: innerWidth, writable: true, configurable: true });
  globalThis.window = dom as unknown as typeof globalThis.window;
  globalThis.localStorage = dom.localStorage as unknown as typeof globalThis.localStorage;
  return dom;
}

afterEach(() => {
  if (activeDom) {
    activeDom.happyDOM.abort();
    activeDom = null;
  }
  if (originalWindow !== undefined) {
    globalThis.window = originalWindow;
  } else {
    // @ts-expect-error cleanup test global
    delete globalThis.window;
  }
  if (originalLocalStorage !== undefined) {
    globalThis.localStorage = originalLocalStorage;
  } else {
    // @ts-expect-error cleanup test global
    delete globalThis.localStorage;
  }
});

describe("usePersistedMainLayoutSiderWidths", () => {
  test("restores preferred left width after viewport widens from small screen without overwriting storage", () => {
    const dom = setupDom(660);
    dom.localStorage.setItem(
      MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY,
      String(MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX),
    );

    let latest: HookValue | null = null;
    function Probe({ leftCollapsed }: { leftCollapsed: boolean }) {
      const value = usePersistedMainLayoutSiderWidths({
        leftCollapsed,
        rightCollapsed: false,
      });
      useLayoutEffect(() => {
        latest = value;
      });
      return null;
    }

    let renderer: ReturnType<typeof create>;
    act(() => {
      renderer = create(<Probe leftCollapsed={false} />);
    });

    expect(latest!.leftWidthPx).toBe(MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX);
    expect(dom.localStorage.getItem(MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY)).toBe(
      String(MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX),
    );

    act(() => {
      Object.defineProperty(dom, "innerWidth", { value: 1200, writable: true, configurable: true });
      dom.dispatchEvent(new dom.Event("resize"));
    });

    expect(latest!.leftWidthPx).toBe(MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX);
    expect(dom.localStorage.getItem(MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY)).toBe(
      String(MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX),
    );

    act(() => {
      renderer!.unmount();
    });
  });
});
