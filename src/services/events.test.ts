import { afterAll, expect, mock, test } from "bun:test";

type EventHandler = (event: { payload: unknown }) => void;
const active = new Map<number, EventHandler>();
const pending: { handler: EventHandler; resolve: (unlisten: () => void) => void }[] = [];
let nextId = 1;
let deferListen = false;

function register(handler: EventHandler, resolve: (unlisten: () => void) => void) {
  const id = nextId++;
  active.set(id, handler);
  resolve(() => {
    active.delete(id);
  });
}

mock.module("@tauri-apps/api/event", () => ({
  listen: (_event: string, handler: EventHandler) =>
    new Promise<() => void>((resolve) => {
      if (deferListen) pending.push({ handler, resolve });
      else register(handler, resolve);
    }),
}));

const { subscribeTerminalOutput } = await import("./events");

function flushPending() {
  for (const entry of pending.splice(0)) {
    register(entry.handler, entry.resolve);
  }
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterAll(() => {
  deferListen = false;
  pending.length = 0;
  active.clear();
});

test("订阅落地后退订会释放底层监听", async () => {
  const seen: unknown[] = [];
  const unsubscribe = subscribeTerminalOutput((event) => seen.push(event));
  await settle();
  expect(active.size).toBe(1);
  unsubscribe();
  await settle();
  expect(active.size).toBe(0);
});

test("listen 未落地就退订并立刻重订阅，不会留下重复监听", async () => {
  // 旧 bug：第一次 listen 迟到 resolve 后覆盖 unlisten 句柄，底层留下两个监听，
  // 同一段 PTY 输出被派发两遍（xterm 下表现为重影与重复的查询应答）。
  deferListen = true;
  const seen: unknown[] = [];
  const first = subscribeTerminalOutput((event) => seen.push(event));
  first();
  const second = subscribeTerminalOutput((event) => seen.push(event));
  expect(pending.length).toBe(2);

  flushPending();
  await settle();
  expect(active.size).toBe(1);

  for (const handler of active.values()) handler({ payload: { data: "x" } });
  expect(seen.length).toBe(1);

  second();
  await settle();
  expect(active.size).toBe(0);
  deferListen = false;
});

test("退订后没有新订阅时，迟到的 listen 也要被释放", async () => {
  deferListen = true;
  const unsubscribe = subscribeTerminalOutput(() => {});
  unsubscribe();
  flushPending();
  await settle();
  expect(active.size).toBe(0);
  deferListen = false;
});