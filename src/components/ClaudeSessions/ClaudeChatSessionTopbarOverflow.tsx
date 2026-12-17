import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import {
  WISE_THEME_MODES,
  WISE_THEME_MODE_LABELS,
  WISE_THEME_SKINS,
  WISE_THEME_SKIN_META,
  isWiseThemeMode,
  isWiseThemeSkin,
} from "../../constants/appTheme";
import { setAppThemeMode, setAppThemeSkin, useAppTheme } from "../../stores/appThemeStore";
import { ThemeSkinMenuLabel } from "../AppearanceThemeToggle";
import { PageMonitorTopbarTrigger } from "../ChromeDevtoolsMonitor";
import { BrowserAutomationTopbarTrigger } from "../BrowserAutomation/BrowserAutomationTopbarTrigger";
import { ComputerUseSettingsTrigger } from "../ComputerUseMcpSection/ComputerUseSettingsTrigger";
import { Dropdown, message, Modal, Spin, type MenuProps } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { memo, Suspense, useCallback, useContext, useMemo, useState } from "react";
import type { ClaudeSession } from "../../types";
import { PANE_COUNT_OPTIONS, type PaneCount } from "../../constants/mainLayoutWidths";
import { useFileTreeOpenOnRight } from "../../hooks/useFileTreeOpenOnRight";
import { saveFileTreeOpenInNewPaneToStore } from "../../services/wiseDefaultConfigStore";
import { SessionDataLinkTopbarTrigger } from "./SessionDataLinkTopbarTrigger";
import {
  SessionFeedbackLoopTopbarTrigger,
  type SessionFeedbackLoopTopbarTriggerProps,
} from "./SessionFeedbackLoopTopbarTrigger";
import { topbarOverflowMenuIcon, type SessionTopbarOverflowPanel } from "./topbarOverflowMenuIcons";
import { toggleFloatingSession, useFloatingSessionOpen } from "../../stores/floatingSessionStore";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import { WEB_PREVIEW_NEW_TAB_URL } from "../../utils/webPreviewUrl";
import { lazyWithRetry } from "../../utils/lazyWithRetry";

const AppShortcutsPopoverBodyLazy = lazyWithRetry(() =>
  import("../AppShortcutsPopoverBody").then((module) => ({ default: module.AppShortcutsPopoverBody })),
);

export type { SessionTopbarOverflowPanel };

function IconMoreGrid() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.25" stroke="currentColor" strokeWidth="1.8" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.25" stroke="currentColor" strokeWidth="1.8" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.25" stroke="currentColor" strokeWidth="1.8" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.25" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

export interface ClaudeChatSessionTopbarOverflowProps {
  executionEngine?: SessionExecutionEngine;
  /** 与主会话顶栏 OpenApp / LLM 代理一致的仓库目录 */
  repositoryPath: string;
  repositoryId?: number | null;
  browserToolsEnabled?: boolean;
  themeEnabled?: boolean;
  mainSessionForDataLink: ClaudeSession | null;
  onSessionInsightsAiAnalysis?: (prompt: string) => void | Promise<void>;
  onDispatchSessionFeedbackLoop?: SessionFeedbackLoopTopbarTriggerProps["onDispatchSessionFeedbackLoop"];
  getClaudeSessions?: () => readonly ClaudeSession[];
  paneCount?: PaneCount;
  paneChangeInFlight?: boolean;
  onChangePaneCount?: (count: PaneCount) => void;
  /** 本 overflow 所在屏索引：打开网页等操作只作用于当前屏，不回落第一屏。 */
  paneIndex?: number;
  terminalActive?: boolean;
  onToggleTerminal?: () => void;
  /** 窗口级「浮窗会话」入口（仅第一屏）；从顶栏收进更多菜单。 */
  floatingSessionEnabled?: boolean;
}

