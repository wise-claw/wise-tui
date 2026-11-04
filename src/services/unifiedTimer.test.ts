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
