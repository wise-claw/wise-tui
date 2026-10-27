import { expect, test } from "bun:test";
import type { SessionLinkRecord } from "../types/sessionLink";
import { buildSessionTraceTurns, traceToolInput } from "./sessionTracePresentation";

const make = (id: string, kind: string, extra: Partial<SessionLinkRecord> = {}): SessionLinkRecord => ({ id, timestampMs: 100, kind, layer: "tool", turnIndex: 1, summary: "Bash", observed: true, source: "jsonl", ...extra });

test("groups a tool request, progress and result by call ID without dropping source evidence", () => {
  const records = [make("call", "tool_use", { toolUseId: "c1", toolName: "Bash", payload: { type: "tool_use", input: { command: "git status" } }, status: "running" }), make("progress", "tool_use", { toolUseId: "c1", timestampMs: 110, status: "running" }), make("result", "tool_result", { toolUseId: "c1", timestampMs: 280, detail: "working tree clean", status: "completed" })];
  const turn = buildSessionTraceTurns(records)[0]!;
  expect(turn.nodes).toHaveLength(1);
  expect(turn.toolCount).toBe(1);
  expect(turn.recordCount).toBe(3);
  expect(turn.nodes[0]!.description).toBe("git status");
  expect(turn.nodes[0]!.output).toBe("working tree clean");
  expect(turn.nodes[0]!.durationMs).toBe(180);
  expect(turn.nodes[0]!.status).toBe("completed");
  expect(turn.nodes[0]!.records).toEqual(records);
});

test("does not invent tool duration from folded or estimated message times", () => {
  const records = [make("call", "tool_use", { toolUseId: "c1", timestampEstimated: true }), make("result", "tool_result", { toolUseId: "c1", timestampMs: 200 })];
  expect(buildSessionTraceTurns(records)[0]!.nodes[0]!.durationMs).toBeUndefined();
});

test("reads input from normalized, native, folded and legacy source formats", () => {
  expect(traceToolInput(make("a", "tool_use", { toolUseId: "c1", payload: { message: { content: [{ type: "tool_use", id: "c1", input: { file_path: "a.ts" } }] } } }))).toEqual({ file_path: "a.ts" });
  expect(traceToolInput(make("b", "tool_use", { payload: { payload: { type: "function_call", arguments: '{"cmd":"pwd"}' } } }))).toEqual({ cmd: "pwd" });
  expect(traceToolInput(make("c", "tool_use", { payload: { memory: { type: "tool_use", input: { command: "ls" } }, disk: {} } }))).toEqual({ command: "ls" });
  expect(traceToolInput(make("d", "tool_use", { detail: 'input:\n{"path":"file.txt"}\n\n---\n\noutput:\nok' }))).toEqual({ path: "file.txt" });
});

test("isolates reused tool IDs by turn and preserves standalone runtime and Skill records", () => {
  const records = [make("a", "tool_use", { toolUseId: "shared" }), make("b", "tool_use", { toolUseId: "shared", turnIndex: 2 }), make("runtime", "jsonl_other", { layer: "protocol", turnIndex: 2 }), make("skill", "skill", { layer: "skill", turnIndex: 2, summary: "可用 Skill · pdf" })];
  const turns = buildSessionTraceTurns(records);
  expect(turns).toHaveLength(2);
  expect(turns[1]!.nodes.map(node => node.kind)).toEqual(["tool", "runtime", "context"]);
  expect(turns.reduce((count, turn) => count + turn.recordCount, 0)).toBe(records.length);
});

test("renders explicit tool failures and never counts original result records as extra calls", () => {
  const records = [make("a", "mcp", { layer: "mcp", toolUseId: "m1", toolName: "db:query" }), make("b", "tool_result", { layer: "mcp", toolUseId: "m1", status: "error", detail: "connection refused" })];
  const turn = buildSessionTraceTurns(records)[0]!;
  expect(turn.errorCount).toBe(1);
  expect(turn.toolCount).toBe(1);
  expect(turn.nodes[0]!.title).toBe("db:query");
  expect(turn.nodes[0]!.output).toBe("connection refused");
});
