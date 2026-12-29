/**
 * 网页预览运行时：管理原生子 webview 的模块级 registry（keep-alive）。
 *
 * 文件中心视图在 centerView !== "files" 时会整体卸载，但子 webview 不应随之销毁：
 * surface 卸载时仅隐藏，重挂载时按 tabId 复用；只有关闭 tab 才真正 destroy。
 * 所有 IPC 都走后端 `web_preview_*` 命令（label 闸门 + 远程页面拿不到 Tauri IPC）。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getAppThemeState } from "../stores/appThemeStore";
import { collectTauriListeners } from "../utils/safeTauriUnlisten";
import { clampWebPreviewZoom } from "../utils/webPreviewUrl";
import {
  getCurrentMainWorkspaceWindowLabel,
  isPrimaryMainWorkspaceWindowLabel,
} from "./mainWindow";

export interface WebPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WebPreviewRuntimeEvent =
  | { type: "navigation"; url: string; canGoBack: boolean; canGoForward: boolean }
  | { type: "page-load"; url: string; event: "started" | "finished" }
  | { type: "title"; title: string }
  | { type: "new-window"; url: string }
  | { type: "close-tab" }
  | {
      type: "load-error";
      url: string;
      domain: string;
      code: number;
      message: string;
    }
  | {
      type: "process-terminated";
      url: string;
      recovered: boolean;
      crashCount: number;
      error?: string | null;
    }
  | {
      type: "automation";
      active: boolean;
      action: string;
      detail?: string | null;
      timestamp: number;
    };

export interface WebPreviewRemoteState {
  url: string;
  title: string;
  readyState: string;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface WebPreviewClearResult {
  scope: "site" | "all";
  clearedCookies: number | null;
}

interface RuntimeEntry {
  tabId: string;
  label: string;
  windowLabel: string;
  created: boolean;
  /** 最近一次加载或导航到的 URL，用于在底层子 webview 意外关闭后自动重建恢复。 */
  lastUrl: string | null;
  /** surface 期望的可见性（tab 激活且面板挂载）。 */
  wantVisible: boolean;
  /** 最近一次发给后端的可见性；null 表示需要重新同步。 */
  lastSentVisible: boolean | null;
  bounds: WebPreviewBounds | null;
  listeners: Set<(event: WebPreviewRuntimeEvent) => void>;
}

const MISSING_WEB_PREVIEW_ERROR_HINT = "网页预览不存在或已关闭";
const FALLBACK_RECREATE_BOUNDS: WebPreviewBounds = { x: 0, y: 0, width: 1, height: 1 };

function isMissingWebPreviewError(error: unknown): boolean {
  if (typeof error === "string") return error.includes(MISSING_WEB_PREVIEW_ERROR_HINT);
  if (error instanceof Error) return error.message.includes(MISSING_WEB_PREVIEW_ERROR_HINT);
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    return typeof msg === "string" && msg.includes(MISSING_WEB_PREVIEW_ERROR_HINT);
  }
  return false;
}

const entries = new Map<string, RuntimeEntry>();
// A remounted surface can reuse the label while a previous native create/close is in flight.
const pendingNativeChanges = new Map<string, Promise<void>>();

function trackNativeChange(tabId: string, change: Promise<void>): Promise<void> {
  const pending = change.finally(() => {
    if (pendingNativeChanges.get(tabId) === pending) pendingNativeChanges.delete(tabId);
  });
  pendingNativeChanges.set(tabId, pending);
  return pending;
}
let initPromise: Promise<void> | null = null;
/** 应用级浮层（Modal / Drawer / Dropdown …）打开时临时隐藏所有预览，避免原生层遮挡。 */
let overlayOpen = false;
let overlayObserver: MutationObserver | null = null;
let overlayCheckRaf: number | null = null;

export function isWebPreviewRuntimeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !==
      "undefined"
  );
}

