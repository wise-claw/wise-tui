/**
 * 内置浏览器（WebPageTabSurface）的跨面板控制注册表：
 * 让 `wise reload` / `wise open --reload --interval` 能无感触达主对话区、
 * 多分屏与 Bot 工作台中的任意已挂载网页标签页，无需层层透传 props。
 */
import type {
  WiseOpenWebPreviewRequest,
  WiseReloadWebPreviewRequest,
} from "../constants/wiseOpenWebEvents";
import { isWebPreviewBlankUrl } from "../utils/webPreviewUrl";

export interface WebPreviewSurfaceController {
  tabId: string;
  getUrl: () => string;
  getInitialUrl: () => string;
  isActive: () => boolean;
  getHostElement?: () => HTMLElement | null;
  reload: () => void;
  setAutoRefreshSeconds: (seconds: number | null) => void;
}

interface RegisteredSurface {
  controller: WebPreviewSurfaceController;
  order: number;
}

const surfaces = new Map<string, RegisteredSurface>();
let registrationSeq = 0;

/** 供会话布局订阅内置浏览器标签页活跃状态（用于自动加宽右侧浏览区）。 */
const surfaceStateListeners = new Set<() => void>();
let surfaceStateVersion = 0;

export function notifyWebPreviewSurfaceStateChanged(): void {
  surfaceStateVersion += 1;
  for (const listener of surfaceStateListeners) {
    listener();
  }
}

export function subscribeWebPreviewSurfaceState(listener: () => void): () => void {
  surfaceStateListeners.add(listener);
  return () => {
    surfaceStateListeners.delete(listener);
  };
}

export function getWebPreviewSurfaceVersion(): number {
  return surfaceStateVersion;
}

export function hasActiveWebPreviewInContainer(container: HTMLElement | null): boolean {
  if (!container) return false;
  for (const { controller } of surfaces.values()) {
    if (!controller.isActive()) continue;
    const host = controller.getHostElement?.();
    if (host && container.contains(host)) {
      return true;
    }
  }
  return false;
}

/** 当 CLI 打开一个尚未挂载的新 URL 且指定了 intervalSeconds 时暂存，挂载时消费。 */
const pendingAutoRefreshByUrl = new Map<string, { seconds: number | null; expiresAt: number }>();
const PENDING_TTL_MS = 15_000;

function canonicalUrlKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin}${pathname}${parsed.search}`.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function pruneExpiredPending(now = Date.now()): void {
  for (const [key, entry] of pendingAutoRefreshByUrl.entries()) {
    if (entry.expiresAt <= now) pendingAutoRefreshByUrl.delete(key);
  }
}

export function stashPendingWebPreviewAutoRefresh(
  url: string,
  seconds: number | null,
): void {
  pruneExpiredPending();
  const key = canonicalUrlKey(url);
  if (!key) return;
  pendingAutoRefreshByUrl.set(key, {
    seconds,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });
}

export function consumePendingWebPreviewAutoRefresh(
  url: string,
): number | null | undefined {
  pruneExpiredPending();
  const key = canonicalUrlKey(url);
  if (!key) return undefined;
  const entry = pendingAutoRefreshByUrl.get(key);
  if (!entry) return undefined;
  pendingAutoRefreshByUrl.delete(key);
  return entry.seconds;
}

export function registerWebPreviewSurface(
  controller: WebPreviewSurfaceController,
): () => void {
  registrationSeq += 1;
  surfaces.set(controller.tabId, { controller, order: registrationSeq });
  notifyWebPreviewSurfaceStateChanged();
  return () => {
    const current = surfaces.get(controller.tabId);
    if (current?.controller === controller) {
      surfaces.delete(controller.tabId);
      notifyWebPreviewSurfaceStateChanged();
    }
  };
}

function nonBlankSurfaces(): RegisteredSurface[] {
  return Array.from(surfaces.values())
    .filter((item) => {
      const url = item.controller.getUrl() || item.controller.getInitialUrl();
      return Boolean(url) && !isWebPreviewBlankUrl(url);
    })
    .sort((a, b) => b.order - a.order);
}

function findMatchingSurfaces(targetUrl: string): WebPreviewSurfaceController[] {
  const targetKey = canonicalUrlKey(targetUrl);
  if (!targetKey) return [];
  const all = nonBlankSurfaces();
  const exact = all.filter(
    (item) =>
      canonicalUrlKey(item.controller.getUrl()) === targetKey ||
      canonicalUrlKey(item.controller.getInitialUrl()) === targetKey,
  );
  if (exact.length > 0) return exact.map((item) => item.controller);
  // 兜底：若用户传的是根地址（如 localhost:5173），匹配同源页面。
  try {
    const targetParsed = new URL(targetUrl);
    if (targetParsed.pathname === "/" && !targetParsed.search) {
      const origin = targetParsed.origin.toLowerCase();
      return all
        .filter((item) => {
          try {
            return new URL(item.controller.getUrl()).origin.toLowerCase() === origin;
          } catch {
            return false;
          }
        })
        .map((item) => item.controller);
    }
  } catch {
    /* ignore */
  }
  return [];
}

function applyToSurface(
  surface: WebPreviewSurfaceController,
  options: { reload: boolean; intervalSeconds?: number | null },
): void {
  if (options.intervalSeconds !== undefined) {
    surface.setAutoRefreshSeconds(options.intervalSeconds);
  }
  if (options.reload) {
    surface.reload();
  }
}

/**
 * 处理 `wise open <url> [--reload] [--interval <秒>]`：
 * 若同 URL 标签页已存在，按需刷新并更新自动刷新配置；若尚未打开则先暂存自动刷新配置，
 * 再交由 `openFile(url)` 创建新标签页。
 */
export function handleWiseOpenWebRequest(
  request: WiseOpenWebPreviewRequest,
  openFile: (url: string) => void,
): { matchedExisting: number } {
  // Opening a page targets its current route. The broader origin/initial-URL
  // fallback used by "wise reload" could refresh an unrelated form here.
  const route = (value: string) => {
    try {
      return new URL(value).href;
    } catch {
      return value.trim();
    }
  };
  const target = route(request.url);
  const matched = nonBlankSurfaces()
    .map(({ controller }) => controller)
    .filter((surface) => route(surface.getUrl()) === target);
  if (matched.length > 0) {
    for (const surface of matched) {
      applyToSurface(surface, {
        reload: request.reload,
        intervalSeconds: request.intervalSeconds,
      });
    }
    // The editor indexes tabs by their initial URL. Calling openFile after
    // an in-place navigation would open a duplicate of the active page.
    if (!matched.some((surface) => surface.isActive())) openFile(request.url);
    return { matchedExisting: matched.length };
  }
  if (request.intervalSeconds !== undefined) {
    stashPendingWebPreviewAutoRefresh(request.url, request.intervalSeconds);
  }
  openFile(request.url);
  return { matchedExisting: 0 };
}

/**
 * 处理 `wise reload [url] [--all] [--interval <秒>|--off]`：
 * - `all: true` → 作用到全部已打开的非空白网页标签页；
 * - 指定 `url` → 作用到匹配的标签页；若未打开且需要刷新或开启自动刷新，则自动打开该 URL；
 * - 否则 → 优先作用到当前活跃网页标签页，若无活跃则回退到最近打开的网页标签页。
 */
export function dispatchWiseReloadWebRequest(
  request: WiseReloadWebPreviewRequest,
  openFile?: (url: string) => void,
): { affected: number; openedNew: boolean } {
  if (request.all) {
    const targets = nonBlankSurfaces().map((item) => item.controller);
    for (const surface of targets) {
      applyToSurface(surface, {
        reload: request.reload,
        intervalSeconds: request.intervalSeconds,
      });
    }
    return { affected: targets.length, openedNew: false };
  }

  if (request.url) {
    const matched = findMatchingSurfaces(request.url);
    if (matched.length > 0) {
      for (const surface of matched) {
        applyToSurface(surface, {
          reload: request.reload,
          intervalSeconds: request.intervalSeconds,
        });
      }
      return { affected: matched.length, openedNew: false };
    }
    if (openFile && (request.reload || (request.intervalSeconds ?? 0) > 0)) {
      if (request.intervalSeconds !== undefined) {
        stashPendingWebPreviewAutoRefresh(request.url, request.intervalSeconds);
      }
      openFile(request.url);
      return { affected: 1, openedNew: true };
    }
    return { affected: 0, openedNew: false };
  }

  const all = nonBlankSurfaces();
  const active = all.filter((item) => item.controller.isActive());
  const targets =
    active.length > 0
      ? active.map((item) => item.controller)
      : all.length > 0
        ? [all[0]!.controller]
        : [];
  for (const surface of targets) {
    applyToSurface(surface, {
      reload: request.reload,
      intervalSeconds: request.intervalSeconds,
    });
  }
  return { affected: targets.length, openedNew: false };
}

/** 仅供测试清理状态使用。 */
export function __resetWebPreviewControlForTest(): void {
  surfaces.clear();
  pendingAutoRefreshByUrl.clear();
  registrationSeq = 0;
}
