import { expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import { Window } from "happy-dom";
import { LeftSidebarSortableSection } from "./LeftSidebarSortableSection";

test("普通点击周期不在 pointerup 修改 draggable，连续单击不会被拖拽保护吞掉", () => {
  const browser = new Window();
  const previousWindow = globalThis.window;
  const previousObserver = globalThis.MutationObserver;
  Object.assign(globalThis, { window: browser, MutationObserver: undefined });
  const root = browser.document.createElement("div");
  const header = browser.document.createElement("div");
  header.className = "app-repository-header";
  root.appendChild(header);
  let clicks = 0;
  header.addEventListener("click", () => clicks++);
  let renderer: ReturnType<typeof create> | undefined;
  try {
    act(() => {
      renderer = create(
        <LeftSidebarSortableSection sectionId="workspace" orderIndex={0} onReorder={() => {}}>
          <div className="app-repository-header" />
        </LeftSidebarSortableSection>,
        { createNodeMock: () => root },
      );
    });
    for (let index = 0; index < 2; index++) {
      header.dispatchEvent(new browser.PointerEvent("pointerdown", { bubbles: true }));
      expect(header.draggable).toBe(true);
      header.dispatchEvent(new browser.PointerEvent("pointerup", { bubbles: true }));
      expect(header.draggable).toBe(true);
      header.dispatchEvent(new browser.MouseEvent("click", { bubbles: true }));
      expect(clicks).toBe(index + 1);
    }
  } finally {
    act(() => renderer?.unmount());
    Object.assign(globalThis, { window: previousWindow, MutationObserver: previousObserver });
    browser.close();
  }
});