export function webPreviewLabelFor(
  tabId: string,
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): string {
  const raw = typeof windowLabel === "string" ? windowLabel.trim() : "";
  if (!raw || isPrimaryMainWorkspaceWindowLabel(raw)) {
    return `web-preview-${tabId}`;
  }
  const safeWindow = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  const candidate = `web-preview-${safeWindow}-${tabId}`;
  // 后端 validate_label 限制长度 <= 100；超长时截断窗口前缀并保留 tabId 尾部唯一性。
  if (candidate.length <= 100) return candidate;
  const maxWinLen = Math.max(1, 100 - "web-preview--".length - tabId.length);
  return `web-preview-${safeWindow.slice(0, maxWinLen)}-${tabId}`;
}

function getOrCreateEntry(tabId: string): RuntimeEntry {
  let entry = entries.get(tabId);
  if (!entry) {
    const windowLabel = getCurrentMainWorkspaceWindowLabel() ?? "main";
    entry = {
      tabId,
      label: webPreviewLabelFor(tabId, windowLabel),
      windowLabel,
      created: false,
      lastUrl: null,
      wantVisible: false,
      lastSentVisible: null,
      bounds: null,
      listeners: new Set(),
    };
    entries.set(tabId, entry);
  }
  return entry;
}

function applyVisibility(entry: RuntimeEntry): void {
  if (!entry.created || entries.get(entry.tabId) !== entry) return;
  const boundsOk =
    entry.bounds != null && entry.bounds.width >= 1 && entry.bounds.height >= 1;
  const desired = entry.wantVisible && !overlayOpen && boundsOk;
  if (entry.lastSentVisible === desired) return;
  entry.lastSentVisible = desired;
  void invoke("web_preview_set_visible", { label: entry.label, visible: desired }).catch(
    (error) => {
      // webview 可能已被关闭（HMR 清理 / 后端关闭 / tab 关闭竞态）：重置状态以便下次同步或导航重建。
      if (isMissingWebPreviewError(error)) {
        entry.created = false;
      }
      entry.lastSentVisible = null;
    },
  );
}

function dispatch(label: string, event: WebPreviewRuntimeEvent): void {
  for (const entry of entries.values()) {
    if (entry.label !== label) continue;
    if ((event.type === "navigation" || event.type === "page-load") && event.url) {
      entry.lastUrl = event.url;
    }
    for (const listener of entry.listeners) {
      try {
        listener(event);
      } catch {
        /* 订阅者异常不影响其它订阅者 */
      }
    }
  }
}

