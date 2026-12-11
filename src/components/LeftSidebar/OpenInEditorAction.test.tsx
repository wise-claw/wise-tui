import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OpenInEditorAction } from "./repositoryRows";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "SVGSVGElement",
  "Element",
  "Node",
  "DocumentFragment",
  "ShadowRoot",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "CustomEvent",
  "getComputedStyle",
  "ResizeObserver",
  "MutationObserver",
  "IntersectionObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  for (const key of DOM_KEYS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
  }
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll(".app-sidebar-more-menu-dropdown").forEach((node) => node.remove());
  await domWindow.happyDOM.abort();
  for (const key of DOM_KEYS) {
    (globalThis as Record<string, unknown>)[key] = saved[key];
  }
  saved = {};
});

describe("OpenInEditorAction", () => {
  test("left-click opens editor while right-click opens IDE switcher and updates scoped IDE", async () => {
    const opened: number[] = [];
    const configured: Array<string | null> = [];
    const openStates: boolean[] = [];

    await act(async () => {
      root.render(
        <OpenInEditorAction
          scopeOpenAppId="vscode"
          onOpen={() => opened.push(1)}
          onConfigureOpenApp={(openAppId) => configured.push(openAppId)}
          onMenuOpenChange={(open) => openStates.push(open)}
        />,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(".app-repository-action--editor")!;
    expect(button).toBeTruthy();
    expect(button.getAttribute("title")).toBe("在 VS Code 中打开（右键切换 IDE）");

    // 左键直接打开当前 IDE
    await act(async () => {
      button.click();
    });
    expect(opened).toEqual([1]);
    expect(configured).toEqual([]);

    // 右键打开 IDE 切换菜单（不触发打开）
    await act(async () => {
      button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    expect(opened).toEqual([1]);
    expect(openStates.at(-1)).toBe(true);

    const menuItems = Array.from(
      document.querySelectorAll<HTMLElement>(".app-sidebar-more-menu-inner .ant-dropdown-menu-item"),
    );
    const cursorItem = menuItems.find((item) => item.textContent?.includes("Cursor"));
    expect(cursorItem).toBeTruthy();

    const hitTarget = cursorItem!.querySelector<HTMLElement>(".app-sidebar-menu-pointer-hit")!;
    await act(async () => {
      hitTarget.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    });

    expect(configured).toEqual(["cursor"]);
    expect(openStates.at(-1)).toBe(false);
  });

  test("omits right-click hint when configure callback is not provided", async () => {
    await act(async () => {
      root.render(<OpenInEditorAction scopeOpenAppId="cursor" onOpen={() => undefined} />);
    });

    const button = container.querySelector<HTMLButtonElement>(".app-repository-action--editor")!;
    expect(button.getAttribute("title")).toBe("在 Cursor 中打开");
  });
});
