import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot } from "../components/workflowGraph/workflowX6CanvasShared";
import { autoLayoutCanvasSnapshot } from "./workflowAutoLayout";

describe("workflowAutoLayout", () => {
  test("arranges linear and branching graph left-to-right without overlap", () => {
    const snapshot: CanvasSnapshot = {
      nodes: [
        { id: "start", kind: "start", title: "开始", x: 500, y: 500 },
        { id: "branch", kind: "material", materialKey: "branch", title: "分支", x: 10, y: 10 },
        { id: "a1", kind: "material", materialKey: "employee", title: "通道A", x: 10, y: 10 },
        { id: "a2", kind: "material", materialKey: "employee", title: "通道B", x: 10, y: 10 },
        { id: "end", kind: "end", title: "结束", x: 10, y: 10 },
        { id: "note-1", kind: "material", materialKey: "note", title: "备注", noteText: "说明", x: 0, y: 0 },
      ],
      edges: [
        { id: "e1", source: "start", target: "branch" },
        { id: "e2", source: "branch", target: "a1", sourcePort: "if" },
        { id: "e3", source: "branch", target: "a2", sourcePort: "else" },
        { id: "e4", source: "a1", target: "end" },
        { id: "e5", source: "a2", target: "end" },
      ],
    };

    const laidOut = autoLayoutCanvasSnapshot(snapshot, { direction: "LR" });
    const byId = Object.fromEntries(laidOut.nodes.map((n) => [n.id, n]));

    expect(byId.start.x).toBeLessThan(byId.branch.x);
    expect(byId.branch.x).toBeLessThan(byId.a1.x);
    expect(byId.a1.x).toBe(byId.a2.x);
    expect(byId.a1.y).not.toBe(byId.a2.y);
    expect(byId.a1.x).toBeLessThan(byId.end.x);
    // Sticky note is positioned neatly below flow nodes
    expect(byId["note-1"].y).toBeGreaterThan(Math.max(byId.a1.y, byId.a2.y));
  });

  test("handles cycles and loop-back edges safely in TB mode", () => {
    const snapshot: CanvasSnapshot = {
      nodes: [
        { id: "start", kind: "start", title: "开始", x: 0, y: 0 },
        { id: "loop", kind: "loop", title: "循环", x: 0, y: 0 },
        { id: "body", kind: "material", materialKey: "employee", title: "循环体", x: 0, y: 0 },
        { id: "end", kind: "end", title: "结束", x: 0, y: 0 },
      ],
      edges: [
        { id: "e1", source: "start", target: "loop" },
        { id: "e2", source: "loop", target: "body", sourcePort: "loop-body" },
        { id: "e3", source: "body", target: "loop", sourcePort: "top", targetPort: "loop-back-in" },
        { id: "e4", source: "loop", target: "end", sourcePort: "loop-next" },
      ],
    };

    const laidOut = autoLayoutCanvasSnapshot(snapshot, { direction: "TB" });
    const byId = Object.fromEntries(laidOut.nodes.map((n) => [n.id, n]));
    expect(byId.start.y).toBeLessThan(byId.loop.y);
    expect(byId.loop.y).toBeLessThan(byId.body.y);
    expect(byId.body.y).toBeLessThan(byId.end.y);
  });
});
