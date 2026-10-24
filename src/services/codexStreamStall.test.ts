import { expect, test } from "bun:test";
import { confirmCodexStreamStall } from "./codexStreamStall";

test("30 个宿主活跃轮次即使无正文也不被前端判失败", async () => {
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    confirmCodexStreamStall(`session-${i}`, () => true, async () => "running")));
  expect(results.every((result) => result === "retry")).toBe(true);
});

test("宿主无活跃轮次才允许报告无输出错误", async () => {
  for (const status of ["disconnected", "ready", "resident"]) {
    expect(await confirmCodexStreamStall("session", () => true, async () => status)).toBe("error");
  }
  expect(await confirmCodexStreamStall("session", () => true, async () => "unknown")).toBe("retry");
  expect(await confirmCodexStreamStall("session", () => true, async () => { throw Error("IPC busy"); })).toBe("retry");
});

test("慢查询期间收到输出、取消或新一轮后，旧检查不能重设状态或定时器", async () => {
  let current = true;
  let resolve!: (value: string) => void;
  const pending = confirmCodexStreamStall("session", () => current,
    () => new Promise<string>((done) => { resolve = done; }));
  current = false;
  resolve("disconnected");
  expect(await pending).toBe("stale");
  let called = false;
  expect(await confirmCodexStreamStall("session", () => false, async () => { called = true; return "running"; })).toBe("stale");
  expect(called).toBe(false);
});
