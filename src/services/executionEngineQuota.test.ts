import { expect, test } from "bun:test";
import { parseEngineQuota } from "./executionEngineQuota";

test("读取 Codex bucket 并按窗口长度匹配剩余额度", () => {
  const result = parseEngineQuota({ rateLimitsByLimitId: { other: { primary: { usedPercent: 99, windowDurationMins: 300 } }, codex: {
    secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1000 },
    primary: { usedPercent: 75, windowDurationMins: 10080 },
  } } }, 123);
  expect(result.fiveHour).toEqual({ remaining: 80, resetsAt: 1000000 });
  expect(result.weekly?.remaining).toBe(25);
  expect(result.updatedAt).toBe(123);
});
test("未知、空值和非五小时窗口不伪造可用额度", () => {
  expect(parseEngineQuota(null).fiveHour).toBeNull();
  expect(parseEngineQuota({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 60 } } }).fiveHour).toBeNull();
  expect(parseEngineQuota({ rateLimits: { primary: { usedPercent: NaN, windowDurationMins: 300 } } }).fiveHour).toBeNull();
});
test("兼容旧单 bucket 并钳制百分比范围", () => {
  expect(parseEngineQuota({ rateLimits: { primary: { usedPercent: 120, windowDurationMins: 300 } } }).fiveHour?.remaining).toBe(0);
  expect(parseEngineQuota({ rateLimits: { primary: { usedPercent: -10, windowDurationMins: 300 } } }).fiveHour?.remaining).toBe(100);
});