async function startGlobalListeners(): Promise<void> {
  await collectTauriListeners([
    listen<{ label?: string; url?: string; canGoBack?: boolean; canGoForward?: boolean }>(
      "web-preview://navigation",
      (e) => {
        const p = e.payload;
        if (typeof p?.label !== "string" || typeof p.url !== "string") return;
        dispatch(p.label, {
          type: "navigation",
          url: p.url,
          canGoBack: p.canGoBack === true,
          canGoForward: p.canGoForward === true,
        });
      },
    ),
    listen<{ label?: string; url?: string; event?: string }>(
      "web-preview://page-load",
      (e) => {
        const p = e.payload;
        if (typeof p?.label !== "string" || typeof p.url !== "string") return;
        dispatch(p.label, {
          type: "page-load",
          url: p.url,
          event: p.event === "started" ? "started" : "finished",
        });
      },
    ),
    listen<{ label?: string; title?: string }>("web-preview://title", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string" || typeof p.title !== "string") return;
      dispatch(p.label, { type: "title", title: p.title });
    }),
    listen<{ label?: string; url?: string }>("web-preview://new-window", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string" || typeof p.url !== "string") return;
      dispatch(p.label, { type: "new-window", url: p.url });
    }),
    listen<{ label?: string }>("web-preview://close-tab", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string") return;
      dispatch(p.label, { type: "close-tab" });
    }),
    listen<{
      label?: string;
      url?: string;
      domain?: string;
      code?: number;
      message?: string;
    }>("web-preview://load-error", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string") return;
      dispatch(p.label, {
        type: "load-error",
        url: typeof p.url === "string" ? p.url : "",
        domain: typeof p.domain === "string" ? p.domain : "",
        code: typeof p.code === "number" ? p.code : 0,
        message: typeof p.message === "string" ? p.message : "页面加载失败",
      });
    }),
    listen<{
      label?: string;
      url?: string;
      recovered?: boolean;
      crashCount?: number;
      error?: string | null;
    }>("web-preview://process-terminated", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string") return;
      dispatch(p.label, {
        type: "process-terminated",
        url: typeof p.url === "string" ? p.url : "",
        recovered: p.recovered === true,
        crashCount: typeof p.crashCount === "number" ? p.crashCount : 0,
        error: typeof p.error === "string" ? p.error : null,
      });
    }),
    listen<{
      label?: string;
      active?: boolean;
      action?: string;
      detail?: string | null;
      timestamp?: number;
    }>("web-preview://automation", (e) => {
      const p = e.payload;
      if (typeof p?.label !== "string") return;
      dispatch(p.label, {
        type: "automation",
        active: p.active === true,
        action: typeof p.action === "string" ? p.action : "idle",
        detail: typeof p.detail === "string" ? p.detail : null,
        timestamp: typeof p.timestamp === "number" ? p.timestamp : Date.now(),
      });
    }),
  ]);
}

/**
 * antd 浮层渲染在 DOM 里，层级上永远低于原生子 webview：浮层打开期间隐藏预览，
 * 关闭后恢复。排除 tooltip（hover 高频出现会造成闪烁）。
 * Modal 关闭后 wrap 可能以 display:none 残留，故用几何可见性判断而非仅选择器命中。
 */
const OVERLAY_SELECTOR = [
  ".ant-modal-wrap",
  ".ant-drawer-open",
  ".ant-dropdown:not(.ant-dropdown-hidden)",
  ".ant-popover:not(.ant-popover-hidden)",
  ".ant-select-dropdown:not(.ant-select-dropdown-hidden)",
  ".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)",
  ".ant-cascader-dropdown",
  ".ant-image-preview-wrap",
].join(", ");

function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  for (const node of document.querySelectorAll(OVERLAY_SELECTOR)) {
    const el = node as HTMLElement;
    if (el.getClientRects().length === 0) continue;
    if (window.getComputedStyle(el).visibility === "hidden") continue;
    return true;
  }
  return false;
}

function scheduleOverlayCheck(): void {
  if (overlayCheckRaf !== null || entries.size === 0) return;
  overlayCheckRaf = requestAnimationFrame(() => {
    overlayCheckRaf = null;
    if (entries.size === 0) return;
    const open = hasOpenOverlay();
    if (open === overlayOpen) return;
    overlayOpen = open;
    for (const entry of entries.values()) applyVisibility(entry);
  });
}

const OVERLAY_CLASS_HINT_RE =
  /\bant-(?:modal|drawer|dropdown|popover|select-dropdown|picker-dropdown|cascader-dropdown|image-preview)/;

function nodeMayAffectOverlay(node: Node | null): boolean {
  if (!node || node.nodeType !== 1) return false;
  const el = node as Element;
  const cls = typeof el.className === "string" ? el.className : "";
  if (OVERLAY_CLASS_HINT_RE.test(cls)) return true;
  // antd Portal 容器直接挂在 document.body 下（外层 div 无 class，内部包含 .ant-modal-wrap 等）
  if (el.parentNode === document.body && el.id !== "root") return true;
  return false;
}

