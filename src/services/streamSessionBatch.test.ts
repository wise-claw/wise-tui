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
