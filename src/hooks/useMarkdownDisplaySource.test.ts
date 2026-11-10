import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  resolveStreamingRebuildMinMs,
  shouldDegradeStreamingToPlain,
  useMarkdownDisplaySource,
} from "./useMarkdownDisplaySource";
import { prepareMarkdownForDisplay, stabilizeStreamingMarkdown } from "../utils/markdownRenderPipeline";
import { resetMainThreadCongestionStoreForTests } from "../stores/mainThreadCongestionStore";

describe("streaming Markdown rebuilds", () => {
  let root: Root;
  let container: HTMLElement;
  let clock: ReturnType<typeof spyOn>;
  let now: number;
  let timers: Map<number, () => void>;
  let saved: Record<string, unknown>;
  const globalKeys = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"];

  function Host({ text, streaming }: { text: string; streaming: boolean }) {
    const result = useMarkdownDisplaySource(text, streaming);
    return createElement("div", { "data-plain": result.plain }, result.source);
  }
  function render(text: string, streaming = true) {
    act(() => root.render(createElement(Host, { text, streaming })));
    return container.textContent;
  }
  function flushTrailing() {
    now += 500;
    const pending = [...timers.values()];
    timers.clear();
    act(() => { for (const callback of pending) callback(); });
  }

  beforeEach(() => {
    saved = Object.fromEntries(globalKeys.map((key) => [key, (globalThis as Record<string, unknown>)[key]]));
    const win = new Window({ url: "http://localhost" });
    Object.assign(globalThis, {
      window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    });
    resetMainThreadCongestionStoreForTests();
    now = 1000;
    clock = spyOn(performance, "now").mockImplementation(() => now);
    timers = new Map();
    let nextTimer = 1;
    window.setTimeout = ((callback: () => void) => {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = (id) => { timers.delete(id); };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    resetMainThreadCongestionStoreForTests();
    clock.mockRestore();
    for (const key of globalKeys) (globalThis as Record<string, unknown>)[key] = saved[key];
  });

  test.each([
    ["code fence", "```ts\nconst value = ", "123;"],
    ["inline code", "当前变量为 `value", "Name"],
    ["table header", "| 名称 | 描述 |", "\n| --- | --- |\n| a | b |"],
  ])("throttles appended %s without losing the trailing chunk", (_, initial, suffix) => {
    const first = render(initial);
    expect(first).toBe(prepareMarkdownForDisplay(stabilizeStreamingMarkdown(initial), { streaming: true }));
    now += 10;
    expect(render(initial + suffix)).toBe(first);
    expect(timers.size).toBe(1);
    flushTrailing();
    expect(container.textContent).toBe(prepareMarkdownForDisplay(stabilizeStreamingMarkdown(initial + suffix), { streaming: true }));
    expect(container.textContent).not.toBe(first);
  });

  test("many code tokens within one interval reuse the built source", () => {
    let text = "```ts\nconst values = [";
    const first = render(text);
    for (let i = 0; i < 30; i++) {
      now += 1;
      text += `${i},`;
      expect(render(text)).toBe(first);
    }
    now += 100;
    expect(render(text + "31,")).not.toBe(first);
  });

  test("replacement, completion and empty content bypass pending output", () => {
    render("```ts\nconst a = 1");
    now += 10;
    const replacement = "```py\nvalue = 2";
    expect(render(replacement)).toBe(prepareMarkdownForDisplay(stabilizeStreamingMarkdown(replacement), { streaming: true }));
    const complete = replacement + "\n```\n\n最终结果";
    expect(render(complete, false)).toBe(prepareMarkdownForDisplay(complete, { streaming: false }));
    expect(timers.size).toBe(0);
    expect(render("", false)).toBe("");
  });

  test("streaming HTML continues to bypass the throttle", () => {
    const first = render("<div>页面");
    now += 10;
    expect(render("<div>页面内容</div>")).not.toBe(first);
  });

  test("short plain text remains immediate and unmount cancels trailing work", () => {
    expect(render("开始")).toBe("开始");
    expect(render("开始回答")).toBe("开始回答");
    render("```js\nconst x = ");
    now += 1;
    render("```js\nconst x = 1;");
    expect(timers.size).toBe(1);
    act(() => root.render(null));
    expect(timers.size).toBe(0);
  });
});

const TABLE = ["| 名称 | 说明 |", "| --- | --- |", "| a | 第一项 |"].join("\n");
const FENCE = ["```ts", "const a = 1;", "```"].join("\n");

describe("shouldDegradeStreamingToPlain", () => {
  test("表格与代码围栏在流式期仍走 Markdown 渲染", () => {
    expect(shouldDegradeStreamingToPlain(TABLE, false)).toBe(false);
    expect(shouldDegradeStreamingToPlain(TABLE, true)).toBe(false);
    expect(shouldDegradeStreamingToPlain(FENCE, false)).toBe(false);
    expect(shouldDegradeStreamingToPlain(FENCE, true)).toBe(false);
  });

  test("中等长度正文不降级", () => {
    expect(shouldDegradeStreamingToPlain("字".repeat(5000), true)).toBe(false);
  });

  test("仅在主线程拥堵且正文极长时降级", () => {
    const huge = "字".repeat(20000);
    expect(shouldDegradeStreamingToPlain(huge, false)).toBe(false);
    expect(shouldDegradeStreamingToPlain(huge, true)).toBe(true);
  });
});

describe("resolveStreamingRebuildMinMs", () => {
  test("拥堵时优先让步", () => {
    expect(resolveStreamingRebuildMinMs(10, true)).toBe(220);
    expect(resolveStreamingRebuildMinMs(100000, true)).toBe(220);
  });

  test("侧栏滚动让路强于拥堵", () => {
    expect(
      resolveStreamingRebuildMinMs(10, { congested: true, scrollRelief: true }),
    ).toBe(360);
    expect(
      resolveStreamingRebuildMinMs(10, { congested: false, scrollRelief: true }),
    ).toBe(360);
  });

  test("空闲时按正文规模放宽", () => {
    expect(resolveStreamingRebuildMinMs(10, false)).toBe(100);
    expect(resolveStreamingRebuildMinMs(5999, false)).toBe(100);
    expect(resolveStreamingRebuildMinMs(6000, false)).toBe(240);
  });
});
