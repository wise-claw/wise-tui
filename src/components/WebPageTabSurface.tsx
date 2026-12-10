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
  CheckOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  ExportOutlined,
  FieldTimeOutlined,
  GlobalOutlined,
  LoadingOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  WarningOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from "@ant-design/icons";
import {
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
  formatWebPreviewAutoRefreshLabel,
  isWebPreviewBlankUrl,
  normalizeWebPreviewAutoRefreshSeconds,
  normalizeWebPreviewInput,
  WEB_PREVIEW_AUTO_REFRESH_PRESETS,
  WEB_PREVIEW_ZOOM_DEFAULT,
  WEB_PREVIEW_ZOOM_MAX,
  WEB_PREVIEW_ZOOM_MIN,
  WEB_PREVIEW_ZOOM_STEP,
  type WebPreviewTabState,
} from "../utils/webPreviewUrl";
import {
  consumePendingWebPreviewAutoRefresh,
  registerWebPreviewSurface,
} from "../services/webPreviewControl";
import { openExternalUrl } from "../services/openExternal";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import { BrowserStartPage } from "./BrowserStartPage";
import { recordBrowserVisit, updateBrowserVisitTitle } from "../services/browserStartPage";

/** 活跃 tab 的状态轮询间隔：兜底 SPA 标题 / 历史可用性（事件可能漏）。 */
const WEB_PREVIEW_STATE_POLL_MS = 1200;
const MAX_AUTOMATION_TRAIL = 12;

