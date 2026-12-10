/**
 * 网页预览 tab 的交互表面：浏览器式工具栏（后退/前进/刷新/停止/地址栏/缩放/复制/
 * 系统浏览器打开）+ 原生子 webview 宿主。
 *
 * 子 webview 由 `webPreviewRuntime` 模块级 registry keep-alive：本组件卸载（中心
 * 视图切走 / LRU 逐出）只隐藏，重挂载复用；关闭 tab 才由 hook 调 destroy。
 * 几何用 rAF + ResizeObserver 同步到原生层（viewport 坐标即窗口内容坐标）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button, Dropdown, Input, message, Modal, Spin, type InputRef, type MenuProps } from "antd";
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  ExportOutlined,
  GlobalOutlined,
  LoadingOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  WarningOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from "@ant-design/icons";
import {
  automateWebPreview,
  cancelWebPreviewAutomation,
  clearWebPreviewBrowsingData,
  ensureWebPreview,
  focusWebPreview,
  goBackWebPreview,
  goForwardWebPreview,
  isWebPreviewRuntimeAvailable,
  navigateWebPreview,
  readWebPreviewState,
  reloadWebPreview,
  setWebPreviewBounds,
  setWebPreviewVisible,
  setWebPreviewZoom,
  stopWebPreview,
  subscribeWebPreview,
  type WebPreviewBounds,
} from "../services/webPreviewRuntime";
import {
  clampWebPreviewZoom,
  isWebPreviewBlankUrl,
  normalizeWebPreviewInput,
  WEB_PREVIEW_ZOOM_DEFAULT,
  WEB_PREVIEW_ZOOM_MAX,
  WEB_PREVIEW_ZOOM_MIN,
  WEB_PREVIEW_ZOOM_STEP,
  type WebPreviewTabState,
} from "../utils/webPreviewUrl";
import {
  notifyWebPreviewSurfaceStateChanged,
  registerWebPreviewSurface,
} from "../services/webPreviewControl";
import { openExternalUrl } from "../services/openExternal";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import { BrowserStartPage } from "./BrowserStartPage";
import { recordBrowserVisit, updateBrowserVisitTitle } from "../services/browserStartPage";

/** 活跃 tab 的状态轮询间隔：兜底 SPA 标题 / 历史可用性（事件已实时推送，低频兜底避免抢占子 WebView JS 线程）。 */
const WEB_PREVIEW_STATE_POLL_MS = 4000;
/** 宿主几何位置漂移检查节流间隔（ResizeObserver 已实时响应尺寸变化，这里低频兜底仅位置变化）。 */
const WEB_PREVIEW_BOUNDS_DRIFT_MS = 120;
const MAX_AUTOMATION_TRAIL = 12;
/** 桌面端布局最小目标 CSS 视口宽度：当容器物理宽度不足时自动按比例缩放，避免网站触发移动端响应式断点。 */
const WEB_PREVIEW_DESKTOP_MIN_VIEWPORT_PX = 1120;

const AUTOMATION_ACTION_LABELS: Record<string, string> = {
  open: "打开页面",
  search: "站内搜索",
  inspect: "分析页面内容",
  extract: "抽取结构化内容",
  "fill-form": "批量填写表单",
  fillform: "批量填写表单",
  snapshot: "分析页面结构",
  find: "定位元素",
  locate: "定位元素",
  click: "点击元素",
  fill: "填写内容",
  type: "输入文本",
  select: "选择选项",
  press: "按键操作",
  key: "按键操作",
  hover: "悬停元素",
  scroll: "滚动页面",
  drag: "拖拽操作",
  highlight: "高亮标注",
  upload: "上传文件",
  paste: "粘贴内容",
  wait: "等待就绪",
  get: "提取内容",
  eval: "执行脚本",
  assert: "断言校验",
  screenshot: "高速截图",
  console: "读取控制台",
  network: "检查网络",
  diagnostics: "页面诊断",
  cookies: "读取 Cookie",
  storage: "读取存储",
  dialog: "弹窗策略",
  batch: "批量操作",
  back: "后退",
  forward: "前进",
  reload: "刷新",
};

function formatAutomationAction(action: string, detail?: string | null): string {
  const label = AUTOMATION_ACTION_LABELS[action] ?? "自动操作";
  return detail ? `${label} · ${detail}` : label;
}

function formatTrailTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

interface AutomationTrailEntry {
  id: number;
  action: string;
  detail?: string | null;
  ts: number;
}

interface WebPageTabSurfaceProps {
  relativePath: string;
  state: WebPreviewTabState;
  isActive: boolean;
  onStateChange?: (relativePath: string, patch: Partial<WebPreviewTabState>) => void;
  onOpenUrl?: (url: string) => void;
}

export function WebPageTabSurface({
  relativePath,
  state,
  isActive,
  onStateChange,
  onOpenUrl,
}: WebPageTabSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<InputRef | null>(null);
  const [ready, setReady] = useState(false);
  const [ensureToken, setEnsureToken] = useState(0);
  const readyRef = useRef(false);
  const pendingNavigateRef = useRef<string | null>(null);
  /** null = 未编辑，显示当前 URL；非 null = 地址栏草稿。 */
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const [automationStatus, setAutomationStatus] = useState<{
    action: string;
    detail?: string | null;
  } | null>(null);
  const [automationRunning, setAutomationRunning] = useState(false);
  const [automationElapsedSec, setAutomationElapsedSec] = useState(0);
  const automationStartedAtRef = useRef<number | null>(null);
  const automationActiveRef = useRef(false);
  automationActiveRef.current = automationStatus !== null;
  const [automationTrail, setAutomationTrail] = useState<AutomationTrailEntry[]>([]);
  const trailSeqRef = useRef(0);
  const automationFadeTimerRef = useRef<number | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onOpenUrlRef = useRef(onOpenUrl);
  onOpenUrlRef.current = onOpenUrl;
  const addressDraftRef = useRef(addressDraft);
  addressDraftRef.current = addressDraft;

  const patch = useCallback(
    (next: Partial<WebPreviewTabState>) => {
      onStateChangeRef.current?.(relativePath, next);
    },
    [relativePath],
  );
  const patchRef = useRef(patch);
  patchRef.current = patch;

  const isBlank = isWebPreviewBlankUrl(state.url);
  const isBlankRef = useRef(isBlank);
  isBlankRef.current = isBlank;
  const manualZoomRef = useRef(false);
  const [isAutoDesktopZoom, setIsAutoDesktopZoom] = useState(false);

  useEffect(() => {
    manualZoomRef.current = false;
    setIsAutoDesktopZoom(false);
  }, [state.id]);

  const applyAutoDesktopZoom = useCallback(
    (hostWidth: number) => {
      if (manualZoomRef.current || !readyRef.current || isBlankRef.current) return;
      if (stateRef.current.error || hostWidth < 200) return;
      const desiredZoom =
        hostWidth < WEB_PREVIEW_DESKTOP_MIN_VIEWPORT_PX
          ? clampWebPreviewZoom(
              Math.floor((hostWidth / WEB_PREVIEW_DESKTOP_MIN_VIEWPORT_PX) * 20) / 20,
            )
          : WEB_PREVIEW_ZOOM_DEFAULT;
      setIsAutoDesktopZoom(desiredZoom < WEB_PREVIEW_ZOOM_DEFAULT);
      if (Math.abs(desiredZoom - stateRef.current.zoom) >= 0.01) {
        patchRef.current({ zoom: desiredZoom });
        void setWebPreviewZoom(state.id, desiredZoom).catch(() => {});
      }
    },
    [state.id],
  );
  const applyAutoDesktopZoomRef = useRef(applyAutoDesktopZoom);
  applyAutoDesktopZoomRef.current = applyAutoDesktopZoom;

  // 后端导航 / 页面加载 / 标题 / 新窗口事件 → tab 状态。
  useEffect(() => {
    return subscribeWebPreview(state.id, (event) => {
      switch (event.type) {
        case "navigation": {
          // 防止子 iframe 导航到 about:blank 等内部地址时覆盖当前真实网页 URL 并隐藏原生 webview。
          const currentIsReal = !isWebPreviewBlankUrl(stateRef.current.url);
          const nextIsBlank = isWebPreviewBlankUrl(event.url);
          if (currentIsReal && nextIsBlank) break;
          patchRef.current({
            url: event.url,
            canGoBack: event.canGoBack,
            canGoForward: event.canGoForward,
          });
          if (/^https?:\/\//i.test(event.url)) recordBrowserVisit(event.url);
          break;
        }
        case "page-load":
          if (event.event === "started") {
            patchRef.current({ url: event.url, loading: true });
          } else {
            patchRef.current({ url: event.url, loading: false, error: null });
            if (/^https?:\/\//i.test(event.url)) recordBrowserVisit(event.url);
          }
          break;
        case "title":
          patchRef.current({ title: event.title });
          updateBrowserVisitTitle(stateRef.current.url, event.title);
          break;
        case "new-window":
          // target=_blank：交回前端在同一面板开新 web tab。
          onOpenUrlRef.current?.(event.url);
          break;
        case "automation":
          if (automationFadeTimerRef.current !== null) {
            window.clearTimeout(automationFadeTimerRef.current);
            automationFadeTimerRef.current = null;
          }
          if (event.active) {
            if (automationStartedAtRef.current === null) {
              automationStartedAtRef.current = Date.now();
              setAutomationElapsedSec(0);
            }
            setAutomationRunning(true);
            setAutomationStatus({ action: event.action, detail: event.detail });
            patchRef.current({ automating: true });
            trailSeqRef.current += 1;
            const entry: AutomationTrailEntry = {
              id: trailSeqRef.current,
              action: event.action,
              detail: event.detail,
              ts: Date.now(),
            };
            setAutomationTrail((prev) => {
              const last = prev[0];
              if (
                last &&
                last.action === entry.action &&
                last.detail === entry.detail &&
                entry.ts - last.ts < 300
              ) {
                return prev;
              }
              return [entry, ...prev].slice(0, MAX_AUTOMATION_TRAIL);
            });
          } else {
            setAutomationRunning(false);
            // 跨步保活 4.5s：覆盖多步 LLM 思考间隙，避免每步之间底部控制栏反复显隐导致子 WebView 抖动重排
            automationFadeTimerRef.current = window.setTimeout(() => {
              automationFadeTimerRef.current = null;
              automationStartedAtRef.current = null;
              setAutomationStatus(null);
              patchRef.current({ automating: false });
            }, 4500);
          }
          break;
      }
    });
  }, [state.id]);

  useEffect(() => {
    return () => {
      if (automationFadeTimerRef.current !== null) {
        window.clearTimeout(automationFadeTimerRef.current);
        automationFadeTimerRef.current = null;
      }
    };
  }, []);

  const syncBoundsRef = useRef<(() => void) | null>(null);

  // 创建 / 复用子 webview，并把宿主几何持续同步到原生层。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!isWebPreviewRuntimeAvailable()) {
      patchRef.current({
        error: "当前环境不支持内嵌网页，请在系统浏览器中打开",
        loading: false,
      });
      return;
    }
    let cancelled = false;
    let lastSent: WebPreviewBounds | null = null;
    const readBounds = (): WebPreviewBounds => {
      const rect = host.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    };
    const syncBounds = () => {
      const next = readBounds();
      if (
        lastSent &&
        Math.abs(next.x - lastSent.x) < 0.5 &&
        Math.abs(next.y - lastSent.y) < 0.5 &&
        Math.abs(next.width - lastSent.width) < 0.5 &&
        Math.abs(next.height - lastSent.height) < 0.5
      ) {
        return;
      }
      lastSent = next;
      setWebPreviewBounds(state.id, next);
      applyAutoDesktopZoomRef.current(next.width);
    };
    syncBoundsRef.current = syncBounds;
    const init = async () => {
      const bounds = readBounds();
      try {
        await ensureWebPreview(state.id, state.initialUrl, {
          ...bounds,
          width: Math.max(bounds.width, 1),
          height: Math.max(bounds.height, 1),
        });
        if (cancelled) return;
        setReady(true);
        readyRef.current = true;
        patchRef.current({ error: null });
        const pendingUrl = pendingNavigateRef.current;
        if (pendingUrl) {
          pendingNavigateRef.current = null;
          void navigateWebPreview(state.id, pendingUrl).catch((error) => {
            patchRef.current({ loading: false, error: toUiErrorMessage(error) });
          });
        }
        const latestWidth = readBounds().width;
        if (!manualZoomRef.current && !isBlankRef.current && latestWidth >= 200) {
          applyAutoDesktopZoomRef.current(latestWidth);
        } else {
          const zoom = stateRef.current.zoom;
          if (zoom !== WEB_PREVIEW_ZOOM_DEFAULT) {
            void setWebPreviewZoom(state.id, zoom).catch(() => {});
          }
        }
        void readWebPreviewState(state.id).then((remote) => {
          if (cancelled || !remote) return;
          patchRef.current({
            url: remote.url,
            title: remote.title,
            canGoBack: remote.canGoBack,
            canGoForward: remote.canGoForward,
            // readyState 兜底加载态：导航失败（DNS 等）时 page-load 事件可能漏报。
            ...(remote.readyState ? { loading: remote.readyState === "loading" } : {}),
          });
        });
      } catch (error) {
        if (!cancelled) {
          patchRef.current({ error: toUiErrorMessage(error), loading: false });
        }
      }
    };
    void init();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(host);
    return () => {
      cancelled = true;
      if (syncBoundsRef.current === syncBounds) {
        syncBoundsRef.current = null;
      }
      observer.disconnect();
      // keep-alive：卸载只隐藏，子 webview 留给重挂载复用。
      setWebPreviewVisible(state.id, false);
    };
  }, [state.id, state.initialUrl, ensureToken]);

  // 活跃且原生 webview 可见时低频检查位置漂移（祖先布局变化可能只改位置不改尺寸，ResizeObserver 捕捉不到）；
  // 配合窗口 resize 事件即时同步，避免 60/120fps 每帧触发 getBoundingClientRect() 强迫主界面同步重排。
  useEffect(() => {
    if (!isActive || !ready || isBlank || Boolean(state.error)) return;
    let timer: number | null = null;
    const stopLoop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const tick = () => {
      if (!isActiveRef.current || (typeof document !== "undefined" && document.hidden)) return;
      syncBoundsRef.current?.();
    };
    const startLoop = () => {
      if (timer !== null || (typeof document !== "undefined" && document.hidden)) return;
      tick();
      timer = window.setInterval(tick, WEB_PREVIEW_BOUNDS_DRIFT_MS);
    };
    const onVisibilityChange = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };
    startLoop();
    window.addEventListener("resize", tick);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("resize", tick);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopLoop();
    };
  }, [state.id, isActive, ready, isBlank, state.error]);

  // 可见性 = tab 激活 × 子 webview 就绪 × 无错误回退（浮层遮挡由运行时守卫另行压制）。
  // 错误回退盖在宿主上，但原生层永远压在 DOM 之上，出错时必须把子 webview 藏起来。
  // 新标签页（blank）隐藏原生 webview，露出 DOM 起始页。
  useEffect(() => {
    setWebPreviewVisible(state.id, isActive && ready && !state.error && !isBlank);
    if (isActive && ready && !state.error && !isBlank && hostRef.current) {
      applyAutoDesktopZoomRef.current(hostRef.current.getBoundingClientRect().width);
    }
  }, [state.id, isActive, ready, state.error, isBlank]);

  useEffect(() => {
    notifyWebPreviewSurfaceStateChanged();
  }, [isActive]);

  // 活跃且处于真实网页时低频轮询页面状态，兜底事件漏报（SPA 标题、历史可用性）。
  // AI 正在执行自动操作期间跳过轮询，避免额外 eval 抢占子 WebView 主线程。
  useEffect(() => {
    if (!isActive || !ready || isBlank || Boolean(state.error)) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (document.hidden || automationActiveRef.current) return;
      void readWebPreviewState(state.id).then((remote) => {
        if (cancelled || !remote) return;
        patchRef.current({
          url: remote.url,
          title: remote.title,
          canGoBack: remote.canGoBack,
          canGoForward: remote.canGoForward,
          ...(remote.readyState ? { loading: remote.readyState === "loading" } : {}),
        });
      });
    }, WEB_PREVIEW_STATE_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [state.id, isActive, ready, isBlank, state.error]);

  const navigateTo = useCallback(
    (url: string) => {
      patchRef.current({ url, title: "", loading: true, error: null });
      if (!readyRef.current) {
        pendingNavigateRef.current = url;
        return;
      }
      void navigateWebPreview(state.id, url).catch((error) => {
        patchRef.current({ loading: false, error: toUiErrorMessage(error) });
      });
    },
    [state.id],
  );

  const commitAddress = useCallback(() => {
    const draft = addressDraftRef.current;
    if (draft == null) return;
    setAddressDraft(null);
    if (!draft.trim()) return;
    const normalized = normalizeWebPreviewInput(draft);
    if (!normalized) {
      message.warning("请输入有效的网页地址（http / https）或搜索词");
      return;
    }
    navigateTo(normalized);
  }, [navigateTo]);

  const handleBack = useCallback(() => {
    void goBackWebPreview(state.id).catch(() => {});
  }, [state.id]);
  const handleForward = useCallback(() => {
    void goForwardWebPreview(state.id).catch(() => {});
  }, [state.id]);
  const handleReload = useCallback(() => {
    patchRef.current({ loading: true, error: null });
    void reloadWebPreview(state.id).catch((error) => {
      patchRef.current({ loading: false, error: toUiErrorMessage(error) });
    });
  }, [state.id]);
  const handleReloadRef = useRef(handleReload);
  handleReloadRef.current = handleReload;

  // 注册到跨面板控制注册表（仅响应显式手动刷新，不启用定时自动刷新以免打断页面操作）。
  useEffect(() => {
    return registerWebPreviewSurface({
      tabId: state.id,
      getUrl: () => stateRef.current.url,
      getInitialUrl: () => stateRef.current.initialUrl,
      isActive: () => isActiveRef.current,
      getHostElement: () => hostRef.current,
      reload: () => {
        if (!readyRef.current || isWebPreviewBlankUrl(stateRef.current.url)) return;
        handleReloadRef.current();
      },
      setAutoRefreshSeconds: () => {},
    });
  }, [state.id]);
  const handleStop = useCallback(() => {
    void stopWebPreview(state.id).catch(() => {});
    patchRef.current({ loading: false });
  }, [state.id]);
  const handleZoomBy = useCallback(
    (delta: number) => {
      manualZoomRef.current = true;
      setIsAutoDesktopZoom(false);
      const next = clampWebPreviewZoom(stateRef.current.zoom + delta);
      patchRef.current({ zoom: next });
      void setWebPreviewZoom(state.id, next).catch(() => {});
    },
    [state.id],
  );
  const handleZoomReset = useCallback(() => {
    manualZoomRef.current = true;
    setIsAutoDesktopZoom(false);
    patchRef.current({ zoom: WEB_PREVIEW_ZOOM_DEFAULT });
    void setWebPreviewZoom(state.id, WEB_PREVIEW_ZOOM_DEFAULT).catch(() => {});
  }, [state.id]);
  const handleCopyLink = useCallback(() => {
    void navigator.clipboard.writeText(stateRef.current.url).then(
      () => message.success("已复制链接"),
      () => message.error("复制失败"),
    );
  }, []);
  const handleOpenExternal = useCallback(() => {
    void openExternalUrl(stateRef.current.url || stateRef.current.initialUrl);
  }, []);
  const handleClearSiteSession = useCallback(async () => {
    const currentUrl = stateRef.current.url;
    if (!/^https?:\/\//i.test(currentUrl)) return;
    try {
      const result = await clearWebPreviewBrowsingData({ tabId: state.id, url: currentUrl });
      const countText =
        typeof result.clearedCookies === "number" ? `（已移除 ${result.clearedCookies} 条 Cookie）` : "";
      message.success(`已清除当前站点登录态${countText}`);
      if (readyRef.current) {
        patchRef.current({ loading: true, error: null });
        void reloadWebPreview(state.id).catch(() => {});
      }
    } catch (error) {
      message.error(toUiErrorMessage(error));
    }
  }, [state.id]);
  const handleClearAllSession = useCallback(async () => {
    try {
      await clearWebPreviewBrowsingData({ tabId: state.id });
      message.success("已清除全部内嵌浏览器登录态");
      if (readyRef.current && !isWebPreviewBlankUrl(stateRef.current.url)) {
        patchRef.current({ loading: true, error: null });
        void reloadWebPreview(state.id).catch(() => {});
      }
    } catch (error) {
      message.error(toUiErrorMessage(error));
    }
  }, [state.id]);
  const confirmClearAllSession = useCallback(() => {
    Modal.confirm({
      title: "清除全部内嵌浏览器登录态？",
      content: "将移除 Wise 内嵌浏览器保存的所有网站 Cookie 与本地存储（不影响 Wise 主应用数据）。",
      okText: "清除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: handleClearAllSession,
    });
  }, [handleClearAllSession]);
  const isHttpPage = /^https?:\/\//i.test(state.url);
  const sessionMenuItems = useMemo<MenuProps["items"]>(() => {
    const items: MenuProps["items"] = [
      {
        key: "session-status",
        label: "登录态已持久化（跨标签与重启保留）",
        disabled: true,
      },
      { type: "divider" },
    ];
    if (isHttpPage) {
      items.push({
        key: "clear-site",
        icon: <DeleteOutlined />,
        label: "清除当前站点登录态",
        onClick: () => {
          void handleClearSiteSession();
        },
      });
    }
    items.push({
      key: "clear-all",
      icon: <DeleteOutlined />,
      danger: true,
      label: "清除全部浏览器登录态",
      onClick: confirmClearAllSession,
    });
    return items;
  }, [isHttpPage, handleClearSiteSession, confirmClearAllSession]);
  const handleRetry = useCallback(() => {
    patchRef.current({ error: null, loading: true });
    if (!ready) {
      setEnsureToken((token) => token + 1);
      return;
    }
    void navigateWebPreview(state.id, stateRef.current.url || stateRef.current.initialUrl).catch(
      (error) => {
        patchRef.current({ loading: false, error: toUiErrorMessage(error) });
      },
    );
  }, [ready, state.id]);

  const handleToolbarKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && (event.key === "l" || event.key === "L")) {
        event.preventDefault();
        addressInputRef.current?.focus({ cursor: "all" });
        return;
      }
      if (mod && (event.key === "r" || event.key === "R")) {
        event.preventDefault();
        handleReload();
        return;
      }
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        handleBack();
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        handleForward();
      }
    },
    [handleBack, handleForward, handleReload],
  );

  const handleStopAutomation = useCallback(() => {
    if (automationFadeTimerRef.current !== null) {
      window.clearTimeout(automationFadeTimerRef.current);
      automationFadeTimerRef.current = null;
    }
    automationStartedAtRef.current = null;
    setAutomationRunning(false);
    setAutomationStatus(null);
    patchRef.current({ automating: false });
    void cancelWebPreviewAutomation(state.id).catch(() => {});
  }, [state.id]);

  // AI 操作活跃期间按 0.2s 更新实时耗时，反馈顺滑
  useEffect(() => {
    if (!automationStatus) {
      setAutomationElapsedSec(0);
      return;
    }
    const tick = () => {
      if (automationStartedAtRef.current !== null) {
        setAutomationElapsedSec((Date.now() - automationStartedAtRef.current) / 1000);
      }
    };
    tick();
    const timer = window.setInterval(tick, 200);
    return () => window.clearInterval(timer);
  }, [automationStatus]);

  // AI 自动操作活跃期间支持 Esc 一键中止接管
  useEffect(() => {
    if (!isActive || !automationStatus) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && addressDraftRef.current === null) {
        event.preventDefault();
        handleStopAutomation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, automationStatus, handleStopAutomation]);

  const zoomPercent = Math.round(state.zoom * 100);
  const automationLabel = useMemo(() => {
    if (!automationStatus) return null;
    return formatAutomationAction(automationStatus.action, automationStatus.detail);
  }, [automationStatus]);

  const automationTrailMenuItems = useMemo<MenuProps["items"]>(() => {
    if (automationTrail.length === 0) return [];
    const replayableActions = new Set(["click", "fill", "type", "select", "hover", "highlight"]);
    const rows: MenuProps["items"] = automationTrail.map((item) => {
      const targetDetail = item.detail?.trim() || "";
      const canReplay =
        replayableActions.has(item.action) &&
        targetDetail.length > 0 &&
        !targetDetail.includes(" · ");
      return {
        key: `trail-${item.id}`,
        label: (
          <span
            className="app-web-preview-ai-trail-row"
            title={canReplay ? "点击在页面中高亮回放该元素" : undefined}
          >
            <span className="app-web-preview-ai-trail-time">{formatTrailTime(item.ts)}</span>
            <span className="app-web-preview-ai-trail-text">
              {formatAutomationAction(item.action, item.detail)}
            </span>
          </span>
        ),
        disabled: !canReplay,
        onClick: canReplay
          ? () => {
              void automateWebPreview("highlight", {
                tab: `web-preview-${state.id}`,
                target: targetDetail,
                label: formatAutomationAction(item.action, targetDetail),
                durationMs: 2400,
              }).catch(() => {});
            }
          : undefined,
      };
    });
    return [
      {
        key: "trail-header",
        label: `最近 AI 自动操作（${automationTrail.length} 步，点击可回放高亮）`,
        disabled: true,
      },
      { type: "divider" },
      ...rows,
      { type: "divider" },
      {
        key: "trail-clear",
        icon: <DeleteOutlined />,
        label: "清空操作记录",
        onClick: () => setAutomationTrail([]),
      },
    ];
  }, [automationTrail, state.id]);

  return (
    <div
      className={`app-web-preview${automationStatus ? " app-web-preview--automating" : ""}`}
    >
      <div className="app-web-preview-toolbar" onKeyDown={handleToolbarKeyDown}>
        <div className="app-web-preview-nav">
          <Button
            type="text"
            size="small"
            icon={<ArrowLeftOutlined />}
            disabled={!state.canGoBack}
            onClick={handleBack}
            title="后退（⌥←）"
            aria-label="后退"
          />
          <Button
            type="text"
            size="small"
            icon={<ArrowRightOutlined />}
            disabled={!state.canGoForward}
            onClick={handleForward}
            title="前进（⌥→）"
            aria-label="前进"
          />
          {state.loading ? (
            <Button
              type="text"
              size="small"
              icon={<CloseOutlined />}
              onClick={handleStop}
              title="停止加载"
              aria-label="停止加载"
            />
          ) : (
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined />}
              onClick={handleReload}
              title="重新加载（⌘R）"
              aria-label="重新加载"
            />
          )}

        </div>
        <div className="app-web-preview-address">
          <Input
            ref={addressInputRef}
            size="small"
            value={addressDraft ?? (isWebPreviewBlankUrl(state.url) ? "" : state.url)}
            placeholder="输入 URL 或搜索词，回车打开"
            prefix={state.loading ? <LoadingOutlined spin /> : <GlobalOutlined />}
            spellCheck={false}
            autoComplete="off"
            aria-label="网页地址"
            onFocus={(event) => {
              const current = stateRef.current.url;
              setAddressDraft(isWebPreviewBlankUrl(current) ? "" : current);
              event.target.select();
            }}
            onChange={(event) => setAddressDraft(event.target.value)}
            onPressEnter={commitAddress}
            onBlur={() => setAddressDraft(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setAddressDraft(null);
                event.currentTarget.blur();
              }
            }}
          />
        </div>
        <div className="app-web-preview-tools">
          {automationLabel ? (
            <span
              className="app-web-preview-ai-pill"
              title={`AI 正在操作内置浏览器：${automationLabel}`}
              aria-live="polite"
            >
              <span className="app-web-preview-ai-pill-dot" aria-hidden="true" />
              <Dropdown
                menu={{ items: automationTrailMenuItems }}
                trigger={["click"]}
                placement="bottomRight"
                disabled={automationTrail.length === 0}
              >
                <span className="app-web-preview-ai-pill-text app-web-preview-ai-pill-trigger">
                  AI · {automationLabel}
                </span>
              </Dropdown>
              <button
                type="button"
                className="app-web-preview-ai-takeover"
                onClick={handleStopAutomation}
                title="立即中止 AI 操作并接管浏览器（Esc）"
                aria-label="停止并接管浏览器"
              >
                停止
              </button>
            </span>
          ) : automationTrail.length > 0 ? (
            <Dropdown
              menu={{ items: automationTrailMenuItems }}
              trigger={["click"]}
              placement="bottomRight"
            >
              <button
                type="button"
                className="app-web-preview-ai-history-btn"
                title={`查看最近 ${automationTrail.length} 步 AI 自动操作记录`}
                aria-label="AI 操作记录"
              >
                AI · {automationTrail.length}步
              </button>
            </Dropdown>
          ) : null}
          <Button
            type="text"
            size="small"
            icon={<ZoomOutOutlined />}
            disabled={state.zoom <= WEB_PREVIEW_ZOOM_MIN}
            onClick={() => handleZoomBy(-WEB_PREVIEW_ZOOM_STEP)}
            title="缩小"
            aria-label="缩小"
          />
          <button
            type="button"
            className="app-web-preview-zoom-label"
            onClick={handleZoomReset}
            title={isAutoDesktopZoom ? "已自动适配桌面端视口，点击重置为 100%" : "点击重置为 100%"}
            aria-label={`缩放 ${zoomPercent}%，点击重置`}
          >
            {zoomPercent}%
          </button>
          <Button
            type="text"
            size="small"
            icon={<ZoomInOutlined />}
            disabled={state.zoom >= WEB_PREVIEW_ZOOM_MAX}
            onClick={() => handleZoomBy(WEB_PREVIEW_ZOOM_STEP)}
            title="放大"
            aria-label="放大"
          />
          <span className="app-web-preview-toolbar-divider" aria-hidden="true" />
          <Dropdown menu={{ items: sessionMenuItems }} trigger={["click"]} placement="bottomRight">
            <Button
              type="text"
              size="small"
              icon={<SafetyCertificateOutlined />}
              title="登录态管理（已开启持久化）"
              aria-label="登录态管理"
            />
          </Dropdown>
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            onClick={handleCopyLink}
            title="复制链接"
            aria-label="复制链接"
          />
          <Button
            type="text"
            size="small"
            icon={<ExportOutlined />}
            onClick={handleOpenExternal}
            title="在系统浏览器打开"
            aria-label="在系统浏览器打开"
          />
        </div>
      </div>
      {state.loading || automationRunning ? (
        <div
          className={`app-web-preview-progress${automationRunning ? " app-web-preview-progress--ai" : ""}`}
          aria-hidden="true"
        >
          <div className="app-web-preview-progress-bar" />
        </div>
      ) : null}
      <div className="app-web-preview-stage">
        <div
          ref={hostRef}
          className="app-web-preview-host"
          onMouseDown={() => {
            if (isActive) focusWebPreview(state.id);
          }}
        />
        {isBlank ? (
          <BrowserStartPage
            isActive={isActive}
            onNavigate={navigateTo}
            onClearAllSession={handleClearAllSession}
          />
        ) : null}
        {!ready && !state.error && !isBlank ? (
          <div className="app-web-preview-connecting">
            <Spin size="small" />
          </div>
        ) : null}
        {state.error && !isBlank ? (
          <div className="app-web-preview-fallback" role="alert">
            <WarningOutlined className="app-web-preview-fallback-icon" />
            <div className="app-web-preview-fallback-title">页面无法内嵌显示</div>
            <div className="app-web-preview-fallback-detail">{state.error}</div>
            <div className="app-web-preview-fallback-url" title={state.url}>
              {state.url || state.initialUrl}
            </div>
            <div className="app-web-preview-fallback-actions">
              <Button size="small" icon={<ReloadOutlined />} onClick={handleRetry}>
                重试
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<ExportOutlined />}
                onClick={handleOpenExternal}
              >
                在系统浏览器打开
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={handleCopyLink}>
                复制链接
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      {automationLabel ? (
        <div className="app-web-preview-ai-dock" role="status" aria-live="polite">
          <Dropdown
            menu={{ items: automationTrailMenuItems }}
            trigger={["click"]}
            placement="top"
            disabled={automationTrail.length === 0}
          >
            <span
              className="app-web-preview-ai-dock-status"
              title={`点击查看操作记录：${automationLabel}`}
            >
              <span className="app-web-preview-ai-pill-dot" aria-hidden="true" />
              <span className="app-web-preview-ai-dock-text">{automationLabel}</span>
              <span className="app-web-preview-ai-dock-meta">
                {automationTrail.length > 0 ? `第${automationTrail.length}步 · ` : ""}
                {automationElapsedSec.toFixed(1)}s
              </span>
            </span>
          </Dropdown>
          <button
            type="button"
            className="app-web-preview-ai-stop-btn"
            onClick={handleStopAutomation}
            title="立即停止 AI 自动操作并接管浏览器（Esc）"
            aria-label="停止 AI 浏览器操作"
          >
            <span className="app-web-preview-ai-stop-icon" aria-hidden="true" />
            <span>停止</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