export const ClaudeChatSessionTopbarOverflow = memo(function ClaudeChatSessionTopbarOverflow({
  repositoryPath,
  repositoryId,
  browserToolsEnabled = false,
  themeEnabled = false,
  mainSessionForDataLink,
  onSessionInsightsAiAnalysis,
  onDispatchSessionFeedbackLoop,
  getClaudeSessions,
  paneCount = 1,
  paneChangeInFlight = false,
  onChangePaneCount,
  paneIndex = 0,
  terminalActive = false,
  onToggleTerminal,
  floatingSessionEnabled = false,
}: ClaudeChatSessionTopbarOverflowProps) {
  const { mode: themeMode, skin: themeSkin, dark: themeDark } = useAppTheme();
  const floatingSessionOpen = useFloatingSessionOpen();
  const [menuOpen, setMenuOpen] = useState(false);
  const [shortcutsGuideOpen, setShortcutsGuideOpen] = useState(false);
  const [activePanel, setActivePanel] = useState<SessionTopbarOverflowPanel | null>(null);
  const filesOpenOnRight = useFileTreeOpenOnRight();
  const [savingAttachmentPlacement, setSavingAttachmentPlacement] = useState(false);
  const openWebPageFile = useContext(RepositoryFileEditorOpenFileContext);

  const saveAttachmentPlacement = useCallback(async (openOnRight: boolean) => {
    if (openOnRight === filesOpenOnRight || savingAttachmentPlacement) return;
    setSavingAttachmentPlacement(true);
    try {
      await saveFileTreeOpenInNewPaneToStore(openOnRight);
    } catch (error) {
      message.error(`保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSavingAttachmentPlacement(false);
    }
  }, [filesOpenOnRight, savingAttachmentPlacement]);

  const overflowItems = useMemo(() => {
    const items: Array<{ key: SessionTopbarOverflowPanel; label: string; disabled?: boolean }> = [];
    if (onChangePaneCount) items.push({ key: "multiPane", label: paneChangeInFlight ? "多屏（切换中…）" : `多屏 · ${paneCount}屏（⌥K / Alt+K）`, disabled: paneChangeInFlight });
    items.push({
      key: "attachmentPlacement",
      label: `附件打开 · ${filesOpenOnRight ? "右侧" : "会话屏"}`,
      disabled: savingAttachmentPlacement,
    });
    if (openWebPageFile) items.push({ key: "webPage", label: "打开网页（⌥W / Alt+W）" });
    if (onToggleTerminal) items.push({ key: "terminal", label: `${terminalActive ? "收起内置终端" : "打开内置终端"}（Ctrl+\u0060）` });
    if (floatingSessionEnabled) items.push({ key: "floatingSession", label: `${floatingSessionOpen ? "关闭浮窗会话" : "打开浮窗会话"}（⌥F / Alt+F）` });
    items.push(
      { key: "sessionDataLink", label: "全链路分析" },
      { key: "sessionFeedbackLoop", label: "反馈神经网" },
    );
    if (browserToolsEnabled) {
      items.push({ key: "pageMonitor", label: "页面监控" });
    }
    if (browserToolsEnabled) items.push({ key: "browserAutomation", label: "浏览器设置" });
    items.push({ key: "computerUse", label: "桌面控制设置" });
    items.push({ key: "shortcutsGuide", label: "快捷键指引" });
    if (themeEnabled) {
      const themeSummary =
        themeSkin === "default"
          ? WISE_THEME_MODE_LABELS[themeMode]
          : `${WISE_THEME_MODE_LABELS[themeMode]} / ${WISE_THEME_SKIN_META[themeSkin].shortLabel}`;
      items.push({ key: "theme", label: `主题 · ${themeSummary}` });
    }
    return items;
  }, [themeEnabled, themeMode, themeSkin, browserToolsEnabled, onChangePaneCount, onToggleTerminal, paneChangeInFlight, paneCount, terminalActive, filesOpenOnRight, savingAttachmentPlacement, openWebPageFile, floatingSessionEnabled, floatingSessionOpen]);

  const handlePanelOpenChange = useCallback((panel: SessionTopbarOverflowPanel, open: boolean) => {
    setActivePanel((current) => open ? panel : current === panel ? null : current);
  }, []);

  const menuItems = useMemo((): MenuProps["items"] => {
    return overflowItems.map((item) => item.key === "multiPane" ? {
      key: item.key,
      icon: topbarOverflowMenuIcon(item.key),
      label: <span className="app-topbar-overflow-menu-label">{item.label}</span>,
      disabled: item.disabled,
      children: PANE_COUNT_OPTIONS.map((count) => ({
        key: `pane:${count}`,
        label: count === 1 ? "单屏（⌥⇧K / Alt+Shift+K）" : `${count}屏`,
        disabled: count === paneCount || paneChangeInFlight,
      })),
    } : item.key === "attachmentPlacement" ? {
      key: item.key,
      icon: topbarOverflowMenuIcon(item.key),
      label: <span className="app-topbar-overflow-menu-label">{item.label}</span>,
      disabled: item.disabled,
      children: [
        { key: "attachmentPlacement:current", label: "会话屏内" },
        { key: "attachmentPlacement:right", label: "右侧并排" },
      ],
    } : item.key === "theme" ? {
      key: item.key,
      icon: topbarOverflowMenuIcon(item.key),
      label: <span className="app-topbar-overflow-menu-label">{item.label}</span>,
      children: [
        {
          type: "group",
          key: "theme-mode-group",
          label: "明暗模式",
          children: WISE_THEME_MODES.map((mode) => ({
            key: `theme:${mode}`,
            label: WISE_THEME_MODE_LABELS[mode],
          })),
        },
        { type: "divider" },
        {
          type: "group",
          key: "theme-skin-group",
          label: "电影皮肤",
          children: WISE_THEME_SKINS.map((skin) => ({
            key: `themeSkin:${skin}`,
            label: <ThemeSkinMenuLabel skin={skin} dark={themeDark} />,
          })),
        },
      ],
    } : {
      key: item.key,
      icon: topbarOverflowMenuIcon(item.key),
      label: <span className="app-topbar-overflow-menu-label">{item.label}</span>,
      disabled: item.disabled,
    });
  }, [overflowItems, paneChangeInFlight, paneCount, themeDark]);

  if ((!repositoryPath.trim() && !onChangePaneCount && !onToggleTerminal && !browserToolsEnabled && !themeEnabled && !floatingSessionEnabled) || overflowItems.length === 0) {
    return null;
  }

  return (
    <div className="app-topbar-overflow">
      <Dropdown
        menu={{
          items: menuItems,
          selectedKeys: [
            `theme:${themeMode}`,
            `themeSkin:${themeSkin}`,
            `attachmentPlacement:${filesOpenOnRight ? "right" : "current"}`,
          ],
          className: "app-topbar-overflow-menu-inner",
          onClick: ({ key, domEvent }) => {
            domEvent.stopPropagation();
            if (key.startsWith("theme:")) {
              const mode = key.slice(6);
              if (isWiseThemeMode(mode)) setAppThemeMode(mode);
              setMenuOpen(false);
              return;
            }
            if (key.startsWith("themeSkin:")) {
              const skin = key.slice(10);
              if (isWiseThemeSkin(skin)) setAppThemeSkin(skin);
              setMenuOpen(false);
              return;
            }
            if (key.startsWith("pane:")) {
              const count = Number(key.slice(5)) as PaneCount;
              if (PANE_COUNT_OPTIONS.includes(count) && count !== paneCount) onChangePaneCount?.(count);
              setMenuOpen(false);
              return;
            }
            if (key.startsWith("attachmentPlacement:")) {
              void saveAttachmentPlacement(key === "attachmentPlacement:right");
              setMenuOpen(false);
              return;
            }
            if (key === "webPage") {
              // 直接开新标签页：地址输入由 tab 内地址栏接管，不再弹层。
              // 显式指定目标屏，避免多屏下回落第一屏（打开网页应落在点击菜单的当前屏）。
              openWebPageFile?.(WEB_PREVIEW_NEW_TAB_URL, { targetPaneIndex: paneIndex });
              setMenuOpen(false);
              return;
            }
            if (key === "terminal") {
              onToggleTerminal?.();
              setMenuOpen(false);
              return;
            }
            if (key === "floatingSession") {
              toggleFloatingSession();
              setMenuOpen(false);
              return;
            }
            if (key === "shortcutsGuide") {
              setShortcutsGuideOpen(true);
              setMenuOpen(false);
              return;
            }
            setMenuOpen(false);
            const panel = key as SessionTopbarOverflowPanel;
            setActivePanel(panel);
          },
        }}
        trigger={["click"]}
        placement="bottomRight"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        classNames={{ root: "app-topbar-overflow-dropdown" }}
      >
        <HoverHint title="更多会话工具" open={menuOpen ? false : undefined} getPopupContainer={() => document.body}>
          <button
            type="button"
            className={`app-topbar-btn app-topbar-overflow-btn${menuOpen ? " active" : ""}`}
            aria-haspopup="menu"
            aria-label="更多顶栏工具"
            aria-expanded={menuOpen}
          >
            <IconMoreGrid />
          </button>
        </HoverHint>
      </Dropdown>

      {browserToolsEnabled ? (
        <>
          <PageMonitorTopbarTrigger
            repositoryId={repositoryId}
            repositoryPath={repositoryPath}
            triggerHidden
            open={activePanel === "pageMonitor"}
            onOpenChange={(open) => handlePanelOpenChange("pageMonitor", open)}
          />
          <BrowserAutomationTopbarTrigger
            repositoryId={repositoryId}
            repositoryPath={repositoryPath}
            triggerHidden
            open={activePanel === "browserAutomation"}
            onOpenChange={(open) => handlePanelOpenChange("browserAutomation", open)}
          />
        </>
      ) : null}

      {activePanel === "computerUse" ? (
        <ComputerUseSettingsTrigger repositoryPath={repositoryPath} open
          onOpenChange={(open) => handlePanelOpenChange("computerUse", open)} />
      ) : null}

      {activePanel === "sessionDataLink" ? (
        <SessionDataLinkTopbarTrigger
          mainSession={mainSessionForDataLink}
          onRequestAiAnalysis={onSessionInsightsAiAnalysis}
          triggerHidden
          open
          onOpenChange={(open) => handlePanelOpenChange("sessionDataLink", open)}
        />
      ) : null}
      <SessionFeedbackLoopTopbarTrigger
          mainSession={mainSessionForDataLink}
          onDispatchSessionFeedbackLoop={onDispatchSessionFeedbackLoop}
          getClaudeSessions={getClaudeSessions}
          triggerHidden
          open={activePanel === "sessionFeedbackLoop"}
          onOpenChange={(open) => handlePanelOpenChange("sessionFeedbackLoop", open)}
        />

      <Modal
        className="app-chat-shortcuts-modal"
        title="快捷键指引"
        open={shortcutsGuideOpen}
        centered
        footer={null}
        width={620}
        onCancel={() => setShortcutsGuideOpen(false)}
        styles={{ body: { maxHeight: "calc(100dvh - 160px)", overflowY: "auto", overflowX: "hidden" } }}
      >
        <Suspense fallback={<Spin size="small" />}>
          <AppShortcutsPopoverBodyLazy />
        </Suspense>
      </Modal>
    </div>
  );
});
