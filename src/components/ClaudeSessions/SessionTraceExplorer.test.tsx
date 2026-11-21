import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionTraceExplorer } from "./SessionTraceExplorer";
import type { SessionLinkRecord } from "../../types/sessionLink";

const keys = ["window", "document", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT", "IntersectionObserver"] as const;
const saved: Record<string, unknown> = {};
let root: Root, host: HTMLElement;
let observations: Array<(entries: Array<{ isIntersecting: boolean }>) => void>;
beforeEach(() => {
  const dom = new Window({ url: "http://localhost" });
  for (const key of keys) { saved[key] = (globalThis as Record<string, unknown>)[key]; (globalThis as Record<string, unknown>)[key] = key === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom as unknown as Record<string, unknown>)[key]; }
  observations = [];
  (globalThis as Record<string, unknown>).IntersectionObserver = class {
    constructor(callback: typeof observations[number]) { observations.push(callback); }
    observe() {} disconnect() {}
  };
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); for (const key of keys) (globalThis as Record<string, unknown>)[key] = saved[key]; });
function records(count: number): SessionLinkRecord[] {
  return Array.from({ length: count }, (_, i) => [
    { id: `call-${i}`, timestampMs: i + 100, turnIndex: 1, layer: "tool" as const, kind: "tool_use", summary: "Bash", toolUseId: `c${i}`, toolName: "Bash", payload: { type: "tool_use", input: { command: i === 99 ? "unique-target" : `command-${i}` } }, detail: `input:\n{"command":"${i === 99 ? "unique-target" : `command-${i}`}"}`, observed: true, source: "jsonl" as const },
    { id: `result-${i}`, timestampMs: i + 100.5, turnIndex: 1, layer: "tool" as const, kind: "tool_result", summary: "result", toolUseId: `c${i}`, detail: `output-${i}`, status: "completed", observed: true, source: "jsonl" as const },
  ]).flat();
}
function click(selector: string, label?: string) {
  const button = [...host.querySelectorAll<HTMLElement>(selector)].find(element => !label || element.textContent?.includes(label));
  expect(button).toBeDefined(); act(() => button!.click());
}

test("batches large timelines and appends the next batch when scroll sentinel is visible", async () => {
  await act(async () => root.render(<SessionTraceExplorer records={records(135)} />));
  expect(host.querySelectorAll(".trace-step")).toHaveLength(50);
  expect(host.textContent).toContain("显示 50 / 135 个节点");
  act(() => observations[observations.length - 1]!([{ isIntersecting: true }]));
  expect(host.querySelectorAll(".trace-step")).toHaveLength(100);
  click(".trace-load-more button");
  expect(host.querySelectorAll(".trace-step")).toHaveLength(135);
  expect(host.querySelector(".trace-load-more")).toBeNull();
});

test("clicking a tool shows complete input, output and both original source records", async () => {
  await act(async () => root.render(<SessionTraceExplorer records={records(2)} />));
  click('[data-trace-kind="tool"]');
  const inspector = host.querySelector(".trace-inspector")!;
  expect(inspector.textContent).toContain("输入参数");
  expect(inspector.textContent).toContain("command-0");
  expect(inspector.textContent).toContain("output-0");
  click(".trace-detail-tabs button", "来源记录");
  expect(host.querySelectorAll(".trace-source-list button")).toHaveLength(2);
  click(".trace-source-list button");
  expect(host.textContent).toContain("结构化原始载荷");
});

test("search finds nodes beyond the current batch without dropping their result association", async () => {
  await act(async () => root.render(<SessionTraceExplorer records={records(135)} searchText="unique-target" />));
  expect(host.querySelectorAll(".trace-step")).toHaveLength(1);
  expect(host.querySelector(".trace-inspector")?.textContent).toContain("output-99");
});

test("runtime records stay available through the protocol stage instead of flooding the execution view", async () => {
  const data = [...records(1), { id: "raw", timestampMs: 500, turnIndex: 1, layer: "protocol" as const, kind: "jsonl_other", summary: "custom protocol", detail: "full protocol data", observed: true, source: "jsonl" as const }];
  await act(async () => root.render(<SessionTraceExplorer records={data} />));
  expect(host.querySelectorAll(".trace-step")).toHaveLength(1);
  click(".trace-stage-tabs button", "运行时协议");
  expect(host.querySelectorAll(".trace-step")).toHaveLength(1);
  expect(host.querySelector(".trace-inspector")?.textContent).toContain("full protocol data");
});

test("switching turns resets batching and displays the selected turn", async () => {
  const data = [...records(1), ...records(135).map(record => ({ ...record, id: `later-${record.id}`, turnIndex: 2 }))];
  await act(async () => root.render(<SessionTraceExplorer records={data} />));
  expect(host.textContent).toContain("第 2 轮 · 执行过程");
  expect(host.querySelectorAll(".trace-step")).toHaveLength(50);
  click(".trace-turn", "第 01 轮");
  expect(host.textContent).toContain("第 1 轮 · 执行过程");
  expect(host.querySelectorAll(".trace-step")).toHaveLength(1);
});

test("model input mode clears old stage and exception filters", async () => {
  const data = [...records(1), { id: "input", timestampMs: 90, turnIndex: 1, layer: "model_input" as const, kind: "model_input", summary: "known input", payload: { userInput: "known input" }, observed: false, source: "memory" as const, inputScope: "visible_context" as const }];
  await act(async () => root.render(<SessionTraceExplorer records={data} />));
  click(".trace-stage-tabs button", "工具与集成");
  click(".trace-errors-filter input");
  await act(async () => root.render(<SessionTraceExplorer records={data} modelInputOnly />));
  expect(host.querySelectorAll(".trace-step")).toHaveLength(1);
  expect(host.querySelector(".trace-inspector")?.textContent).toContain("不代表提供商收到的完整模型请求");
  expect((host.querySelector(".trace-errors-filter input") as HTMLInputElement).checked).toBe(false);
});

test("renders encoded prompt markdown and lazily expands schemas while retaining raw source", async () => {
  const payload = { instructions: JSON.stringify({ text: "## 执行要求\n\n- 保留工具\n- 检查结果" }), tools: [{ name: "lookup", description: "搜索文档", input_schema: { type: "object" } }] };
  const raw = JSON.stringify({ type: "request", original: payload });
  const data: SessionLinkRecord[] = [{ id: "formatted-input", timestampMs: 100, turnIndex: 1, layer: "model_input", kind: "model_input", summary: "模型输入", payload, rawJsonlLine: raw, inputScope: "model_request", observed: true, source: "jsonl" }];
  await act(async () => root.render(<SessionTraceExplorer records={data} />));
  expect(host.querySelector(".trace-inspector .trace-content__prose h2")?.textContent).toBe("执行要求");
  expect(host.querySelectorAll(".trace-inspector .trace-content__prose li")).toHaveLength(2);
  const summary = host.querySelector<HTMLElement>(".trace-json-array__item summary")!;
  await act(async () => { summary.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.querySelector(".trace-json-array__item")?.textContent).toContain("搜索文档");
  click(".trace-detail-tabs button", "原始数据");
  expect(host.querySelector(".trace-inspector pre")?.textContent).toBe(JSON.stringify(JSON.parse(raw), null, 2));
  click(".trace-raw-toolbar__modes button", "原文");
  expect(host.querySelector(".trace-inspector pre")?.textContent).toBe(raw);
});
