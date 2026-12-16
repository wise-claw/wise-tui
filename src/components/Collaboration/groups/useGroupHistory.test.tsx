import { afterEach, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { mergeCollabGroupMessages } from "../../../services/collaboration/groups";
import type { CollabGroupHistoryPage, CollabGroupMessage } from "../../../types/collaboration";
(globalThis as any).window = globalThis;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let rows: CollabGroupMessage[] = [];
let pendingA: ((page: CollabGroupHistoryPage) => void) | undefined;
let deferA = false;
const row = (sequence: number, content = `消息 ${sequence}`): CollabGroupMessage => ({ id: `m-${sequence}`, sequence, content, createdAt: sequence, mentions: [], senderAgentId: null });
const api = mock(async (group: string, opts: { after?: number; before?: number; limit?: number } = {}): Promise<CollabGroupHistoryPage> => {
  if (group === "a" && deferA) return new Promise((resolve) => { pendingA = resolve; });
  const source = group === "b" ? [row(900, "群 B 的消息")] : rows;
  const filtered = source.filter((r) => r.sequence > (opts.after ?? 0) && (opts.before == null || r.sequence < opts.before));
  const messages = opts.after ? filtered.slice(0, opts.limit ?? 50) : filtered.slice(-(opts.limit ?? 50));
  const first = messages[0]?.sequence ?? 0; const last = messages[messages.length - 1]?.sequence ?? 0;
  return { messages, oldest: first || null, newest: last || null, hasOlder: first > 0 && source.some((r) => r.sequence < first), hasNewer: last > 0 && source.some((r) => r.sequence > last) };
});
mock.module("../../../services/collaboration", () => ({
  getCollabGroupHistory: api, mergeCollabGroupMessages, formatCollabError: (e: Error) => e.message,
  onCollabChanged: async () => () => {},
}));
const { useGroupHistory } = await import("./useGroupHistory");
let result: ReturnType<typeof useGroupHistory>;
function Harness({ group }: { group: string }) { result = useGroupHistory(group); return null; }
let view: ReactTestRenderer | null = null;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(async () => { await act(async () => { view?.unmount(); await flush(); }); view = null; rows = []; deferA = false; pendingA = undefined; api.mockClear(); });

test("a burst larger than a cursor page is fully received without losing loaded history", async () => {
  rows = Array.from({ length: 200 }, (_, i) => row(i + 1));
  await act(async () => { view = create(createElement(Harness, { group: "a" })); await flush(); });
  expect(result!.messages[0]!.sequence).toBe(151);
  rows = Array.from({ length: 650 }, (_, i) => row(i + 1));
  await act(async () => { await result!.refresh(); });
  expect(result!.messages.map((r) => r.sequence)).toEqual(Array.from({ length: 500 }, (_, i) => i + 151));
  await act(async () => { await result!.loadOlder(); });
  expect(result!.messages.length).toBe(550);
  expect(result!.messages[0]!.sequence).toBe(101);
});

test("a late request from the previous group cannot replace the newly opened chat", async () => {
  deferA = true;
  await act(async () => { view = create(createElement(Harness, { group: "a" })); await flush(); });
  await act(async () => { view!.update(createElement(Harness, { group: "b" })); await flush(); });
  expect(result!.messages[0]!.content).toBe("群 B 的消息");
  await act(async () => { pendingA!({ messages: [row(1, "迟到的群 A 消息")], hasOlder: false, hasNewer: false, oldest: 1, newest: 1 }); await flush(); });
  expect(result!.messages.map((m) => m.content)).toEqual(["群 B 的消息"]);
});

test("重叠页只读一次，空闲刷新保留历史引用，状态变化与清空仍可见", async () => {
  rows = Array.from({ length: 80 }, (_, i) => row(i + 1));
  await act(async () => { view = create(createElement(Harness, { group: "a" })); await flush(); });
  await act(async () => { await result!.loadOlder(); });
  const loaded = result!.messages;
  rows = structuredClone(rows);
  api.mockClear();
  await act(async () => { await result!.refresh(); });
  expect(api).toHaveBeenCalledTimes(1);
  expect(result!.messages).toBe(loaded);
  rows[79] = { ...rows[79]!, runs: [{ state: "running" } as any] };
  await act(async () => { await result!.refresh(); });
  expect(result!.messages[79]!.runs?.[0]?.state).toBe("running");
  rows[79] = { ...rows[79]!, runs: [{ state: "succeeded" } as any] };
  rows.push(row(81));
  await act(async () => { await result!.refresh(); });
  expect(result!.messages[79]!.runs?.[0]?.state).toBe("succeeded");
  expect(result!.messages).toHaveLength(81);
  expect(api).toHaveBeenCalledTimes(3);
  rows = [];
  await act(async () => { await result!.refresh(); });
  expect(result!.messages).toEqual([]);
  expect(result!.hasOlder).toBe(false);
});

test("清空消息后在途的历史页不能恢复旧内容", async () => {
  rows = [row(1)];
  await act(async () => { view = create(createElement(Harness, { group: "a" })); await flush(); });
  deferA = true;
  await act(async () => {
    const request = result!.refresh();
    result!.clear();
    pendingA!({ messages: [row(1)], hasOlder: false, hasNewer: false, oldest: 1, newest: 1 });
    await request;
  });
  expect(result!.messages).toEqual([]);
  expect(result!.loading).toBe(false);
});
