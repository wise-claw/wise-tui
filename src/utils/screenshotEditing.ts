export interface ScreenshotPoint { x: number; y: number }
export interface ScreenshotAnnotation {
  kind: "rectangle" | "arrow";
  start: ScreenshotPoint;
  end: ScreenshotPoint;
  color: string;
  width: number;
}

export function screenshotPoint(
  client: ScreenshotPoint,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  size: { width: number; height: number },
): ScreenshotPoint {
  return {
    x: Math.max(0, Math.min(size.width, (client.x - rect.left) * size.width / rect.width)),
    y: Math.max(0, Math.min(size.height, (client.y - rect.top) * size.height / rect.height)),
  };
}

/** Shared geometry keeps the SVG preview and exported PNG identical. */
export function screenshotAnnotationPath(mark: ScreenshotAnnotation): string {
  const { start: a, end: b } = mark;
  if (mark.kind === "rectangle") {
    return `M ${a.x} ${a.y} H ${b.x} V ${b.y} H ${a.x} Z`;
  }
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const head = Math.min(Math.hypot(b.x - a.x, b.y - a.y) * 0.45, Math.max(12, mark.width * 4));
  const wing = (direction: number) => `${b.x - head * Math.cos(angle + direction * Math.PI / 6)} ${b.y - head * Math.sin(angle + direction * Math.PI / 6)}`;
  return `M ${a.x} ${a.y} L ${b.x} ${b.y} M ${wing(1)} L ${b.x} ${b.y} L ${wing(-1)}`;
}

export const MAX_SCREENSHOT_HEIGHT = 30000;
export const MAX_SCREENSHOT_PIXELS = 48_000_000;

export function assertScreenshotSize(width: number, height: number): void {
  if (width <= 0 || height <= 0 || height > MAX_SCREENSHOT_HEIGHT || width * height > MAX_SCREENSHOT_PIXELS) {
    throw new Error("长截图已达到尺寸上限，请完成当前截图后另起一张。");
  }
}

interface PixelImage { width: number; height: number; data: Uint8ClampedArray }

/**
 * Find a bottom-to-top overlap on downsampled frames. Repeated/blank content is
 * deliberately rejected: guessing would silently drop part of the screenshot.
 */
export function findScreenshotOverlap(previous: PixelImage, next: PixelImage): number {
  if (previous.width !== next.width || previous.height !== next.height) {
    throw new Error("两次选区尺寸不一致，请重新截取相同大小的滚动内容区域。");
  }
  const { width, height } = previous;
  const minOverlap = Math.max(12, Math.floor(height * 0.12));
  const scores: Array<{ overlap: number; error: number }> = [];
  for (let overlap = minOverlap; overlap <= height; overlap++) {
    let error = 0;
    let samples = 0;
    let min = 255;
    let max = 0;
    // Up to 48 rows and 48 columns, excluding the scrollbar and selection edges.
    const rowStep = Math.max(1, Math.floor(overlap / 48));
    const colStep = Math.max(1, Math.floor(width / 48));
    for (let y = 0; y < overlap; y += rowStep) {
      for (let x = 2; x < width - 2; x += colStep) {
        const a = ((height - overlap + y) * width + x) * 4;
        const b = (y * width + x) * 4;
        const luminance = (previous.data[a] + previous.data[a + 1] + previous.data[a + 2]) / 3;
        min = Math.min(min, luminance);
        max = Math.max(max, luminance);
        for (let c = 0; c < 3; c++) {
          const value = previous.data[a + c];
          error += Math.abs(value - next.data[b + c]);
          samples++;
        }
      }
    }
    if (samples && max - min > 24) scores.push({ overlap, error: error / samples });
  }
  scores.sort((a, b) => a.error - b.error);
  const best = scores[0];
  if (!best || best.error > 8) {
    throw new Error("未找到可靠的重叠内容。请向下滚动半屏，保持相同选区，并避开固定页头和侧栏。");
  }
  const competing = scores.find((candidate) => Math.abs(candidate.overlap - best.overlap) > 3);
  if (competing && competing.error <= best.error + 0.8) {
    throw new Error("内容重复，无法确定拼接位置。请调整滚动距离，保留有文字或图案的重叠区域。");
  }
  if (height - best.overlap <= 3) throw new Error("画面没有向下滚动，请滚动目标内容后再续截。");
  return best.overlap;
}

export function createScreenshotCanvas(width: number, height: number): HTMLCanvasElement {
  assertScreenshotSize(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function screenshotContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("无法创建图片画布，请重新截屏。");
  return context;
}

export async function loadScreenshotCanvas(dataUrl: string): Promise<HTMLCanvasElement> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const canvas = createScreenshotCanvas(image.naturalWidth, image.naturalHeight);
  screenshotContext(canvas).drawImage(image, 0, 0);
  return canvas;
}

export function renderScreenshot(base: HTMLCanvasElement, annotations: ScreenshotAnnotation[]): HTMLCanvasElement {
  const canvas = createScreenshotCanvas(base.width, base.height);
  const ctx = screenshotContext(canvas);
  ctx.drawImage(base, 0, 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const mark of annotations) {
    ctx.strokeStyle = mark.color;
    ctx.lineWidth = mark.width;
    ctx.stroke(new Path2D(screenshotAnnotationPath(mark)));
  }
  return canvas;
}

export function stitchScreenshotFrames(base: HTMLCanvasElement, previous: HTMLCanvasElement, next: HTMLCanvasElement): HTMLCanvasElement {
  // A small capture mismatch must not result in stretching or a misleading seam.
  if (previous.width !== next.width || previous.height !== next.height) {
    throw new Error("两次选区尺寸不一致，请重新截取相同大小的滚动内容区域。");
  }
  const scale = Math.min(1, 96 / previous.width);
  const w = Math.max(1, Math.round(previous.width * scale));
  // Preserve every vertical pixel, including Retina captures, to avoid seams
  // caused by rounding a downsampled overlap back to native resolution.
  const h = previous.height;
  const sample = (source: HTMLCanvasElement) => {
    const small = createScreenshotCanvas(w, h);
    const ctx = screenshotContext(small);
    ctx.drawImage(source, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  };
  const overlap = Math.round(findScreenshotOverlap(sample(previous), sample(next)) * previous.height / h);
  const result = createScreenshotCanvas(base.width, base.height + next.height - overlap);
  const ctx = screenshotContext(result);
  ctx.drawImage(base, 0, 0);
  ctx.drawImage(next, 0, overlap, next.width, next.height - overlap, 0, base.height, next.width, next.height - overlap);
  return result;
}
