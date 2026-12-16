import { expect, test } from "bun:test";
import { applyStreamSessionBatch, type StreamSessionUpdate } from "./streamSessionBatch";
import type { ClaudeSession } from "../types";

function session(id: string, alias = `real-${id}`): ClaudeSession {
  return { id, claudeSessionId: alias, repositoryPath: `/repo/${id}`, repositoryName: id,
    model: "", status: "running", createdAt: 0, pendingPrompt: "", messages: [] };
}
const append = (tid: string, text: string): StreamSessionUpdate => ({ tid,
  apply: (s) => ({ ...s, pendingPrompt: s.pendingPrompt + text }),
});

test("30 会话交错事件与逐事件 map 等价，保留未改变会话引用", () => {
  const sessions = Array.from({ length: 31 }, (_, i) => session(String(i)));
  const updates = Array.from({ length: 3000 }, (_, i) => append(
    i % 2 ? String(i % 30) : `real-${i % 30}`, `${i},`,
  ));
  const expected = updates.reduce((all, update) => all.map((s) =>
    s.id === update.tid || s.claudeSessionId === update.tid ? update.apply(s) : s,
  ), sessions);
  const actual = applyStreamSessionBatch(sessions, updates);
  expect(actual).toEqual(expected);
  expect(actual[30]).toBe(sessions[30]);
  expect(sessions.every((s) => s.pendingPrompt === "")).toBe(true);
});

test("别名变更、id/别名碰撞和重复 id 按原列表顺序更新", () => {
  const sessions = [session("a", "shared"), session("shared"), session("a")];
  const seen: string[] = [];
  const updates: StreamSessionUpdate[] = [
    { tid: "a", apply: (s) => ({ ...s, claudeSessionId: "new" }) },
    { tid: "shared", apply: (s) => { seen.push(s.id); return { ...s, model: "old" }; } },
    { tid: "new", apply: (s) => { seen.push(s.id); return { ...s, model: "new" }; } },
  ];
  const actual = applyStreamSessionBatch(sessions, updates);
  expect(seen).toEqual(["shared", "a", "a"]);
  expect(actual.map((s) => s.model)).toEqual(["new", "old", "new"]);
});

test("无匹配及无变化批次保留原数组", () => {
  const sessions = [session("a")];
  expect(applyStreamSessionBatch(sessions, [])).toBe(sessions);
  expect(applyStreamSessionBatch(sessions, [append("missing", "x")])).toBe(sessions);
  expect(applyStreamSessionBatch(sessions, [{ tid: "a", apply: (s) => s }])).toBe(sessions);
});

test("连续帧复用上一帧索引，跨帧别名变更与逐事件 map 等价", () => {
  const first = Array.from({ length: 12 }, (_, i) => session(String(i)));
  const frame1 = Array.from({ length: 40 }, (_, i) => append(String(i % 12), `f1-${i},`));
  const frame2: StreamSessionUpdate[] = [
    { tid: "real-3", apply: (s) => ({ ...s, claudeSessionId: "renamed" }) },
    ...Array.from({ length: 40 }, (_, i) => append(i % 2 ? "renamed" : String(i % 12), `f2-${i},`)),
  ];
  const after1 = applyStreamSessionBatch(first, frame1);
  const actual = applyStreamSessionBatch(after1, frame2);
  const expected = frame2.reduce((all, update) => all.map((s) =>
    s.id === update.tid || s.claudeSessionId === update.tid ? update.apply(s) : s,
  ), after1);
  expect(actual).toEqual(expected);
});

test("不同数组交替传入时索引缓存不串扰", () => {
  const a = [session("a")];
  const b = [session("b")];
  expect(applyStreamSessionBatch(a, [append("a", "1")])[0]!.pendingPrompt).toBe("1");
  expect(applyStreamSessionBatch(b, [append("b", "2")])[0]!.pendingPrompt).toBe("2");
  expect(applyStreamSessionBatch(a, [append("a", "1")])[0]!.pendingPrompt).toBe("1");
});

test("精确 session.id 命中时不串写把该 id 记在 claudeSessionId 上的其它会话", () => {
  const sessions = [session("tab-A", "tab-B"), session("tab-B", "uuid-B")];
  const actual = applyStreamSessionBatch(sessions, [append("tab-B", "only-B")]);
  expect(actual[0]!.pendingPrompt).toBe("");
  expect(actual[1]!.pendingPrompt).toBe("only-B");
  expect(actual[0]).toBe(sessions[0]);
});

test("别名迁移插入已有匹配集后仍按标签顺序派发，事件中移除别名不漏项", () => {
  const input = [session("a"), session("b", "shared"), session("c", "shared")];
  const seen: string[] = [];
  const output = applyStreamSessionBatch(input, [
    { tid: "a", apply: (s) => ({ ...s, claudeSessionId: "shared" }) },
    { tid: "shared", apply: (s) => {
      seen.push(s.id);
      return { ...s, claudeSessionId: "new" };
    } },
    append("shared", "wrong"),
    append("new", "right"),
  ]);
  expect(seen).toEqual(["a", "b", "c"]);
  expect(output.map((s) => s.pendingPrompt)).toEqual(["right", "right", "right"]);
});

test("更新中断后重放原快照仍使用原别名", () => {
  const input = applyStreamSessionBatch([session("a")], [append("a", "first")]);
  expect(() => applyStreamSessionBatch(input, [
    { tid: "real-a", apply: (s) => ({ ...s, claudeSessionId: "new" }) },
    { tid: "new", apply: () => { throw new Error("interrupted"); } },
  ])).toThrow("interrupted");
  expect(applyStreamSessionBatch(input, [append("real-a", "!")])[0]!.pendingPrompt).toBe("first!");
});
