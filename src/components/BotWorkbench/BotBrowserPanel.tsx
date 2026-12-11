import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button, Tooltip } from "antd";
import {
  CloseOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  GlobalOutlined,
  LinkOutlined,
  LoadingOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import { WebPageTabSurface } from "../WebPageTabSurface";
import { destroyWebPreview } from "../../services/webPreviewRuntime";
import {
  createWebPreviewNewTabUrl,
  createWebPreviewTabId,
  isWebPreviewBlankUrl,
  normalizeWebPreviewInput,
  WEB_PREVIEW_ZOOM_DEFAULT,
  webPreviewTabLabel,
  type WebPreviewTabState,
} from "../../utils/webPreviewUrl";

export interface BotBrowserTab {
  key: string;
  state: WebPreviewTabState;
}

function createBotBrowserTab(url: string): BotBrowserTab {
  const id = createWebPreviewTabId();
  const isBlank = isWebPreviewBlankUrl(url);
  return {
    key: `bot-web:${id}`,
    state: {
      id,
      initialUrl: url,
      url,
      title: "",
      loading: !isBlank,
      canGoBack: false,
      canGoForward: false,
      zoom: WEB_PREVIEW_ZOOM_DEFAULT,
      error: null,
    },
  };
}

export interface BotBrowserController {
  open: boolean;
  tabs: BotBrowserTab[];
  activeKey: string | null;
  openUrl: (rawUrl?: string) => void;
  toggleOpen: () => void;
  closePanel: () => void;
  selectTab: (key: string) => void;
  openNewBlankTab: () => void;
  closeTab: (key: string) => void;
  updateTab: (key: string, patch: Partial<WebPreviewTabState>) => void;
}

export function useBotBrowserTabs(): BotBrowserController {
  const [open, setOpen] = useState(false);
  const [tabs, setTabs] = useState<BotBrowserTab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const tabsRef = useRef<BotBrowserTab[]>(tabs);
  tabsRef.current = tabs;

  // 组件卸载时销毁所有残留的原生子 webview，避免孤儿 webview 常驻窗口。
  useEffect(() => {
    return () => {
      for (const tab of tabsRef.current) {
        destroyWebPreview(tab.state.id);
      }
    };
  }, []);

  const openUrl = useCallback((rawUrl?: string) => {
    const trimmed = rawUrl?.trim() ?? "";
    if (!trimmed) {
      setTabs((prev) => {
        if (prev.length > 0) return prev;
        const created = createBotBrowserTab(createWebPreviewNewTabUrl());
        setActiveKey(created.key);
        return [created];
      });
      setOpen(true);
      return;
    }

    const normalized = isWebPreviewBlankUrl(trimmed)
      ? createWebPreviewNewTabUrl()
      : normalizeWebPreviewInput(trimmed) ?? createWebPreviewNewTabUrl();

    setTabs((prev) => {
      if (!isWebPreviewBlankUrl(normalized)) {
        const existing = prev.find(
          (t) => t.state.url === normalized || t.state.initialUrl === normalized,
        );
        if (existing) {
          setActiveKey(existing.key);
          return prev;
        }
      }
      const created = createBotBrowserTab(normalized);
      setActiveKey(created.key);
      return [...prev, created];
    });
    setOpen(true);
  }, []);

  const toggleOpen = useCallback(() => {
    setOpen((prevOpen) => {
      if (prevOpen) return false;
      setTabs((prevTabs) => {
        if (prevTabs.length > 0) {
          setActiveKey((cur) =>
            cur && prevTabs.some((t) => t.key === cur) ? cur : prevTabs[0]!.key,
          );
          return prevTabs;
        }
        const created = createBotBrowserTab(createWebPreviewNewTabUrl());
        setActiveKey(created.key);
        return [created];
      });
      return true;
    });
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
  }, []);

  const openNewBlankTab = useCallback(() => {
    const created = createBotBrowserTab(createWebPreviewNewTabUrl());
    setTabs((prev) => [...prev, created]);
    setActiveKey(created.key);
    setOpen(true);
  }, []);

  const closeTab = useCallback((key: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.key === key);
      if (idx < 0) return prev;
      const target = prev[idx]!;
      destroyWebPreview(target.state.id);
      const next = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      if (next.length === 0) {
        setActiveKey(null);
        setOpen(false);
      } else {
        setActiveKey((cur) => {
          if (cur !== key) return cur;
          const fallback = next[Math.min(idx, next.length - 1)]!;
          return fallback.key;
        });
      }
      return next;
    });
  }, []);

  const updateTab = useCallback((key: string, patch: Partial<WebPreviewTabState>) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.key === key ? { ...tab, state: { ...tab.state, ...patch } } : tab,
      ),
    );
  }, []);

  return {
    open,
    tabs,
    activeKey,
    openUrl,
    toggleOpen,
    closePanel,
    selectTab: setActiveKey,
    openNewBlankTab,
    closeTab,
    updateTab,
  };
}

const DEFAULT_WIDTH_PX = 560;
const MIN_WIDTH_PX = 380;

export interface BotBrowserPanelProps {
  tabs: BotBrowserTab[];
  activeKey: string | null;
  /** 面板处于当前可见工作台且展开时为 true；切去其它工作台（parked）时为 false 以隐藏原生 webview。 */
  visible: boolean;
  onSelectTab: (key: string) => void;
  onNewTab: () => void;
  onOpenUrl: (url: string) => void;
  onCloseTab: (key: string) => void;
  onUpdateTab: (key: string, patch: Partial<WebPreviewTabState>) => void;
  onCiteCurrentPage?: (page: { url: string; title: string }) => void;
  onClose: () => void;
}

