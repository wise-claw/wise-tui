import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";
import { createWorkflowHistoryState, workflowHistoryReducer } from "./workflowHistoryReducer";

const snapA: CanvasSnapshot = {
  nodes: [{ id: "n1", kind: "start", title: "开始", x: 100, y: 100 }],
  edges: [],
};
const snapB: CanvasSnapshot = {
  nodes: [{ id: "n1", kind: "start", title: "开始", x: 250, y: 100 }],
  edges: [],
};
const snapC: CanvasSnapshot = {
  nodes: [
    { id: "n1", kind: "start", title: "开始", x: 250, y: 100 },
    { id: "n2", kind: "end", title: "结束", x: 450, y: 100 },
  ],
  edges: [],
};

describe("workflowHistoryReducer", () => {
  test("ignores identical no-op commits (e.g. click without drag)", () => {
    const s0 = createWorkflowHistoryState(snapA);
    const s1 = workflowHistoryReducer(s0, { type: "commit", snapshot: { ...snapA, nodes: [{ ...snapA.nodes[0] }] }, now: 1000 });
    expect(s1).toBe(s0);
    expect(s1.past).toHaveLength(0);
  });

  test("supports atomic undo and redo without duplicating or losing steps", () => {
    let state = createWorkflowHistoryState(snapA);
    state = workflowHistoryReducer(state, { type: "commit", snapshot: snapB, now: 1000, forceNewStep: true });
    state = workflowHistoryReducer(state, { type: "commit", snapshot: snapC, now: 2000, forceNewStep: true });
    expect(state.past).toHaveLength(2);
    expect(state.present.nodes).toHaveLength(2);

    // Undo C -> B
    state = workflowHistoryReducer(state, { type: "undo" });
    expect(state.present.nodes).toHaveLength(1);
    expect(state.present.nodes[0].x).toBe(250);
    expect(state.past).toHaveLength(1);
    expect(state.future).toHaveLength(1);

    // Undo B -> A
    state = workflowHistoryReducer(state, { type: "undo" });
    expect(state.present.nodes[0].x).toBe(100);
    expect(state.past).toHaveLength(0);
    expect(state.future).toHaveLength(2);

    // Redo A -> B
    state = workflowHistoryReducer(state, { type: "redo" });
    expect(state.present.nodes[0].x).toBe(250);
    expect(state.past).toHaveLength(1);
    expect(state.future).toHaveLength(1);
  });

  test("coalesces rapid property edits on the same topology into one undo step", () => {
    let state = createWorkflowHistoryState(snapA);
    state = workflowHistoryReducer(state, { type: "commit", snapshot: snapB, now: 1000 });
    state = workflowHistoryReducer(state, {
      type: "commit",
      snapshot: { nodes: [{ id: "n1", kind: "start", title: "开始", x: 300, y: 100 }], edges: [] },
      now: 1200,
    });
    expect(state.past).toHaveLength(1);
    expect(state.past[0].nodes[0].x).toBe(100);
    expect(state.present.nodes[0].x).toBe(300);

    // Undo restores directly back to snapA
    state = workflowHistoryReducer(state, { type: "undo" });
    expect(state.present.nodes[0].x).toBe(100);
  });
});
