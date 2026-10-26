import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GraphCommitRow, type GraphCommitRowProps } from "./GraphCommitRow";

const keys = ["window", "document", "navigator", "getComputedStyle", "HTMLElement", "Element", "SVGElement", "ShadowRoot", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
let descriptors: Array<PropertyDescriptor | undefined>;
let dom: Window;
let root: Root;

beforeEach(() => {
  descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  dom = new Window({ url: "http://localhost" });
  const values = [dom, dom.document, dom.navigator, dom.getComputedStyle.bind(dom), dom.HTMLElement, dom.Element, dom.SVGElement, dom.ShadowRoot, dom.ResizeObserver, true];
  keys.forEach((key, index) => Object.defineProperty(globalThis, key, { configurable: true, value: values[index] }));
  root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.abort();
  keys.forEach((key, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
});

function props(): GraphCommitRowProps {
  const noop = () => {};
  return {
    commit: { sha: "abc123", summary: "large change", author: "Wise", timestamp: 1, parentShas: [], refs: [] },
    laneColor: "blue", rowHeight: 32, rowIndex: 0, selected: false,
    canCompareWithBase: false, canCompareWithHead: true,
    onSelectCommit: mock(noop), onCheckout: noop, onMerge: mock(noop), onCherryPick: noop,
    onRevert: noop, onCreateBranch: noop, onCreateTag: noop, onReset: noop,
    onSetCompareBase: noop, onCompareWithBase: noop, onCompareWithHead: noop,
    onDeleteTag: noop, onCopySha: noop,
  };
}

for (const trigger of ["contextMenu", "button"] as const) {
  for (const action of ["合并到当前分支", "查看详情"]) {
    test(`${trigger} ${action} selects commit details only when explicitly requested`, async () => {
      const callbacks = props();
      await act(async () => root.render(<GraphCommitRow {...callbacks} />));
      const row = dom.document.querySelector(".git-graph-row")!;
      await act(async () => {
        if (trigger === "contextMenu") row.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
        else dom.document.querySelector<HTMLButtonElement>(".git-graph-row__menu")!.click();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const item = [...dom.document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === action);
      expect(item).toBeDefined();
      await act(async () => item!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true })));
      if (action === "合并到当前分支") {
        expect(callbacks.onMerge).toHaveBeenCalledWith("abc123");
        expect(callbacks.onSelectCommit).not.toHaveBeenCalled();
      } else {
        expect(callbacks.onSelectCommit).toHaveBeenCalledTimes(1);
        expect(callbacks.onMerge).not.toHaveBeenCalled();
      }
    });
  }
}
