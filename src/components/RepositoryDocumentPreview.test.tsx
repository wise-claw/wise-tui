import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, create } from "react-test-renderer";
import { Button } from "antd";
import { RepositoryDocumentPreview } from "./RepositoryDocumentPreview";
import type { RepositoryDocumentPayload } from "../utils/repositoryDocumentPreview";

const dom = new Window();
const saved = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  for (const key of ["window", "document", "HTMLElement", "Element", "Node", "SVGElement", "KeyboardEvent", "MessageEvent", "getComputedStyle", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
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

function render(payload: RepositoryDocumentPayload, onReload = () => undefined) {
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <RepositoryDocumentPreview
        payload={payload}
        relativePath="reports/summary.xlsx"
        rootPath="/repo/demo"
        onReload={onReload}
      />,
    );
  });
  return renderer!.root;
}

/** 摊平子树里的文本节点，用于断言文案（不依赖 DOM 序列化）。 */
function textOf(root: ReturnType<typeof render>): string {
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === "string" || typeof node === "number") {
      parts.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node === "object" && "props" in node) {
      walk((node as { props: { children?: unknown } }).props.children);
    }
  };
  for (const node of root.findAll(() => true)) walk(node.props.children);
  return parts.join("|");
}

const sheetPayload: RepositoryDocumentPayload = {
  kind: "sheet",
  sheets: [
    {
      name: "汇总",
      rows: [
        [{ text: "月份", numeric: false }, { text: "收入", numeric: false }],
        [{ text: "1月", numeric: false }, { text: "100", numeric: true }],
      ],
      hiddenRowCount: 0,
      hiddenColumnCount: 0,
    },
    {
      name: "明细",
      rows: [[{ text: "备注", numeric: false }]],
      hiddenRowCount: 3,
      hiddenColumnCount: 0,
    },
  ],
};

test("表格预览渲染表头取值与数字对齐，多表可切换", () => {
  const root = render(sheetPayload);
  const cells = root.findAllByType("td").map((node) => node.props.children);
  expect(cells).toEqual(["月份", "收入", "1月", "100"]);
  const numericCells = root.findAll(
    (node) => node.type === "td" && node.props.className === "app-document-preview__cell--numeric",
  );
  expect(numericCells).toHaveLength(1);
  expect(root.findAllByType("iframe")).toHaveLength(0);
});

test("截断提示带上未显示行数", () => {
  const root = render({
    kind: "sheet",
    sheets: [
      {
        name: "明细",
        rows: [[{ text: "备注", numeric: false }]],
        hiddenRowCount: 3,
        hiddenColumnCount: 0,
      },
    ],
  });
  const text = textOf(root);
  expect(text).toContain("另有 3 行未显示");
});

test("不支持的格式给出原因与「用默认应用打开」出口", () => {
  const root = render({ kind: "unsupported", message: "解析失败，可能是加密文件。" });
  expect(textOf(root)).toContain("解析失败，可能是加密文件。");
  const buttons = root.findAllByType(Button);
  expect(buttons.some((node) => node.props.children === "用默认应用打开")).toBe(true);
});

test("重新加载按钮回调到 hook 的重读逻辑", () => {
  let reloaded = 0;
  const root = render({ kind: "docx", html: "<p>正文</p>", warnings: 1 }, () => {
    reloaded += 1;
  });
  const reloadButton = root
    .findAllByType(Button)
    .find((node) => node.props.children === "重新加载");
  expect(reloadButton).toBeDefined();
  act(() => reloadButton!.props.onClick());
  expect(reloaded).toBe(1);
  // docx 走 dangerouslySetInnerHTML，正文不在子节点里，直接看注入的 HTML。
  const docxHtmlNode = root
    .findAll((node) => node.props.className === "app-repository-docx-preview")
    .at(-1);
  expect(docxHtmlNode?.props.dangerouslySetInnerHTML?.__html).toContain("正文");
  expect(textOf(root)).toContain("未能在预览中还原");
});