function handleOverlayMutations(records: MutationRecord[]): void {
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.type === "attributes") {
      if (nodeMayAffectOverlay(rec.target)) {
        scheduleOverlayCheck();
        return;
      }
      continue;
    }
    if (rec.target === document.body) {
      scheduleOverlayCheck();
      return;
    }
    for (let j = 0; j < rec.addedNodes.length; j++) {
      if (nodeMayAffectOverlay(rec.addedNodes[j] ?? null)) {
        scheduleOverlayCheck();
        return;
      }
    }
    for (let j = 0; j < rec.removedNodes.length; j++) {
      if (nodeMayAffectOverlay(rec.removedNodes[j] ?? null)) {
        scheduleOverlayCheck();
        return;
      }
    }
  }
}

function syncOverlayGuard(): void {
  if (typeof document === "undefined") return;
  if (entries.size === 0) {
    if (overlayObserver) {
      overlayObserver.disconnect();
      overlayObserver = null;
    }
    if (overlayCheckRaf !== null) {
      cancelAnimationFrame(overlayCheckRaf);
      overlayCheckRaf = null;
    }
    overlayOpen = false;
    return;
  }
  if (overlayObserver) return;
  overlayObserver = new MutationObserver(handleOverlayMutations);
  overlayObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class"],
  });
  scheduleOverlayCheck();
}

/**
 * 幂等初始化：HMR / 前端重载会丢失内存 registry，先清掉本窗口残留的子 webview
 * （按窗口过滤，不影响其它主窗），再挂全局事件与浮层守卫。
 */
function ensureRuntimeInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      const windowLabel = getCurrentMainWorkspaceWindowLabel() ?? "main";
      await invoke("web_preview_close_all", { windowLabel }).catch(() => {});
      await startGlobalListeners();
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

/** 启动空闲期预热全局事件监听与清理残留子 WebView，消除首次打开网页的 IPC 瀑布延迟。 */
export function prewarmWebPreviewRuntime(): void {
  if (!isWebPreviewRuntimeAvailable() || initPromise) return;
  void ensureRuntimeInitialized().catch(() => {});
}

if (typeof window !== "undefined" && isWebPreviewRuntimeAvailable()) {
  window.setTimeout(() => {
    prewarmWebPreviewRuntime();
  }, 1200);
}

/**
 * 确保 tab 对应的子 webview 存在并位于给定几何位置。
 * 已创建时仅同步几何与可见性（keep-alive 重挂载复用）。
 */
export async function ensureWebPreview(
  tabId: string,
  initialUrl: string,
  bounds: WebPreviewBounds,
): Promise<void> {
  if (!isWebPreviewRuntimeAvailable()) {
    throw new Error("网页预览仅在桌面应用内可用");
  }
  const entry = getOrCreateEntry(tabId);
  await ensureRuntimeInitialized();
  if (entries.get(tabId) !== entry) return;
  syncOverlayGuard();
  entry.bounds = bounds;
  if (initialUrl) {
    entry.lastUrl = initialUrl;
  }
  if (entry.created) {
    try {
      await invoke("web_preview_set_bounds", {
        label: entry.label,
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      });
      entry.lastSentVisible = null;
      applyVisibility(entry);
      return;
    } catch (error) {
      if (!isMissingWebPreviewError(error)) throw error;
      if (entries.get(tabId) !== entry) return;
      // 底层原生子 webview 已被关闭或回收：自动降级走重建路径而非卡死在错误态。
      entry.created = false;
      entry.lastSentVisible = null;
    }
  }
  while (pendingNativeChanges.has(tabId)) {
    await pendingNativeChanges.get(tabId)?.catch(() => {});
    if (entries.get(tabId) !== entry) return;
    if (entry.created) {
      setWebPreviewBounds(tabId, bounds);
      return;
    }
  }
  await trackNativeChange(tabId, invoke("web_preview_create", {
    windowLabel: entry.windowLabel,
    label: entry.label,
    url: initialUrl,
    x: bounds.x,
    y: bounds.y,
    width: Math.max(bounds.width, 1),
    height: Math.max(bounds.height, 1),
    dark: getAppThemeState().dark,
  }).then(async () => {
    // 等待孤儿 webview 关闭后再允许同名标签重建，避免误关新实例。
    if (entries.get(tabId) !== entry) {
      await invoke("web_preview_close", { label: entry.label }).catch(() => {});
      return;
    }
    entry.created = true;
    entry.lastSentVisible = null;
    applyVisibility(entry);
  }));
}

