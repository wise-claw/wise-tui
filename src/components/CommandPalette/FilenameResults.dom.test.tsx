import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { FilenameResults, type FilenameResult } from "./FilenameResults";

test("200 条匹配只挂载可见行，键盘移到末尾仍可点击正确文件", async () => {
  const win = new Window();
  const globals = {
    window: win, document: win.document, Element: win.Element, Node: win.Node,
    HTMLElement: win.HTMLElement, requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const shell = document.createElement("div");
  document.body.appendChild(shell);
  const root = createRoot(shell);
  const items: FilenameResult[] = Array.from({ length: 200 }, (_, i) => ({
    kind: "filename", path: `src/component-${i}.tsx`, isDir: false,
  }));
  let opened = "";
  const render = (activeIndex: number) => act(async () => root.render(
    <FilenameResults items={items} activeIndex={activeIndex} onSelect={() => {}} onOpen={item => { opened = item.path; }} />,
  ));
  try {
    await render(0);
    const list = shell.querySelector<HTMLElement>(".app-command-palette-list")!;
    Object.defineProperty(list, "clientHeight", { value: 280 });
    expect(list.childElementCount).toBe(1);
    expect(list.querySelectorAll(".app-command-palette-item").length).toBeLessThan(30);
    await render(199);
    expect(list.scrollTop).toBe(200 * 28 - 280);
    await act(async () => {
      list.dispatchEvent(new win.Event("scroll") as unknown as Event);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    const active = list.querySelector<HTMLElement>(".app-command-palette-item--active")!;
    active.click();
    expect(opened).toBe(items[199].path);
    expect(list.querySelectorAll(".app-command-palette-item").length).toBeLessThan(30);
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.abort();
  }
});
