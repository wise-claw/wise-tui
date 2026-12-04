import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { requestTopbarGitPopoverToggle } from "../../constants/gitUiEvents";
import { TopbarGitStatsTrigger } from "./TopbarGitStatsTrigger";

const keys = ["window", "document", "navigator", "getComputedStyle", "HTMLElement", "Element", "Node", "SVGElement", "ShadowRoot", "ResizeObserver", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT"] as const;
let descriptors: Array<PropertyDescriptor | undefined>;
let dom: Window;

beforeEach(() => {
  descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  dom = new Window({ url: "http://localhost/" });
  const values = [
    dom,
    dom.document,
    dom.navigator,
    dom.getComputedStyle.bind(dom),
    dom.HTMLElement,
    dom.Element,
    dom.Node,
    dom.SVGElement,
    dom.ShadowRoot,
    dom.ResizeObserver,
    dom.CustomEvent,
    true,
  ];
  keys.forEach((key, index) => Object.defineProperty(globalThis, key, { configurable: true, value: values[index] }));
});

afterEach(async () => {
  await dom.happyDOM.abort();
  keys.forEach((key, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
});

async function render(paneIndex: number): Promise<{ root: Root; badge: () => HTMLButtonElement }> {
  const container = dom.document.body.appendChild(dom.document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[]}
        gitStats={{ additions: 1, deletions: 0 }}
        paneIndex={paneIndex}
      />,
    );
  });
  return {
    root,
    badge: () => {
      const button = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]');
      if (!button) throw new Error("git badge not found");
      return button;
    },
  };
}

test("⌘G 事件切换活动 pane 的 Git 弹窗，其它 pane 自动收起", async () => {
  const primary = await render(0);
  const extra = await render(1);
  expect(primary.badge().getAttribute("aria-expanded")).toBe("false");
  expect(extra.badge().getAttribute("aria-expanded")).toBe("false");

  await act(async () => {
    requestTopbarGitPopoverToggle(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(primary.badge().getAttribute("aria-expanded")).toBe("true");
  expect(extra.badge().getAttribute("aria-expanded")).toBe("false");

  await act(async () => {
    requestTopbarGitPopoverToggle(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(primary.badge().getAttribute("aria-expanded")).toBe("false");
  expect(extra.badge().getAttribute("aria-expanded")).toBe("true");

  await act(async () => requestTopbarGitPopoverToggle(1));
  expect(extra.badge().getAttribute("aria-expanded")).toBe("false");

  await act(async () => {
    primary.root.unmount();
    extra.root.unmount();
  });
});