export function setWebPreviewBounds(tabId: string, bounds: WebPreviewBounds): void {
  const entry = entries.get(tabId);
  if (!entry) return;
  const wasCollapsed =
    entry.bounds != null && (entry.bounds.width < 1 || entry.bounds.height < 1);
  entry.bounds = bounds;
  if (!entry.created) return;
  const collapsed = bounds.width < 1 || bounds.height < 1;
  void invoke("web_preview_set_bounds", {
    label: entry.label,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  })
    .then(() => {
      // 后端在宽/高 < 1 时会顺手 hide；恢复尺寸后需要重新同步可见性。
      if (wasCollapsed && !collapsed) entry.lastSentVisible = null;
      applyVisibility(entry);
    })
    .catch((error) => {
      if (isMissingWebPreviewError(error)) {
        entry.created = false;
        entry.lastSentVisible = null;
      }
    });
}

export function setWebPreviewVisible(tabId: string, visible: boolean): void {
  // tab 销毁后 surface 卸载会调用 setWebPreviewVisible(id, false)：勿重建已销毁条目。
  if (!visible && !entries.has(tabId)) return;
  const entry = getOrCreateEntry(tabId);
  entry.wantVisible = visible;
  applyVisibility(entry);
}

export function subscribeWebPreview(
  tabId: string,
  listener: (event: WebPreviewRuntimeEvent) => void,
): () => void {
  const entry = getOrCreateEntry(tabId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (
      entries.get(tabId) === entry &&
      !entry.created &&
      !entry.wantVisible &&
      entry.listeners.size === 0
    ) {
      entries.delete(tabId);
      syncOverlayGuard();
    }
  };
}

function requireCreatedEntry(tabId: string): RuntimeEntry {
  const entry = entries.get(tabId);
  if (!entry?.created) throw new Error("网页预览尚未就绪");
  return entry;
}

export async function navigateWebPreview(tabId: string, url: string): Promise<void> {
  const entry = getOrCreateEntry(tabId);
  entry.lastUrl = url;
  if (!entry.created) {
    await ensureWebPreview(tabId, url, entry.bounds ?? FALLBACK_RECREATE_BOUNDS);
    return;
  }
  try {
    await invoke("web_preview_navigate", { label: entry.label, url });
  } catch (error) {
    if (!isMissingWebPreviewError(error)) throw error;
    if (entries.get(tabId) !== entry) return;
    entry.created = false;
    entry.lastSentVisible = null;
    await ensureWebPreview(tabId, url, entry.bounds ?? FALLBACK_RECREATE_BOUNDS);
  }
}

export async function goBackWebPreview(tabId: string): Promise<void> {
  const entry = requireCreatedEntry(tabId);
  await invoke("web_preview_go_back", { label: entry.label });
}

export async function goForwardWebPreview(tabId: string): Promise<void> {
  const entry = requireCreatedEntry(tabId);
  await invoke("web_preview_go_forward", { label: entry.label });
}

export async function reloadWebPreview(tabId: string, fallbackUrl?: string): Promise<void> {
  const entry = entries.get(tabId);
  const recreateUrl = fallbackUrl || entry?.lastUrl || null;
  if (!entry?.created) {
    if (recreateUrl) {
      await ensureWebPreview(tabId, recreateUrl, entry?.bounds ?? FALLBACK_RECREATE_BOUNDS);
      return;
    }
    throw new Error("网页预览尚未就绪");
  }
  try {
    await invoke("web_preview_reload", { label: entry.label });
  } catch (error) {
    if (!isMissingWebPreviewError(error) || !recreateUrl) throw error;
    if (entries.get(tabId) !== entry) return;
    entry.created = false;
    entry.lastSentVisible = null;
    await ensureWebPreview(tabId, recreateUrl, entry.bounds ?? FALLBACK_RECREATE_BOUNDS);
  }
}

