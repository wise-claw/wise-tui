import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  buildMarkdownFindIndex,
  createRangeForMarkdownMatch,
  findMarkdownMatches,
  readDocumentSelectionForFind,
} from "./markdownDocumentFind";
import {
  clearMarkdownFindHighlights,
  MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME,
  MARKDOWN_FIND_HIGHLIGHT_NAME,
  setMarkdownFindHighlights,
} from "./markdownFindHighlightRegistry";

const dom = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "Range",
];

beforeAll(() => {
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: (dom as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

test("buildMarkdownFindIndex 跨行内标签保持连贯，跨块级标签插入边界且跳过工具栏按钮", () => {
  const host = document.createElement("article");
  host.innerHTML = `
    <h1>Cap</h1>
    <p><strong>Cap</strong> 是一款为 <code>macOS</code> 打造的截屏工具。</p>
    <div class="app-markdown-code">
      <div class="app-markdown-code__head">
        <span class="app-markdown-code__lang">swift</span>
        <button class="app-markdown-copy-btn">复制</button>
      </div>
      <pre><code><span class="hljs-keyword">let</span> app = <span class="hljs-string">"Cap"</span></code></pre>
    </div>
    <table>
      <tr><td>单元格A</td><td>单元格B</td></tr>
    </table>
  `;
  document.body.appendChild(host);

  const index = buildMarkdownFindIndex(host);
  // 跨行内标签可整段命中
  const inlineHit = findMarkdownMatches(index, "Cap 是一款为 macOS");
  expect(inlineHit.matches).toHaveLength(1);
  const inlineRange = createRangeForMarkdownMatch(inlineHit.matches[0]);
  expect(inlineRange?.toString()).toBe("Cap 是一款为 macOS");

  // 跨代码块语法高亮 span 可整段命中
  const codeHit = findMarkdownMatches(index, 'let app = "Cap"');
  expect(codeHit.matches).toHaveLength(1);

  // 代码块顶部语言标签与「复制」按钮属于 UI chrome，不应被当正文搜到
  expect(findMarkdownMatches(index, "复制").matches).toHaveLength(0);
  expect(findMarkdownMatches(index, "swift").matches).toHaveLength(0);

  // 跨标题/段落、跨表格单元格不会误拼命中
  expect(findMarkdownMatches(index, "CapCap").matches).toHaveLength(0);
  expect(findMarkdownMatches(index, "单元格A单元格B").matches).toHaveLength(0);

  // 默认大小写不敏感，开启 caseSensitive 后精确匹配
  expect(findMarkdownMatches(index, "cap").matches).toHaveLength(3);
  expect(findMarkdownMatches(index, "cap", { caseSensitive: true }).matches).toHaveLength(0);
  expect(findMarkdownMatches(index, "Cap", { caseSensitive: true }).matches).toHaveLength(3);

  host.remove();
});

test("findMarkdownMatches 支持正则特殊字符转义与上限截断", () => {
  const host = document.createElement("article");
  host.innerHTML = `<p>价格 (14.0+) 与 a+b+c，重复 a+b+c 与 a+b+c</p>`;
  document.body.appendChild(host);

  const index = buildMarkdownFindIndex(host);
  expect(findMarkdownMatches(index, "(14.0+)").matches).toHaveLength(1);

  const capped = findMarkdownMatches(index, "a+b+c", { maxMatches: 2 });
  expect(capped.matches).toHaveLength(2);
  expect(capped.truncated).toBe(true);

  host.remove();
});

test("多实例 CSS.highlights 注册表互不覆盖且清理彻底", () => {
  const map = new Map<string, Set<Range>>();
  class FakeHighlight extends Set<Range> {
    constructor(...ranges: Range[]) {
      super(ranges);
    }
  }
  const origCSS = Object.getOwnPropertyDescriptor(globalThis, "CSS");
  const origHighlight = Object.getOwnPropertyDescriptor(globalThis, "Highlight");
  Object.defineProperty(globalThis, "CSS", {
    value: { highlights: map },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Highlight", {
    value: FakeHighlight,
    configurable: true,
    writable: true,
  });

  const host = document.createElement("div");
  host.innerHTML = "<p>alpha beta alpha</p><p>gamma alpha</p>";
  document.body.appendChild(host);
  const p1 = host.children[0] as HTMLElement;
  const p2 = host.children[1] as HTMLElement;
  const r1 = createRangeForMarkdownMatch(findMarkdownMatches(buildMarkdownFindIndex(p1), "alpha").matches[0])!;
  const r2 = createRangeForMarkdownMatch(findMarkdownMatches(buildMarkdownFindIndex(p1), "alpha").matches[1])!;
  const r3 = createRangeForMarkdownMatch(findMarkdownMatches(buildMarkdownFindIndex(p2), "alpha").matches[0])!;

  expect(setMarkdownFindHighlights("pane-1", [r1, r2], 0)).toBe(true);
  expect(setMarkdownFindHighlights("pane-2", [r3], 0)).toBe(true);

  expect(map.get(MARKDOWN_FIND_HIGHLIGHT_NAME)?.size).toBe(1);
  expect(map.get(MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME)?.size).toBe(2);

  clearMarkdownFindHighlights("pane-1");
  expect(map.has(MARKDOWN_FIND_HIGHLIGHT_NAME)).toBe(false);
  expect(map.get(MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME)?.size).toBe(1);

  clearMarkdownFindHighlights("pane-2");
  expect(map.has(MARKDOWN_FIND_ACTIVE_HIGHLIGHT_NAME)).toBe(false);

  host.remove();
  if (origCSS) Object.defineProperty(globalThis, "CSS", origCSS);
  else Reflect.deleteProperty(globalThis, "CSS");
  if (origHighlight) Object.defineProperty(globalThis, "Highlight", origHighlight);
  else Reflect.deleteProperty(globalThis, "Highlight");
});

test("readDocumentSelectionForFind 仅在文档内选中单行短文本时返回预填词", () => {
  const host = document.createElement("article");
  host.textContent = "精准智能截屏 与 延时截图";
  document.body.appendChild(host);

  const selection = window.getSelection()!;
  const range = document.createRange();
  range.setStart(host.firstChild!, 0);
  range.setEnd(host.firstChild!, 6);
  selection.removeAllRanges();
  selection.addRange(range);

  expect(readDocumentSelectionForFind(host)).toBe("精准智能截屏");

  selection.removeAllRanges();
  expect(readDocumentSelectionForFind(host)).toBeNull();
  host.remove();
});