const AUTOMATION_ACTION_LABELS: Record<string, string> = {
  open: "打开页面",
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
  const [automationTrail, setAutomationTrail] = useState<AutomationTrailEntry[]>([]);
  const trailSeqRef = useRef(0);
  const automationFadeTimerRef = useRef<number | null>(null);
  const autoRefreshSeconds =
    normalizeWebPreviewAutoRefreshSeconds(state.autoRefreshIntervalSeconds) ?? null;
  const [autoRefreshRemaining, setAutoRefreshRemaining] = useState<number | null>(
    autoRefreshSeconds,
  );
  const autoRefreshCountdownRef = useRef<number | null>(autoRefreshSeconds);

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

  // 后端导航 / 页面加载 / 标题 / 新窗口事件 → tab 状态。
  useEffect(() => {
    return subscribeWebPreview(state.id, (event) => {
      switch (event.type) {
        case "navigation":
          patchRef.current({
            url: event.url,
            canGoBack: event.canGoBack,
            canGoForward: event.canGoForward,
          });
          if (/^https?:\/\//i.test(event.url)) recordBrowserVisit(event.url);
          break;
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
            setAutomationStatus({ action: event.action, detail: event.detail });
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
            automationFadeTimerRef.current = window.setTimeout(() => {
              automationFadeTimerRef.current = null;
              setAutomationStatus(null);
            }, 900);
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
        const zoom = stateRef.current.zoom;
        if (zoom !== WEB_PREVIEW_ZOOM_DEFAULT) {
          void setWebPreviewZoom(state.id, zoom).catch(() => {});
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

  // 活跃且原生 webview 可见时按帧比对几何：祖先布局变化（输入区增高、横幅出现）可能只改位置不改尺寸，
  // ResizeObserver 捕捉不到；非活跃、起始页（blank）、错误回退或窗口隐藏时暂停 rAF，避免后台空转。
  useEffect(() => {
    if (!isActive || !ready || isBlank || Boolean(state.error)) return;
    let raf = 0;
    const stopLoop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    const loop = () => {
      raf = 0;
      if (!isActiveRef.current || (typeof document !== "undefined" && document.hidden)) return;
      syncBoundsRef.current?.();
      raf = requestAnimationFrame(loop);
    };
    const startLoop = () => {
      if (raf || (typeof document !== "undefined" && document.hidden)) return;
      raf = requestAnimationFrame(loop);
    };
    const onVisibilityChange = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };
    startLoop();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopLoop();
    };
  }, [state.id, isActive, ready, isBlank, state.error]);

  // 可见性 = tab 激活 × 子 webview 就绪 × 无错误回退（浮层遮挡由运行时守卫另行压制）。
  // 错误回退盖在宿主上，但原生层永远压在 DOM 之上，出错时必须把子 webview 藏起来。
  // 新标签页（blank）隐藏原生 webview，露出 DOM 起始页。
  useEffect(() => {
    setWebPreviewVisible(state.id, isActive && ready && !state.error && !isBlank);
  }, [state.id, isActive, ready, state.error, isBlank]);

  // 活跃且处于真实网页时低频轮询页面状态，兜底事件漏报（SPA 标题、历史可用性）。
  useEffect(() => {
    if (!isActive || !ready || isBlank || Boolean(state.error)) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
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
    if (autoRefreshSeconds && autoRefreshSeconds > 0) {
      autoRefreshCountdownRef.current = autoRefreshSeconds;
      setAutoRefreshRemaining(autoRefreshSeconds);
    }
    patchRef.current({ loading: true, error: null });
    void reloadWebPreview(state.id).catch((error) => {
      patchRef.current({ loading: false, error: toUiErrorMessage(error) });
    });
  }, [autoRefreshSeconds, state.id]);
  const handleReloadRef = useRef(handleReload);
  handleReloadRef.current = handleReload;

  const setAutoRefreshSeconds = useCallback((nextSeconds: number | null) => {
    const normalized = normalizeWebPreviewAutoRefreshSeconds(nextSeconds) ?? null;
    patchRef.current({ autoRefreshIntervalSeconds: normalized });
    autoRefreshCountdownRef.current = normalized;
    setAutoRefreshRemaining(normalized);
  }, []);

  // 注册到跨面板控制注册表，支持 `wise reload` / `wise open --reload --interval` 无感触发。
  useEffect(() => {
    const pending =
      consumePendingWebPreviewAutoRefresh(stateRef.current.url) ??
      consumePendingWebPreviewAutoRefresh(stateRef.current.initialUrl);
    if (pending !== undefined) {
      setAutoRefreshSeconds(pending);
    }
    return registerWebPreviewSurface({
      tabId: state.id,
      getUrl: () => stateRef.current.url,
      getInitialUrl: () => stateRef.current.initialUrl,
      isActive: () => isActiveRef.current,
      reload: () => {
        if (!readyRef.current || isWebPreviewBlankUrl(stateRef.current.url)) return;
        handleReloadRef.current();
      },
      setAutoRefreshSeconds,
    });
  }, [state.id, setAutoRefreshSeconds]);

  // 定时自动刷新倒计时：页面就绪、非新标签页、无错误且窗口可见时按秒倒计时并在归零时刷新。
  useEffect(() => {
    if (!autoRefreshSeconds || !ready || isBlank || Boolean(state.error)) {
      autoRefreshCountdownRef.current = autoRefreshSeconds;
      setAutoRefreshRemaining(autoRefreshSeconds);
      return;
    }
    autoRefreshCountdownRef.current = autoRefreshSeconds;
    setAutoRefreshRemaining(autoRefreshSeconds);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (stateRef.current.loading) return;
      const next = (autoRefreshCountdownRef.current ?? autoRefreshSeconds) - 1;
      if (next <= 0) {
        autoRefreshCountdownRef.current = autoRefreshSeconds;
        setAutoRefreshRemaining(autoRefreshSeconds);
        handleReloadRef.current();
      } else {
        autoRefreshCountdownRef.current = next;
        setAutoRefreshRemaining(next);
      }
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [autoRefreshSeconds, ready, isBlank, state.error]);

  const autoRefreshMenuItems = useMemo<MenuProps["items"]>(() => {
    const presetItems: MenuProps["items"] = WEB_PREVIEW_AUTO_REFRESH_PRESETS.map((secs) => {
      const text = secs < 60 ? `每 ${secs} 秒` : `每 ${secs / 60} 分钟`;
      const selected = autoRefreshSeconds === secs;
      return {
        key: `interval-${secs}`,
        icon: selected ? <CheckOutlined /> : undefined,
        label: text,
        onClick: () => setAutoRefreshSeconds(secs),
      };
    });
    const isCustom =
      autoRefreshSeconds !== null &&
      !(WEB_PREVIEW_AUTO_REFRESH_PRESETS as readonly number[]).includes(autoRefreshSeconds);
    return [
      {
        key: "interval-off",
        icon: autoRefreshSeconds === null ? <CheckOutlined /> : undefined,
        label: "关闭自动刷新",
        onClick: () => setAutoRefreshSeconds(null),
      },
      { type: "divider" },
      ...(isCustom
        ? [
            {
              key: `interval-custom-${autoRefreshSeconds}`,
              icon: <CheckOutlined />,
              label: `自定义：每 ${autoRefreshSeconds} 秒`,
              disabled: true,
            },
          ]
        : []),
      ...presetItems,
      { type: "divider" },
      {
        key: "reload-now",
        icon: <ReloadOutlined />,
        label: "立即刷新一次",
        disabled: isBlank,
        onClick: () => handleReloadRef.current(),
      },
    ];
  }, [autoRefreshSeconds, isBlank, setAutoRefreshSeconds]);
  const handleStop = useCallback(() => {
    void stopWebPreview(state.id).catch(() => {});
    patchRef.current({ loading: false });
  }, [state.id]);
  const handleZoomBy = useCallback(
    (delta: number) => {
      const next = clampWebPreviewZoom(stateRef.current.zoom + delta);
      patchRef.current({ zoom: next });
      void setWebPreviewZoom(state.id, next).catch(() => {});
    },
    [state.id],
  );
  const handleZoomReset = useCallback(() => {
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

  const zoomPercent = Math.round(state.zoom * 100);
  const automationLabel = useMemo(() => {
    if (!automationStatus) return null;
    return formatAutomationAction(automationStatus.action, automationStatus.detail);
  }, [automationStatus]);

  const automationTrailMenuItems = useMemo<MenuProps["items"]>(() => {
    if (automationTrail.length === 0) return [];
    const rows: MenuProps["items"] = automationTrail.map((item) => ({
      key: `trail-${item.id}`,
      label: (
        <span className="app-web-preview-ai-trail-row">
          <span className="app-web-preview-ai-trail-time">{formatTrailTime(item.ts)}</span>
          <span className="app-web-preview-ai-trail-text">
            {formatAutomationAction(item.action, item.detail)}
          </span>
        </span>
      ),
      disabled: true,
    }));
    return [
      {
        key: "trail-header",
        label: `最近 AI 自动操作（${automationTrail.length} 步）`,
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
  }, [automationTrail]);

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
          <Dropdown
            menu={{ items: autoRefreshMenuItems }}
            trigger={["click"]}
            placement="bottomLeft"
            disabled={isBlank}
          >
            <button
              type="button"
              disabled={isBlank}
              className={`app-web-preview-auto-refresh-btn${
                autoRefreshSeconds ? " app-web-preview-auto-refresh-btn--active" : ""
              }`}
              title={
                autoRefreshSeconds
                  ? `自动刷新中：每 ${autoRefreshSeconds} 秒（剩余 ${autoRefreshRemaining ?? autoRefreshSeconds} 秒）`
                  : "自动刷新（已关闭）"
              }
              aria-label={
                autoRefreshSeconds
                  ? `自动刷新中，每 ${autoRefreshSeconds} 秒`
                  : "设置自动刷新"
              }
            >
              <FieldTimeOutlined />
              {autoRefreshSeconds ? (
                <span className="app-web-preview-auto-refresh-badge">
                  {formatWebPreviewAutoRefreshLabel(
                    autoRefreshRemaining ?? autoRefreshSeconds,
                  )}
                </span>
              ) : null}
            </button>
          </Dropdown>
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
                onClick={() => {
                  setAutomationStatus(null);
                  void cancelWebPreviewAutomation(state.id).catch(() => {});
                }}
                title="立即中止 AI 操作并接管浏览器"
                aria-label="接管浏览器"
              >
                接管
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
            title="点击重置为 100%"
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
      {state.loading ? (
        <div className="app-web-preview-progress" aria-hidden="true">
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
    </div>
  );
}
