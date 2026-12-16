import { expect, test } from "bun:test";
import { cancelUnifiedTimer, scheduleUnifiedTimer } from "./unifiedTimer";

test("统一时钟支持独立截止时间、取消和重复任务", async () => {
  const calls: string[] = [];
  const cancelled = scheduleUnifiedTimer(() => calls.push("cancelled"), 5);
  cancelUnifiedTimer(cancelled);
  scheduleUnifiedTimer(() => calls.push("once"), 5);
  const repeating = scheduleUnifiedTimer(() => calls.push("repeat"), 8, true);
  await new Promise(resolve => setTimeout(resolve, 40));
  cancelUnifiedTimer(repeating);
  expect(calls.filter(value => value === "once")).toHaveLength(1);
  expect(calls).not.toContain("cancelled");
  expect(calls.filter(value => value === "repeat").length).toBeGreaterThan(0);
  const length = calls.length;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(calls).toHaveLength(length);
});

test("回调可取消同批任务并排入下一拍，提前的截止时间会唤醒时钟", async () => {
  const calls: string[] = [];
  const later = scheduleUnifiedTimer(() => calls.push("later"), 500);
  const first = scheduleUnifiedTimer(() => {
    calls.push("first");
    cancelUnifiedTimer(first);
    cancelUnifiedTimer(sibling);
    scheduleUnifiedTimer(() => calls.push("nested"), 1);
  }, 2, true);
  const sibling = scheduleUnifiedTimer(() => calls.push("sibling"), 2);
  await new Promise(resolve => setTimeout(resolve, 50));
  cancelUnifiedTimer(later);
  expect(calls).toEqual(["first", "nested"]);
});
