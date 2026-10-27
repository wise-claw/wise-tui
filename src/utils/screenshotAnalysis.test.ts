import { afterEach, describe, expect, test } from "bun:test";
import { clampScreenshotRect, cropScreenshotDocument, pickScreenshotCandidate, screenshotRectFromPoints, screenshotSmartCandidates, type ScreenshotAnalysis } from "./screenshotAnalysis";
import type { ScreenshotAnnotation } from "./screenshotEditing";

const analysis: ScreenshotAnalysis = {
  width: 1000, height: 800,
  lines: [
    { x: 100, y: 100, width: 250, height: 20, confidence: 0.9, text: "第一行" },
    { x: 100, y: 128, width: 220, height: 20, confidence: 0.9, text: "第二行" },
    { x: 600, y: 100, width: 190, height: 20, confidence: 0.9, text: "另一栏" },
    { x: 600, y: 128, width: 190, height: 20, confidence: 0.9, text: "另一栏续" },
  ],
  regions: [{ x: 75, y: 70, width: 400, height: 140 }],
};

describe("smart screenshot selection", () => {
  test("groups nearby lines into separate columns and chooses a paragraph under the cursor", () => {
    const candidates = screenshotSmartCandidates(analysis);
    const paragraph = pickScreenshotCandidate(candidates, { x: 110, y: 110 });
    expect(paragraph).toEqual({ x: 94, y: 94, width: 262, height: 60, kind: "text" });
    const secondColumn = pickScreenshotCandidate(candidates, { x: 610, y: 110 });
    expect(secondColumn?.kind).toBe("text");
    expect(secondColumn?.x).toBe(594);
    const singleLine = pickScreenshotCandidate(candidates, { x: 110, y: 110 }, true);
    expect(singleLine).toEqual({ x: 94, y: 94, width: 262, height: 32, kind: "line" });
    expect(pickScreenshotCandidate(candidates, { x: 85, y: 80 })?.kind).toBe("region");
    expect(pickScreenshotCandidate(candidates, { x: 500, y: 500 })).toBeNull();
  });
  test("manual selections support reverse dragging and stay within the image", () => {
    expect(screenshotRectFromPoints({ x: 90, y: 70 }, { x: 10, y: 20 })).toEqual({ x: 10, y: 20, width: 80, height: 50 });
    expect(clampScreenshotRect({ x: -5, y: 795, width: 100, height: 100 }, analysis)).toEqual({ x: 0, y: 795, width: 95, height: 5 });
  });
  test("low confidence or empty text does not become a misleading smart target", () => {
    const noisy: ScreenshotAnalysis = { ...analysis, lines: [{ ...analysis.lines[0], text: " " }, { ...analysis.lines[1], confidence: 0.05 }], regions: [] };
    expect(screenshotSmartCandidates(noisy)).toEqual([]);
  });
});

describe("crop screenshot", () => {
  const oldDocument = globalThis.document;
  afterEach(() => { globalThis.document = oldDocument; });
  test("crops native pixels and translates crossing annotations without moving arrow endpoints", () => {
    const calls: unknown[][] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: (...args: unknown[]) => calls.push(args) }) };
    globalThis.document = { createElement: () => canvas } as unknown as Document;
    const base = { width: 1000, height: 800 } as HTMLCanvasElement;
    const annotations: ScreenshotAnnotation[] = [
      { kind: "arrow", color: "red", width: 4, start: { x: 80, y: 120 }, end: { x: 240, y: 160 } },
      { kind: "rectangle", color: "red", width: 4, start: { x: 800, y: 700 }, end: { x: 900, y: 750 } },
    ];
    const result = cropScreenshotDocument(base, annotations, { x: 100, y: 100, width: 200, height: 100 });
    expect([result.base.width, result.base.height]).toEqual([200, 100]);
    expect(calls[0]).toEqual([base, 100, 100, 200, 100, 0, 0, 200, 100]);
    expect(result.annotations).toEqual([{ ...annotations[0], start: { x: -20, y: 20 }, end: { x: 140, y: 60 } }]);
  });
});
