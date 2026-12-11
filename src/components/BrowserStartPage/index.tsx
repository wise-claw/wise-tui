import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type FormEvent,
} from "react";
import { Button, Input, Popconfirm, Popover, Segmented, Slider, Switch, message, type InputRef } from "antd";
import {
  ArrowRightOutlined,
  CheckOutlined,
  CloseOutlined,
  CompassOutlined,
  DeleteOutlined,
  GlobalOutlined,
  HistoryOutlined,
  AppstoreOutlined,
  PlusOutlined,
  SettingOutlined,
  SwapOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import {
  BROWSER_SEARCH_ENGINES,
  BROWSER_START_PAGE_DEFAULT_SETTINGS,
  browserShortcutHue,
  clearBrowserHistory,
  formatBrowserVisitTime,
  loadBrowserHistory,
  loadBrowserShortcuts,
  loadBrowserStartPageSettings,
  resolveStartPageInput,
  saveBrowserShortcuts,
  saveBrowserStartPageSettings,
  type BrowserShortcut,
  type BrowserStartPageSettings,
} from "../../services/browserStartPage";
import { normalizeWebPreviewInput, webPreviewHostname } from "../../utils/webPreviewUrl";
import { useSecondTickNow } from "../../stores/secondTickStore";
import "./BrowserStartPage.css";

interface BrowserStartPageProps {
  isActive: boolean;
  onNavigate: (url: string) => void;
  onClearAllSession?: () => Promise<void> | void;
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

function greetingFor(hour: number): string {
  if (hour < 5) return "夜深了";
  if (hour < 9) return "早上好";
  if (hour < 12) return "上午好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

const BrowserStartClock = memo(function BrowserStartClock({ isActive }: { isActive: boolean }) {
  const liveNow = useSecondTickNow(isActive);
  const clock = new Date(isActive ? liveNow : Date.now());
  return (
    <div className="bsp-clock bsp-reveal" style={{ animationDelay: "60ms" }}>
      <div className="bsp-time">
        {pad2(clock.getHours())}:{pad2(clock.getMinutes())}
        <span className="bsp-time-seconds">{pad2(clock.getSeconds())}</span>
      </div>
      <div className="bsp-date">
        <span className="bsp-greeting">{greetingFor(clock.getHours())}</span>
        {clock.getMonth() + 1}月{clock.getDate()}日 · 星期{WEEKDAY_LABELS[clock.getDay()]}
      </div>
    </div>
  );
});

export function BrowserStartPage({
  isActive,
  onNavigate,
  onClearAllSession,
}: BrowserStartPageProps) {
  const [settings, setSettings] = useState(loadBrowserStartPageSettings);
  const [shortcuts, setShortcuts] = useState(loadBrowserShortcuts);
  const [history, setHistory] = useState(loadBrowserHistory);
  const [historyNow, setHistoryNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [addName, setAddName] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const searchRef = useRef<InputRef | null>(null);

  useEffect(() => {
    if (isActive) searchRef.current?.focus({ preventScroll: true });
  }, [isActive]);

  useEffect(() => {
    if (!isActive) return;
    setHistory(loadBrowserHistory());
    setHistoryNow(Date.now());
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setHistoryNow(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  const updateSettings = useCallback((patch: Partial<BrowserStartPageSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveBrowserStartPageSettings(next);
      return next;
    });
  }, []);

  const updateShortcuts = useCallback((next: BrowserShortcut[]) => {
    setShortcuts(next);
    saveBrowserShortcuts(next);
  }, []);

  const engine =
    BROWSER_SEARCH_ENGINES.find((item) => item.id === settings.engine) ?? BROWSER_SEARCH_ENGINES[0]!;

  const handleSearch = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const target = resolveStartPageInput(query, settings.engine);
      if (!target) {
        message.warning("输入网址或搜索词后回车");
        return;
      }
      setQuery("");
      onNavigate(target);
    },
    [query, settings.engine, onNavigate],
  );

  const handleCycleEngine = useCallback(() => {
    const index = BROWSER_SEARCH_ENGINES.findIndex((item) => item.id === settings.engine);
    const next = BROWSER_SEARCH_ENGINES[(index + 1) % BROWSER_SEARCH_ENGINES.length]!;
    updateSettings({ engine: next.id });
  }, [settings.engine, updateSettings]);

  const handleAddShortcut = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const normalized = normalizeWebPreviewInput(addUrl);
      if (!normalized || !/^https?:\/\//i.test(normalized)) {
        setAddError("请输入有效的 http(s) 网址");
        return;
      }
      if (shortcuts.some((item) => item.url === normalized)) {
        setAddError("该网址已在快捷访问中");
        return;
      }
      const name = addName.trim() || webPreviewHostname(normalized);
      updateShortcuts([
        ...shortcuts,
        {
          id: `s-${Date.now().toString(36)}`,
          name: name.slice(0, 24),
          url: normalized,
          hue: browserShortcutHue(normalized),
        },
      ]);
      setAdding(false);
      setAddName("");
      setAddUrl("");
      setAddError(null);
    },
    [addName, addUrl, shortcuts, updateShortcuts],
  );

  const handleDragOver = useCallback(
    (event: DragEvent, overId: string) => {
      event.preventDefault();
      if (!dragId || dragId === overId) return;
      setShortcuts((prev) => {
        const from = prev.findIndex((item) => item.id === dragId);
        const to = prev.findIndex((item) => item.id === overId);
        if (from < 0 || to < 0) return prev;
        const next = [...prev];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved!);
        return next;
      });
    },
    [dragId],
  );

  const handleDragEnd = useCallback(() => {
    setDragId(null);
    setShortcuts((prev) => {
      saveBrowserShortcuts(prev);
      return prev;
    });
  }, []);

  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
  const modKey = isMac ? "⌘" : "Ctrl+";

  const customizePanel = (
    <div className="bsp-customize">
      <div className="bsp-customize-row">
        <span>搜索引擎</span>
        <Segmented
          size="small"
          value={settings.engine}
          options={BROWSER_SEARCH_ENGINES.map((item) => ({ label: item.label, value: item.id }))}
          onChange={(value) => updateSettings({ engine: value as BrowserStartPageSettings["engine"] })}
        />
      </div>
      <div className="bsp-customize-row">
        <span>背景氛围</span>
        <Segmented
          size="small"
          value={settings.backdrop}
          options={[
            { label: "极光", value: "aurora" },
            { label: "星尘", value: "stardust" },
            { label: "素净", value: "calm" },
          ]}
          onChange={(value) => updateSettings({ backdrop: value as BrowserStartPageSettings["backdrop"] })}
        />
      </div>
      <div className="bsp-customize-col">
        <span>主题色相 · {settings.accentHue}°</span>
        <Slider
          className="bsp-hue-slider"
          min={0}
          max={360}
          value={settings.accentHue}
          tooltip={{ open: false }}
          onChange={(value) => updateSettings({ accentHue: value })}
        />
      </div>
      <div className="bsp-customize-row">
        <span>页面动效</span>
        <Switch size="small" checked={settings.motion} onChange={(checked) => updateSettings({ motion: checked })} />
      </div>
      <div className="bsp-customize-row">
        <span>显示时钟</span>
        <Switch size="small" checked={settings.showClock} onChange={(checked) => updateSettings({ showClock: checked })} />
      </div>
      <div className="bsp-customize-row">
        <span>显示快捷访问</span>
        <Switch size="small" checked={settings.showShortcuts} onChange={(checked) => updateSettings({ showShortcuts: checked })} />
      </div>
      <div className="bsp-customize-row">
        <span>显示最近访问</span>
        <Switch size="small" checked={settings.showHistory} onChange={(checked) => updateSettings({ showHistory: checked })} />
      </div>
      {onClearAllSession ? (
        <div className="bsp-customize-row">
          <span>登录态持久化 · 已开启</span>
          <Popconfirm
            title="清除全部内嵌浏览器登录态？"
            description="仅清理 Wise 浏览器的网站 Cookie 与缓存，不影响主应用数据。"
            okText="清除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => onClearAllSession()}
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />}>
              清除
            </Button>
          </Popconfirm>
        </div>
      ) : null}
      <Button
        size="small"
        icon={<UndoOutlined />}
        onClick={() => updateSettings({ ...BROWSER_START_PAGE_DEFAULT_SETTINGS })}
      >
        恢复默认
      </Button>
    </div>
  );

  return (
    <div
      className="bsp"
      data-backdrop={settings.backdrop}
      data-motion={settings.motion ? "on" : "off"}
      style={{ "--bsp-hue": settings.accentHue } as CSSProperties}
    >
      <div className="bsp-ambient" aria-hidden>
        <div className="bsp-ambient-a" />
        <div className="bsp-ambient-b" />
        <div className="bsp-ambient-c" />
        <div className="bsp-ambient-stars" />
        <div className="bsp-ambient-grid" />
        <div className="bsp-ambient-grain" />
      </div>
      <div className="bsp-scroll">
        <div className="bsp-content">
        <div className="bsp-top bsp-reveal">
          <span className="bsp-brand">
            <span className="bsp-brand-mark">
              <CompassOutlined />
            </span>
            Wise 浏览
          </span>
          <Popover trigger="click" placement="bottomRight" content={customizePanel}>
            <Button size="small" icon={<SettingOutlined />} className="bsp-customize-btn">
              自定义
            </Button>
          </Popover>
        </div>

        {settings.showClock ? <BrowserStartClock isActive={isActive} /> : null}

        <form className="bsp-search bsp-reveal" style={{ animationDelay: "120ms" }} onSubmit={handleSearch}>
          <button
            type="button"
            className="bsp-engine"
            onClick={handleCycleEngine}
            title="点击切换搜索引擎"
            aria-label={`搜索引擎 ${engine.label}，点击切换`}
          >
            <GlobalOutlined />
            {engine.label}
            <SwapOutlined className="bsp-engine-swap" />
          </button>
          <Input
            ref={searchRef}
            className="bsp-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="输入网址直达，或搜索词回车"
            spellCheck={false}
            autoComplete="off"
            aria-label="搜索或输入网址"
          />
          <Button type="primary" className="bsp-search-go" htmlType="submit" icon={<ArrowRightOutlined />}>
            打开
          </Button>
        </form>

        {settings.showShortcuts ? (
          <section className="bsp-section bsp-reveal" style={{ animationDelay: "180ms" }}>
            <header className="bsp-section-head">
              <AppstoreOutlined className="bsp-section-icon" />
              快捷访问
              <span className="bsp-section-count">{shortcuts.length}</span>
              <span className="bsp-section-spacer" />
              <Button
                size="small"
                type="text"
                icon={<PlusOutlined />}
                onClick={() => {
                  setAdding((prev) => !prev);
                  setAddError(null);
                }}
              >
                添加
              </Button>
            </header>
            <div className="bsp-tiles">
              {shortcuts.map((shortcut) => (
                <div
                  key={shortcut.id}
                  className="bsp-tile"
                  data-dragging={dragId === shortcut.id ? "true" : undefined}
                  style={{ "--tile-hue": shortcut.hue } as CSSProperties}
                  draggable
                  onDragStart={(event) => {
                    setDragId(shortcut.id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", shortcut.id);
                  }}
                  onDragOver={(event) => handleDragOver(event, shortcut.id)}
                  onDragEnd={handleDragEnd}
                  onDrop={(event) => event.preventDefault()}
                  onClick={() => onNavigate(shortcut.url)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onNavigate(shortcut.url);
                    }
                  }}
                  role="link"
                  tabIndex={0}
                  title={shortcut.url}
                >
                  <button
                    type="button"
                    className="bsp-tile-remove"
                    aria-label={`删除 ${shortcut.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      updateShortcuts(shortcuts.filter((item) => item.id !== shortcut.id));
                    }}
                  >
                    <CloseOutlined />
                  </button>
                  <span className="bsp-tile-avatar" aria-hidden>
                    {shortcut.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="bsp-tile-name">{shortcut.name}</span>
                  <span className="bsp-tile-host">{webPreviewHostname(shortcut.url)}</span>
                </div>
              ))}
              {adding ? (
                <form className="bsp-add-card" onSubmit={handleAddShortcut}>
                  <Input
                    size="small"
                    value={addName}
                    onChange={(event) => setAddName(event.target.value)}
                    placeholder="名称（可选）"
                    maxLength={24}
                    aria-label="快捷方式名称"
                  />
                  <Input
                    size="small"
                    value={addUrl}
                    onChange={(event) => {
                      setAddUrl(event.target.value);
                      setAddError(null);
                    }}
                    placeholder="https://…"
                    spellCheck={false}
                    aria-label="快捷方式网址"
                    autoFocus
                  />
                  {addError ? <span className="bsp-add-error">{addError}</span> : null}
                  <span className="bsp-add-actions">
                    <Button size="small" type="primary" htmlType="submit" icon={<CheckOutlined />}>
                      保存
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        setAdding(false);
                        setAddError(null);
                      }}
                    >
                      取消
                    </Button>
                  </span>
                </form>
              ) : (
                <button
                  type="button"
                  className="bsp-tile bsp-tile-add"
                  onClick={() => {
                    setAdding(true);
                    setAddError(null);
                  }}
                >
                  <span className="bsp-tile-avatar bsp-tile-avatar-add" aria-hidden>
                    <PlusOutlined />
                  </span>
                  <span className="bsp-tile-name">添加</span>
                </button>
              )}
            </div>
          </section>
        ) : null}

        {settings.showHistory ? (
          <section className="bsp-section bsp-reveal" style={{ animationDelay: "240ms" }}>
            <header className="bsp-section-head">
              <HistoryOutlined className="bsp-section-icon" />
              最近访问
              <span className="bsp-section-spacer" />
              {history.length > 0 ? (
                <Popconfirm
                  title="清空最近访问？"
                  okText="清空"
                  cancelText="取消"
                  onConfirm={() => {
                    clearBrowserHistory();
                    setHistory([]);
                  }}
                >
                  <Button size="small" type="text" icon={<DeleteOutlined />}>
                    清空
                  </Button>
                </Popconfirm>
              ) : null}
            </header>
            {history.length === 0 ? (
              <div className="bsp-history-empty">暂无访问记录，打开一个网页试试</div>
            ) : (
              <div className="bsp-history">
                {history.slice(0, 6).map((visit) => (
                  <button
                    key={visit.url}
                    type="button"
                    className="bsp-history-row"
                    style={{ "--tile-hue": browserShortcutHue(visit.url) } as CSSProperties}
                    onClick={() => onNavigate(visit.url)}
                    title={visit.url}
                  >
                    <span className="bsp-history-avatar" aria-hidden>
                      {(visit.title || webPreviewHostname(visit.url)).slice(0, 1).toUpperCase()}
                    </span>
                    <span className="bsp-history-main">
                      <span className="bsp-history-title">{visit.title || webPreviewHostname(visit.url)}</span>
                      <span className="bsp-history-meta">
                        {webPreviewHostname(visit.url)} · {formatBrowserVisitTime(visit.visitedAt, historyNow)}
                      </span>
                    </span>
                    <ArrowRightOutlined className="bsp-history-go" />
                  </button>
                ))}
              </div>
            )}
          </section>
        ) : null}

        <footer className="bsp-foot bsp-reveal" style={{ animationDelay: "300ms" }}>
          <span>
            <kbd>{modKey}L</kbd> 地址栏
          </span>
          <span>
            <kbd>⌥←</kbd> 后退
          </span>
          <span>
            <kbd>⌥→</kbd> 前进
          </span>
          <span>
            <kbd>{modKey}R</kbd> 刷新
          </span>
        </footer>
        </div>
      </div>
    </div>
  );
}
