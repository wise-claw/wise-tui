import { describe, expect, test } from "bun:test";
import { computeClampedHorizontalWindowFrame } from "./mainWindowLayout";

describe("computeClampedHorizontalWindowFrame", () => {
  test("keeps x unchanged when expanding with enough space on the right", () => {
    const result = computeClampedHorizontalWindowFrame({
      currentX: 100,
      currentInnerWidth: 800,
      currentOuterWidth: 800,
      targetInnerWidth: 1120,
      minInnerWidth: 320,
      workAreaLeft: 0,
      workAreaWidth: 1512,
    });

    expect(result).toEqual({
      nextX: 100,
      nextInnerWidth: 1120,
      actualWidthDelta: 320,
      actualXShift: 0,
    });
  });

  test("shifts window left when expanding near the right edge so it never overflows the screen", () => {
    const result = computeClampedHorizontalWindowFrame({
      currentX: 560,
      currentInnerWidth: 900,
      currentOuterWidth: 900,
      targetInnerWidth: 1220,
      minInnerWidth: 320,
      workAreaLeft: 0,
      workAreaWidth: 1512,
    });

    expect(result).toEqual({
      nextX: 292,
      nextInnerWidth: 1220,
      actualWidthDelta: 320,
      actualXShift: -268,
    });
    expect(result.nextX + result.nextInnerWidth).toBeLessThanOrEqual(1512);
  });

  test("clamps width to workArea width and aligns to workAreaLeft when target exceeds screen width", () => {
    const result = computeClampedHorizontalWindowFrame({
      currentX: 440,
      currentInnerWidth: 1000,
      currentOuterWidth: 1000,
      targetInnerWidth: 1600,
      minInnerWidth: 320,
      workAreaLeft: 0,
      workAreaWidth: 1440,
    });

    expect(result).toEqual({
      nextX: 0,
      nextInnerWidth: 1440,
      actualWidthDelta: 440,
      actualXShift: -440,
    });
  });

  test("restores original x and width on close using preferredXShift", () => {
    const expanded = computeClampedHorizontalWindowFrame({
      currentX: 560,
      currentInnerWidth: 900,
      currentOuterWidth: 900,
      targetInnerWidth: 1220,
      minInnerWidth: 320,
      workAreaLeft: 0,
      workAreaWidth: 1512,
    });

    const restored = computeClampedHorizontalWindowFrame({
      currentX: expanded.nextX,
      currentInnerWidth: expanded.nextInnerWidth,
      currentOuterWidth: expanded.nextInnerWidth,
      targetInnerWidth: expanded.nextInnerWidth - expanded.actualWidthDelta,
      minInnerWidth: 320,
      workAreaLeft: 0,
      workAreaWidth: 1512,
      preferredXShift: -expanded.actualXShift,
    });

    expect(restored).toEqual({
      nextX: 560,
      nextInnerWidth: 900,
      actualWidthDelta: -320,
      actualXShift: 268,
    });
  });

  test("respects non-zero window frame width and secondary monitor coordinates", () => {
    const result = computeClampedHorizontalWindowFrame({
      currentX: -600,
      currentInnerWidth: 500,
      currentOuterWidth: 516,
      targetInnerWidth: 800,
      minInnerWidth: 320,
      workAreaLeft: -1920,
      workAreaWidth: 1920,
    });

    // workAreaRight = 0, nextOuterWidth = 816 => nextX = -816
    expect(result).toEqual({
      nextX: -816,
      nextInnerWidth: 800,
      actualWidthDelta: 300,
      actualXShift: -216,
    });
    expect(result.nextX + result.nextInnerWidth + 16).toBeLessThanOrEqual(0);
  });
});