export async function stopWebPreview(tabId: string): Promise<void> {
  const entry = requireCreatedEntry(tabId);
  await invoke("web_preview_stop", { label: entry.label });
}

export async function setWebPreviewZoom(tabId: string, zoom: number): Promise<void> {
  const entry = requireCreatedEntry(tabId);
  await invoke("web_preview_set_zoom", {
    label: entry.label,
    zoom: clampWebPreviewZoom(zoom),
  });
}

export function focusWebPreview(tabId: string): void {
  const entry = entries.get(tabId);
  if (!entry?.created) return;
  void invoke("web_preview_focus", { label: entry.label }).catch(() => {});
}

export async function readWebPreviewState(tabId: string): Promise<WebPreviewRemoteState | null> {
  const entry = entries.get(tabId);
  if (!entry?.created) return null;
  try {
    const state = await invoke<WebPreviewRemoteState>("web_preview_read_state", {
      label: entry.label,
    });
    if (typeof state?.url !== "string") return null;
    return state;
  } catch {
    return null;
  }
}

/** 关闭 tab 时销毁子 webview 与 registry 条目（surface 卸载不调用这里）。 */
export function destroyWebPreview(tabId: string): void {
  const entry = entries.get(tabId);
  if (!entry) return;
  entries.delete(tabId);
  entry.listeners.clear();
  syncOverlayGuard();
  if (!entry.created) return;
  void trackNativeChange(tabId, invoke<void>("web_preview_close", { label: entry.label })).catch(() => {});
}

/**
 * 清除内嵌浏览器持久化登录态与站点数据：
 * - 传入 `url`（http/https）时仅清理该站点的 Cookie 与当前标签页 Web Storage；
 * - 未传 `url` 时清理内嵌浏览器独立持久化存储中的全部登录态（不影响主应用数据）。
 */
export async function clearWebPreviewBrowsingData(options?: {
  tabId?: string;
  url?: string;
}): Promise<WebPreviewClearResult> {
  if (!isWebPreviewRuntimeAvailable()) {
    throw new Error("网页预览仅在桌面应用内可用");
  }
  const entry = options?.tabId ? entries.get(options.tabId) : undefined;
  return invoke<WebPreviewClearResult>("web_preview_clear_browsing_data", {
    label: entry?.created ? entry.label : null,
    url: options?.url ?? null,
  });
}

/**
 * 在内置浏览器子 webview 上执行高速自动操作（snapshot / click / fill / screenshot / batch 等）。
 */
export async function automateWebPreview<T = Record<string, unknown>>(
  action: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  if (!isWebPreviewRuntimeAvailable()) {
    throw new Error("内置浏览器自动操作仅在桌面应用内可用");
  }
  return invoke<T>("web_preview_automate", {
    action,
    payload: payload ?? {},
  });
}

/**
 * 用户主动接管内置浏览器控制权：立即中止当前标签页上正在进行的 AI 自动操作并聚焦页面。
 */
export async function cancelWebPreviewAutomation(tabId: string): Promise<void> {
  if (!isWebPreviewRuntimeAvailable()) return;
  const entry = entries.get(tabId);
  const label = entry?.label ?? webPreviewLabelFor(tabId);
  await invoke("web_preview_cancel_automation", { label });
}

/**
 * 会话停止/关闭时中止全部内置浏览器标签页上的 AI 自动操作并清理高亮浮层（不抢占焦点）。
 */
export async function cancelAllWebPreviewAutomations(): Promise<void> {
  if (!isWebPreviewRuntimeAvailable()) return;
  await invoke("web_preview_cancel_all_automation");
}