export const BotBrowserPanel = memo(function BotBrowserPanel({
  tabs,
  activeKey,
  visible,
  onSelectTab,
  onNewTab,
  onOpenUrl,
  onCloseTab,
  onUpdateTab,
  onCiteCurrentPage,
  onClose,
}: BotBrowserPanelProps) {
  const [widthPx, setWidthPx] = useState<number>(DEFAULT_WIDTH_PX);
  const [expanded, setExpanded] = useState(false);
  const [resizing, setResizing] = useState(false);

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = expanded
        ? Math.round(window.innerWidth * 0.66)
        : widthPx;
      setResizing(true);
      setExpanded(false);

      const onMove = (e: PointerEvent) => {
        const delta = startX - e.clientX;
        const maxWidth = Math.max(MIN_WIDTH_PX, Math.round(window.innerWidth * 0.76));
        const next = Math.min(maxWidth, Math.max(MIN_WIDTH_PX, startWidth + delta));
        setWidthPx(next);
      };
      const onUp = () => {
        setResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [expanded, widthPx],
  );

  const handleTabCloseClick = useCallback(
    (key: string, event: ReactMouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      onCloseTab(key);
    },
    [onCloseTab],
  );

  const resolvedActiveKey =
    activeKey && tabs.some((t) => t.key === activeKey) ? activeKey : tabs[0]?.key ?? null;
  const activeTab = tabs.find((t) => t.key === resolvedActiveKey) ?? null;
  const activePageUrl =
    activeTab && !isWebPreviewBlankUrl(activeTab.state.url) ? activeTab.state.url.trim() : "";

  return (
    <aside
      className={`bot-browser-panel${expanded ? " bot-browser-panel--expanded" : ""}${
        resizing ? " bot-browser-panel--resizing" : ""
      }`}
      style={expanded ? undefined : { width: `${widthPx}px` }}
      aria-label="Bot 内置浏览器"
    >
      <div
        className="bot-browser-panel__resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整内置浏览器宽度"
        onPointerDown={handleResizeStart}
      />

      <div className="bot-browser-panel__tabbar">
        <div className="bot-browser-panel__tabs" role="tablist">
          {tabs.map((tab) => {
            const isActive = tab.key === resolvedActiveKey;
            const label = webPreviewTabLabel(tab.state);
            return (
              <div
                key={tab.key}
                role="tab"
                aria-selected={isActive}
                className={`bot-browser-tab${isActive ? " bot-browser-tab--active" : ""}`}
                onClick={() => onSelectTab(tab.key)}
                title={tab.state.url || label}
              >
                <span className="bot-browser-tab__icon">
                  {tab.state.loading ? <LoadingOutlined spin /> : <GlobalOutlined />}
                </span>
                <span className="bot-browser-tab__label">{label}</span>
                <button
                  type="button"
                  className="bot-browser-tab__close"
                  aria-label={`关闭标签页 ${label}`}
                  onClick={(e) => handleTabCloseClick(tab.key, e)}
                >
                  <CloseOutlined />
                </button>
              </div>
            );
          })}
          <Tooltip title="新建标签页">
            <Button
              type="text"
              size="small"
              icon={<PlusOutlined />}
              aria-label="新建浏览器标签页"
              className="bot-browser-panel__add-btn"
              onClick={onNewTab}
            />
          </Tooltip>
        </div>

        <div className="bot-browser-panel__actions">
          {onCiteCurrentPage && activePageUrl && (
            <Tooltip title="把当前网页标题与链接引用到 Bot 输入框">
              <Button
                type="text"
                size="small"
                icon={<LinkOutlined />}
                aria-label="引用当前网页到对话"
                onClick={() =>
                  onCiteCurrentPage({
                    url: activePageUrl,
                    title: activeTab?.state.title?.trim() || webPreviewTabLabel(activeTab!.state),
                  })
                }
              >
                引用网页
              </Button>
            </Tooltip>
          )}
          <Tooltip title={expanded ? "恢复默认宽度" : "宽屏查看"}>
            <Button
              type="text"
              size="small"
              icon={expanded ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
              aria-label={expanded ? "恢复浏览器宽度" : "宽屏查看浏览器"}
              onClick={() => setExpanded((v) => !v)}
            />
          </Tooltip>
          <Tooltip title="收起内置浏览器（保留已打开网页）">
            <Button
              type="text"
              size="small"
              icon={<CloseOutlined />}
              aria-label="收起内置浏览器"
              onClick={onClose}
            />
          </Tooltip>
        </div>
      </div>

      <div className="bot-browser-panel__body">
        {tabs.map((tab) => {
          const isTabActive = tab.key === resolvedActiveKey;
          return (
            <div
              key={tab.key}
              className={`bot-browser-panel__surface${
                isTabActive ? " bot-browser-panel__surface--active" : ""
              }`}
              aria-hidden={!isTabActive}
            >
              <WebPageTabSurface
                relativePath={tab.key}
                state={tab.state}
                isActive={visible && isTabActive}
                onStateChange={onUpdateTab}
                onOpenUrl={onOpenUrl}
                onCloseTab={onCloseTab}
              />
            </div>
          );
        })}
      </div>
    </aside>
  );
});
