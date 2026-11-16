import { describe, expect, test } from "bun:test";
import { nextStreamingText } from "./useSmoothStreamingText";

describe("smooth streaming text", () => {
  test("reveals burst incrementally and catches up exactly", () => {
    const target = "已有内容" + "新文本".repeat(80);
    let current = "已有内容";
    const first = nextStreamingText(current, target);
    expect(first.length).toBeGreaterThan(current.length);
    expect(first.length).toBeLessThan(target.length);
    for (let i = 0; i < 100 && current !== target; i++) current = nextStreamingText(current, target);
    expect(current).toBe(target);
  });
  test("never splits emoji and immediately handles replacement", () => {
    expect(nextStreamingText("a", "a字😀尾")).toBe("a字😀");
    expect(nextStreamingText("旧内容", "新内容")).toBe("新内容");
    expect(nextStreamingText("已完成", "已完成")).toBe("已完成");
  });
  test("paces large bursts as typewriter and drains small backlog fast", () => {
    const big = "x".repeat(3000);
    const step = nextStreamingText("", big).length;
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThanOrEqual(Math.ceil(3000 / 72) + 1);
    expect(nextStreamingText("x".repeat(2990), big)).toBe("x".repeat(2992));
  });
});
