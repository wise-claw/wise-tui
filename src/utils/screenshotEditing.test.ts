import { describe, expect, test } from "bun:test";
import { assertScreenshotSize, findScreenshotOverlap, screenshotAnnotationPath, screenshotPoint, type ScreenshotAnnotation } from "./screenshotEditing";

function frame(offset: number, width = 96, height = 100, delta = 0) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const seed = Math.imul((offset + y + 1) * 241 + x, 2654435761) >>> 0;
      for (let c = 0; c < 3; c++) data[index + c] = Math.min(255, (seed >>> (c * 8)) % 240 + delta);
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

describe("screenshot geometry", () => {
  test("maps CSS coordinates to native Retina pixels and clamps out-of-bounds dragging", () => {
    const bounds = { left: 30, top: 50, width: 400, height: 200 };
    expect(screenshotPoint({ x: 230, y: 150 }, bounds, { width: 1200, height: 600 })).toEqual({ x: 600, y: 300 });
    expect(screenshotPoint({ x: -10, y: 900 }, bounds, { width: 1200, height: 600 })).toEqual({ x: 0, y: 600 });
  });
  test("rectangle supports reverse dragging", () => {
    expect(screenshotAnnotationPath({ kind: "rectangle", start: { x: 90, y: 70 }, end: { x: 10, y: 20 }, color: "red", width: 4 })).toBe("M 90 70 H 10 V 20 H 90 Z");
  });
  test("arrow preview and export share an arrowhead at the release point", () => {
    const mark: ScreenshotAnnotation = { kind: "arrow", start: { x: 10, y: 20 }, end: { x: 110, y: 20 }, color: "red", width: 4 };
    const path = screenshotAnnotationPath(mark);
    expect(path).toStartWith("M 10 20 L 110 20 M ");
    expect(path).toContain("L 110 20 L ");
    expect(path).not.toContain("NaN");
  });
  test("guards canvas limits before allocating the stitched image", () => {
    expect(() => assertScreenshotSize(1200, 12000)).not.toThrow();
    expect(() => assertScreenshotSize(2000, 30000)).toThrow("尺寸上限");
    expect(() => assertScreenshotSize(10, 30001)).toThrow("尺寸上限");
    expect(() => assertScreenshotSize(0, 500)).toThrow();
  });
});

describe("scrolling screenshot overlap", () => {
  test("finds the exact overlap and tolerates small rendering differences", () => {
    expect(findScreenshotOverlap(frame(0), frame(37))).toBe(63);
    expect(findScreenshotOverlap(frame(0), frame(37, 96, 100, 2))).toBe(63);
  });
  test("does not confuse unchanged frames with new content", () => {
    expect(() => findScreenshotOverlap(frame(0), frame(0))).toThrow("没有向下滚动");
  });
  test("rejects unrelated frames, upward scrolling and mismatched regions", () => {
    expect(() => findScreenshotOverlap(frame(0), frame(250))).toThrow("未找到可靠");
    expect(() => findScreenshotOverlap(frame(50), frame(0))).toThrow("未找到可靠");
    expect(() => findScreenshotOverlap(frame(0), frame(37, 97))).toThrow("选区尺寸不一致");
  });
  test("rejects flat white and colored regions instead of trimming content", () => {
    const white = frame(0); white.data.fill(255);
    expect(() => findScreenshotOverlap(white, white)).toThrow("未找到可靠");
    for (let i = 0; i < white.data.length; i += 4) { white.data[i] = 200; white.data[i + 1] = 30; white.data[i + 2] = 30; }
    expect(() => findScreenshotOverlap(white, white)).toThrow("未找到可靠");
  });
  test("rejects repetitive patterns that have several plausible seams", () => {
    const repeated = frame(0);
    for (let y = 10; y < repeated.height; y++) {
      repeated.data.copyWithin(y * repeated.width * 4, (y % 10) * repeated.width * 4, (y % 10 + 1) * repeated.width * 4);
    }
    expect(() => findScreenshotOverlap(repeated, repeated)).toThrow("内容重复");
  });
});
