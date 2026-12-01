import { describe, expect, test } from "bun:test";
import {
  FLOATING_SESSION_DEFAULT_BOTTOM_OFFSET,
  FLOATING_SESSION_DEFAULT_HEIGHT,
  FLOATING_SESSION_DEFAULT_WIDTH,
  FLOATING_SESSION_EDGE_MARGIN,
  FLOATING_SESSION_MIN_HEIGHT,
  FLOATING_SESSION_MIN_WIDTH,
  clampFloatingSessionPosition,
  clampFloatingSessionSize,
  resizeFloatingSessionRect,
  resolveDefaultFloatingSessionRect,
} from "./floatingSessionGeometry";

describe("floatingSessionGeometry", () => {
  test("resolveDefaultFloatingSessionRect places window in bottom-right above composer", () => {
    const rect = resolveDefaultFloatingSessionRect({ width: 1440, height: 900 });
    expect(rect.width).toBe(FLOATING_SESSION_DEFAULT_WIDTH);
    expect(rect.height).toBe(FLOATING_SESSION_DEFAULT_HEIGHT);
    expect(rect.x).toBe(1440 - FLOATING_SESSION_DEFAULT_WIDTH - 24);
    expect(rect.y).toBe(900 - FLOATING_SESSION_DEFAULT_HEIGHT - FLOATING_SESSION_DEFAULT_BOTTOM_OFFSET);
  });

  test("clampFloatingSessionPosition keeps window inside viewport margins", () => {
    const vp = { width: 1000, height: 700 };
    const size = { width: 400, height: 420 };
    expect(clampFloatingSessionPosition({ x: -120, y: -50 }, size, vp)).toEqual({
      x: FLOATING_SESSION_EDGE_MARGIN,
      y: FLOATING_SESSION_EDGE_MARGIN,
    });
    expect(clampFloatingSessionPosition({ x: 999, y: 999 }, size, vp)).toEqual({
      x: 1000 - 400 - FLOATING_SESSION_EDGE_MARGIN,
      y: 700 - 420 - FLOATING_SESSION_EDGE_MARGIN,
    });
  });

  test("clampFloatingSessionSize enforces min and viewport max bounds", () => {
    expect(clampFloatingSessionSize({ width: 100, height: 100 }, { width: 1200, height: 900 })).toEqual({
      width: FLOATING_SESSION_MIN_WIDTH,
      height: FLOATING_SESSION_MIN_HEIGHT,
    });
    expect(clampFloatingSessionSize({ width: 2000, height: 1500 }, { width: 800, height: 600 })).toEqual({
      width: 800 - FLOATING_SESSION_EDGE_MARGIN * 2,
      height: 600 - FLOATING_SESSION_EDGE_MARGIN * 2,
    });
  });

  test("resizeFloatingSessionRect handles nw and se drag directions cleanly", () => {
    const vp = { width: 1280, height: 800 };
    const start = { x: 700, y: 200, width: 460, height: 420 };

    const expandedNw = resizeFloatingSessionRect(start, { x: -80, y: -40 }, "nw", vp);
    expect(expandedNw).toEqual({ x: 620, y: 160, width: 540, height: 460 });

    const shrunkNw = resizeFloatingSessionRect(start, { x: 500, y: 500 }, "nw", vp);
    expect(shrunkNw.width).toBe(FLOATING_SESSION_MIN_WIDTH);
    expect(shrunkNw.height).toBe(FLOATING_SESSION_MIN_HEIGHT);
    expect(shrunkNw.x + shrunkNw.width).toBe(start.x + start.width);
    expect(shrunkNw.y + shrunkNw.height).toBe(start.y + start.height);

    const expandedSe = resizeFloatingSessionRect(start, { x: 200, y: 200 }, "se", vp);
    expect(expandedSe.x).toBe(start.x);
    expect(expandedSe.y).toBe(start.y);
    expect(expandedSe.x + expandedSe.width).toBeLessThanOrEqual(vp.width - FLOATING_SESSION_EDGE_MARGIN);
    expect(expandedSe.y + expandedSe.height).toBeLessThanOrEqual(vp.height - FLOATING_SESSION_EDGE_MARGIN);
  });
});
