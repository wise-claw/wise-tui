import { createScreenshotCanvas, screenshotContext, type ScreenshotAnnotation, type ScreenshotPoint } from "./screenshotEditing";

export interface ScreenshotRect { x: number; y: number; width: number; height: number }
export interface ScreenshotTextLine extends ScreenshotRect { text: string; confidence: number }
export interface ScreenshotAnalysis {
  width: number;
  height: number;
  lines: ScreenshotTextLine[];
  regions: ScreenshotRect[];
}
export interface ScreenshotCandidate extends ScreenshotRect { kind: "text" | "line" | "region" }

export function clampScreenshotRect(rect: ScreenshotRect, size: { width: number; height: number }): ScreenshotRect {
  const x = Math.max(0, Math.min(size.width - 1, Math.floor(rect.x)));
  const y = Math.max(0, Math.min(size.height - 1, Math.floor(rect.y)));
  return { x, y, width: Math.max(1, Math.min(size.width - x, Math.ceil(rect.x + rect.width) - x)), height: Math.max(1, Math.min(size.height - y, Math.ceil(rect.y + rect.height) - y)) };
}

export function screenshotRectFromPoints(start: ScreenshotPoint, end: ScreenshotPoint): ScreenshotRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

export function screenshotRectContains(rect: ScreenshotRect, point: ScreenshotPoint): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x <= rect.x + rect.width && point.y <= rect.y + rect.height;
}

function union(a: ScreenshotRect, b: ScreenshotRect): ScreenshotRect {
  const x = Math.min(a.x, b.x); const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

export function screenshotSmartCandidates(analysis: ScreenshotAnalysis): ScreenshotCandidate[] {
  const lines = analysis.lines.filter((line) => line.text.trim() && line.confidence >= 0.15).sort((a, b) => a.y - b.y || a.x - b.x);
  const groups: Array<{ rect: ScreenshotRect; last: ScreenshotTextLine; count: number }> = [];
  for (const line of lines) {
    const group = groups.slice(-60).reverse().find(({ last }) => {
      const gap = line.y - last.y - last.height;
      const horizontalOverlap = Math.min(last.x + last.width, line.x + line.width) - Math.max(last.x, line.x);
      return gap >= -Math.min(last.height, line.height) * 0.3 && gap <= Math.max(last.height, line.height) * 1.3
        && (Math.abs(line.x - last.x) <= Math.max(12, analysis.width * 0.02) || horizontalOverlap >= Math.min(last.width, line.width) * 0.6);
    });
    if (group) { group.rect = union(group.rect, line); group.last = line; group.count++; }
    else groups.push({ rect: line, last: line, count: 1 });
  }
  const padded = (rect: ScreenshotRect, kind: ScreenshotCandidate["kind"]): ScreenshotCandidate => ({
    ...clampScreenshotRect({ x: rect.x - 6, y: rect.y - 6, width: rect.width + 12, height: rect.height + 12 }, analysis), kind,
  });
  return [
    ...groups.filter((group) => group.count > 1).map((group) => padded(group.rect, "text")),
    ...analysis.regions.map((rect) => ({ ...clampScreenshotRect(rect, analysis), kind: "region" as const })),
    ...lines.map((line) => padded(line, "line")),
  ];
}

export function pickScreenshotCandidate(candidates: ScreenshotCandidate[], point: ScreenshotPoint, singleLine = false): ScreenshotCandidate | null {
  const contained = candidates.filter((candidate) => screenshotRectContains(candidate, point));
  const priorities = singleLine ? { line: 0, text: 1, region: 2 } : { text: 0, region: 1, line: 2 };
  contained.sort((a, b) => priorities[a.kind] - priorities[b.kind] || a.width * a.height - b.width * b.height);
  return contained[0] ?? null;
}

export function cropScreenshotDocument(base: HTMLCanvasElement, annotations: ScreenshotAnnotation[], rect: ScreenshotRect): { base: HTMLCanvasElement; annotations: ScreenshotAnnotation[] } {
  const area = clampScreenshotRect(rect, base);
  const canvas = createScreenshotCanvas(area.width, area.height);
  screenshotContext(canvas).drawImage(base, area.x, area.y, area.width, area.height, 0, 0, area.width, area.height);
  // Retain crossing annotations and translate their original geometry. Canvas
  // clipping preserves a rectangle edge/arrowhead even when an endpoint is out.
  const translated = annotations.filter((mark) => {
    const bounds = screenshotRectFromPoints(mark.start, mark.end);
    const padding = mark.width * 4;
    return bounds.x + bounds.width + padding >= area.x && bounds.x - padding <= area.x + area.width
      && bounds.y + bounds.height + padding >= area.y && bounds.y - padding <= area.y + area.height;
  }).map((mark) => ({ ...mark, start: { x: mark.start.x - area.x, y: mark.start.y - area.y }, end: { x: mark.end.x - area.x, y: mark.end.y - area.y } }));
  return { base: canvas, annotations: translated };
}
