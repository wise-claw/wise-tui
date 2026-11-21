import { describe, expect, test } from "bun:test";
import type { SessionLinkRecord } from "../types/sessionLink";
import {
  buildExecutionTraceModel,
  computeSwimlaneLayout,
  filterExecutionTraceItems,
} from "./executionTraceTimeline";

function sampleRecords(): SessionLinkRecord[] {
  return [
    {
      id: "ctx-1",
      timestampMs: 1000,
      turnIndex: 1,
      layer: "model_input",
      kind: "model_input",
      summary: "当前运行时上下文",
      payload: { model: "deepseek-v4", messages: [{ role: "user", content: "hi" }], tools: [{ name: "bash" }] },
      observed: true,
      source: "jsonl",
    },
    {
      id: "usr-1",
      timestampMs: 1010,
      turnIndex: 1,
      layer: "input",
      kind: "user_input",
      summary: "先执行 bash 确认输出",
      detail: "先执行 bash 确认输出，然后并行读取两个导航文件。",
      observed: true,
      source: "jsonl",
    },
    {
      id: "asst-1",
      timestampMs: 1200,
      turnIndex: 1,
      layer: "protocol",
      kind: "assistant_text",
      summary: "先执行 bash",
      detail: "先执行 bash 确认输出，然后并行读取两个导航文件。",
      observed: true,
      source: "jsonl",
    },
    {
      id: "tool-1-call",
      timestampMs: 1300,
      turnIndex: 1,
      layer: "tool",
      kind: "tool_use",
      toolUseId: "t1",
      toolName: "bash",
      summary: "bash",
      payload: { type: "tool_use", id: "t1", name: "bash", input: { command: "echo NAVIGATION_OK" } },
      observed: true,
      source: "jsonl",
    },
    {
      id: "tool-1-res",
      timestampMs: 1650,
      turnIndex: 1,
      layer: "tool",
      kind: "tool_result",
      toolUseId: "t1",
      summary: "tool_result",
      detail: "NAVIGATION_OK",
      status: "completed",
      observed: true,
      source: "jsonl",
    },
    {
      id: "tool-2-call",
      timestampMs: 1700,
      turnIndex: 1,
      layer: "tool",
      kind: "tool_use",
      toolUseId: "t2",
      toolName: "read",
      summary: "read",
      payload: { type: "tool_use", id: "t2", name: "read", input: { file_path: "nav-a.md" } },
      observed: true,
      source: "jsonl",
    },
    {
      id: "tool-2-res",
      timestampMs: 1740,
      turnIndex: 1,
      layer: "tool",
      kind: "tool_result",
      toolUseId: "t2",
      summary: "tool_result",
      detail: "alpha nav",
      status: "completed",
      observed: true,
      source: "jsonl",
    },
    {
      id: "usr-2",
      timestampMs: 3000,
      turnIndex: 2,
      layer: "input",
      kind: "user_input",
      summary: "用 Markdown 回复",
      detail: "用 Markdown 回复：二级标题 Navigation Summary",
      observed: true,
      source: "jsonl",
    },
    {
      id: "asst-2",
      timestampMs: 3500,
      turnIndex: 2,
      layer: "protocol",
      kind: "assistant_text",
      summary: "汇总",
      detail: "汇总：alpha nav 以及 bash 输出的 NAVIGATION_OK",
      observed: true,
      source: "jsonl",
    },
  ];
}

describe("executionTraceTimeline", () => {
  test("builds 3-lane trace items with compact tool args and arrow results", () => {
    const model = buildExecutionTraceModel(sampleRecords());
    expect(model.turnCount).toBe(2);
    expect(model.toolCount).toBe(2);
    expect(model.items.map((item) => item.badgeKind)).toEqual([
      "context",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
      "assistant",
    ]);

    const bashItem = model.items.find((item) => item.toolName === "bash")!;
    expect(bashItem.lane).toBe("tool");
    expect(bashItem.argsPreview).toContain("echo NAVIGATION_OK");
    expect(bashItem.resultPreview).toBe("NAVIGATION_OK");
    expect(bashItem.durationMs).toBe(350);

    const turn2User = model.items.find((item) => item.turnIndex === 2 && item.badgeKind === "user")!;
    expect(turn2User.isFirstInTurn).toBe(true);
  });

  test("computes bounded swimlane block coordinates for duration, turn, and call modes", () => {
    const model = buildExecutionTraceModel(sampleRecords());
    for (const mode of ["duration", "turn", "call"] as const) {
      const { blocks, turnMarkers } = computeSwimlaneLayout(model, mode);
      expect(blocks).toHaveLength(model.items.length);
      expect(turnMarkers).toHaveLength(2);
      for (const b of blocks) {
        expect(b.leftPct).toBeGreaterThanOrEqual(0);
        expect(b.widthPct).toBeGreaterThan(0);
        expect(b.leftPct + b.widthPct).toBeLessThanOrEqual(100.01);
      }
    }
  });

  test("filters by search query and lane", () => {
    const model = buildExecutionTraceModel(sampleRecords());
    const navHits = filterExecutionTraceItems(model.items, { query: "nav-a.md" });
    expect(navHits).toHaveLength(1);
    expect(navHits[0]?.toolName).toBe("read");

    const toolOnly = filterExecutionTraceItems(model.items, { query: "", laneFilter: "tool" });
    expect(toolOnly).toHaveLength(2);
  });
});
