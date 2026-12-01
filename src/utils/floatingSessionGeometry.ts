export interface FloatingSessionPoint {
  x: number;
  y: number;
}

export interface FloatingSessionSize {
  width: number;
  height: number;
}

export interface FloatingSessionRect extends FloatingSessionPoint, FloatingSessionSize {}

export type FloatingSessionResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export const FLOATING_SESSION_DEFAULT_WIDTH = 460;
export const FLOATING_SESSION_DEFAULT_HEIGHT = 480;
export const FLOATING_SESSION_MIN_WIDTH = 340;
export const FLOATING_SESSION_MIN_HEIGHT = 320;
export const FLOATING_SESSION_EDGE_MARGIN = 16;
export const FLOATING_SESSION_DEFAULT_BOTTOM_OFFSET = 148;
export const FLOATING_SESSION_PILL_WIDTH = 236;
export const FLOATING_SESSION_PILL_HEIGHT = 44;

const STORAGE_KEY = "wise.floatingSession.geometry.v1";

function safeViewport(viewport: FloatingSessionSize): FloatingSessionSize {
  const width = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1280;
  const height = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 800;
  return { width, height };
}

export function clampFloatingSessionSize(
  size: FloatingSessionSize,
  viewport: FloatingSessionSize,
): FloatingSessionSize {
  const vp = safeViewport(viewport);
  const maxWidth = Math.max(FLOATING_SESSION_MIN_WIDTH, vp.width - FLOATING_SESSION_EDGE_MARGIN * 2);
  const maxHeight = Math.max(FLOATING_SESSION_MIN_HEIGHT, vp.height - FLOATING_SESSION_EDGE_MARGIN * 2);
  const minWidth = Math.min(FLOATING_SESSION_MIN_WIDTH, maxWidth);
  const minHeight = Math.min(FLOATING_SESSION_MIN_HEIGHT, maxHeight);
  const rawW = Number.isFinite(size.width) ? size.width : FLOATING_SESSION_DEFAULT_WIDTH;
  const rawH = Number.isFinite(size.height) ? size.height : FLOATING_SESSION_DEFAULT_HEIGHT;
  return {
    width: Math.round(Math.min(maxWidth, Math.max(minWidth, rawW))),
    height: Math.round(Math.min(maxHeight, Math.max(minHeight, rawH))),
  };
}

export function clampFloatingSessionPosition(
  position: FloatingSessionPoint,
  size: FloatingSessionSize,
  viewport: FloatingSessionSize,
): FloatingSessionPoint {
  const vp = safeViewport(viewport);
  const margin = FLOATING_SESSION_EDGE_MARGIN;
  const maxX = Math.max(margin, vp.width - size.width - margin);
  const maxY = Math.max(margin, vp.height - size.height - margin);
  const rawX = Number.isFinite(position.x) ? position.x : maxX;
  const rawY = Number.isFinite(position.y) ? position.y : maxY;
  return {
    x: Math.round(Math.min(maxX, Math.max(margin, rawX))),
    y: Math.round(Math.min(maxY, Math.max(margin, rawY))),
  };
}

export function resolveDefaultFloatingSessionRect(viewport: FloatingSessionSize): FloatingSessionRect {
  const vp = safeViewport(viewport);
  const size = clampFloatingSessionSize(
    { width: FLOATING_SESSION_DEFAULT_WIDTH, height: FLOATING_SESSION_DEFAULT_HEIGHT },
    vp,
  );
  const preferredPos: FloatingSessionPoint = {
    x: vp.width - size.width - 24,
    y: vp.height - size.height - FLOATING_SESSION_DEFAULT_BOTTOM_OFFSET,
  };
  const pos = clampFloatingSessionPosition(preferredPos, size, vp);
  return { ...pos, ...size };
}

export function resizeFloatingSessionRect(
  start: FloatingSessionRect,
  delta: FloatingSessionPoint,
  direction: FloatingSessionResizeDirection,
  viewport: FloatingSessionSize,
): FloatingSessionRect {
  const vp = safeViewport(viewport);
  const margin = FLOATING_SESSION_EDGE_MARGIN;
  const maxWidth = Math.max(FLOATING_SESSION_MIN_WIDTH, vp.width - margin * 2);
  const maxHeight = Math.max(FLOATING_SESSION_MIN_HEIGHT, vp.height - margin * 2);
  const minWidth = Math.min(FLOATING_SESSION_MIN_WIDTH, maxWidth);
  const minHeight = Math.min(FLOATING_SESSION_MIN_HEIGHT, maxHeight);

  let left = start.x;
  let right = start.x + start.width;
  let top = start.y;
  let bottom = start.y + start.height;

  if (direction.includes("e")) {
    const nextRight = Math.min(vp.width - margin, right + delta.x);
    right = Math.max(left + minWidth, Math.min(left + maxWidth, nextRight));
  }
  if (direction.includes("w")) {
    const nextLeft = Math.max(margin, left + delta.x);
    left = Math.min(right - minWidth, Math.max(right - maxWidth, nextLeft));
  }
  if (direction.includes("s")) {
    const nextBottom = Math.min(vp.height - margin, bottom + delta.y);
    bottom = Math.max(top + minHeight, Math.min(top + maxHeight, nextBottom));
  }
  if (direction.includes("n")) {
    const nextTop = Math.max(margin, top + delta.y);
    top = Math.min(bottom - minHeight, Math.max(bottom - maxHeight, nextTop));
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

export interface StoredFloatingSessionGeometry {
  position: FloatingSessionPoint | null;
  size: FloatingSessionSize;
}

export function loadFloatingSessionGeometry(): StoredFloatingSessionGeometry {
  const fallback: StoredFloatingSessionGeometry = {
    position: null,
    size: {
      width: FLOATING_SESSION_DEFAULT_WIDTH,
      height: FLOATING_SESSION_DEFAULT_HEIGHT,
    },
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const obj = parsed as Record<string, unknown>;
    const sizeObj = obj.size && typeof obj.size === "object" ? (obj.size as Record<string, unknown>) : null;
    const width = typeof sizeObj?.width === "number" && Number.isFinite(sizeObj.width)
      ? sizeObj.width
      : FLOATING_SESSION_DEFAULT_WIDTH;
    const height = typeof sizeObj?.height === "number" && Number.isFinite(sizeObj.height)
      ? sizeObj.height
      : FLOATING_SESSION_DEFAULT_HEIGHT;
    const posObj = obj.position && typeof obj.position === "object"
      ? (obj.position as Record<string, unknown>)
      : null;
    const position =
      typeof posObj?.x === "number" &&
      Number.isFinite(posObj.x) &&
      typeof posObj?.y === "number" &&
      Number.isFinite(posObj.y)
        ? { x: Math.round(posObj.x), y: Math.round(posObj.y) }
        : null;
    return {
      position,
      size: { width: Math.round(width), height: Math.round(height) },
    };
  } catch {
    return fallback;
  }
}

export function saveFloatingSessionGeometry(geometry: StoredFloatingSessionGeometry): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(geometry));
  } catch {
    /* ignore quota or private mode errors */
  }
}
