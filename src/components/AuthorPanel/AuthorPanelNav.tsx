import {
  AppstoreOutlined,
  BranchesOutlined,
  ClockCircleOutlined,
  GatewayOutlined,
  LeftOutlined,
  RobotOutlined,
  SlidersOutlined,
} from "@ant-design/icons";
import { Layout } from "antd";
import { memo, startTransition, useCallback, useOptimistic } from "react";
import { AUTHOR_CONFIG_NAV_SIDER_WIDTH_PX } from "../../constants/mainLayoutWidths";
import { navigateWiseWorkbench, openWiseCapabilityHub } from "../../services/wiseUiNavigation";
import { AUTHOR_TAB_GROUPS } from "./AuthorPanelTabs";
import type { AuthorPane } from "./AuthorPanelTabs";
import "./index.css";

export interface AuthorPanelNavProps {
  pane: AuthorPane;
  onPaneChange: (pane: AuthorPane) => void;
  onBack: () => void;
  dark?: boolean;
  collapsed?: boolean;
  /** 退出工作台配置后暂挂（保持挂载，避免再次进入时重建）。 */
  parked?: boolean;
  siderWidth?: number;
}

export const AuthorPanelNav = memo(function AuthorPanelNav({
  pane,
  onPaneChange,
  onBack,
  dark = false,
  collapsed = false,
  parked = false,
  siderWidth = AUTHOR_CONFIG_NAV_SIDER_WIDTH_PX,
}: AuthorPanelNavProps) {
  const [selectedPane, setSelectedPane] = useOptimistic(pane);
  const handleBackPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    // 避免退出工作台配置时，同一位置的 click 落到刚显示的左栏「新建工作区」按钮上。
    event.preventDefault();
  }, []);

  const handleBack = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      onBack();
    },
    [onBack],
  );

  const handlePaneChange = useCallback(
    (nextPane: AuthorPane) => {
      if (nextPane === selectedPane) return;
      // Paint navigation feedback before the app shell and heavy pane render.
      startTransition(() => {
        setSelectedPane(nextPane);
        onPaneChange(nextPane);
      });
    },
    [onPaneChange, selectedPane, setSelectedPane],
  );

  return (
    <Layout.Sider
      width={siderWidth}
      collapsedWidth={0}
      collapsed={collapsed}
      className={`app-left-sidebar app-author-config-sider${parked ? " app-author-config-sider--parked" : ""}`}
      theme={dark ? "dark" : "light"}
    >
      <nav className="author-panel__nav" aria-label="工作台配置导航">
        <div className="author-panel__nav-topbar">
          <div
            className="author-panel__nav-drag app-logo-draggable"
            data-tauri-drag-region
            aria-hidden
          />
          <button
            type="button"
            className="author-panel-nav-item author-panel-nav-item--back"
            onPointerDown={handleBackPointerDown}
            onClick={handleBack}
            title="关闭工作台配置 (Esc)"
            aria-label="关闭工作台配置 (Esc)"
          >
            <span className="author-panel-nav-item__icon" aria-hidden>
              <LeftOutlined />
            </span>
            <span className="author-panel-nav-item__label">返回</span>
          </button>
          <div className="author-panel__nav-heading">
            <span className="author-panel__nav-heading-icon" aria-hidden>
              <SlidersOutlined />
            </span>
            <div className="author-panel__nav-heading-copy">
              <span className="author-panel__nav-heading-title">工作台配置</span>
              <span className="author-panel__nav-heading-description">管理能力与运行偏好</span>
            </div>
          </div>
        </div>
        <div className="author-panel__nav-scroll">
          {AUTHOR_TAB_GROUPS.map((group) => (
            <div className="author-panel-nav-group" key={group.title}>
              <div className="author-panel-nav-group__title">{group.title}</div>
              {group.items.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  className={`author-panel-nav-item${tab.key === selectedPane ? " author-panel-nav-item--active" : ""}`}
                  onClick={() => handlePaneChange(tab.key)}
                  title={tab.description}
                  aria-current={tab.key === selectedPane ? "page" : undefined}
                >
                  <span className="author-panel-nav-item__icon" aria-hidden>
                    {tab.icon}
                  </span>
                  <span className="author-panel-nav-item__label">{tab.label}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="author-panel-nav-group">
            <div className="author-panel-nav-group__title">工作台直达</div>
            <button
              type="button"
              className="author-panel-nav-item"
              title="打开 Wise 能力指挥台（⌘⇧K）"
              onClick={() => openWiseCapabilityHub()}
            >
              <span className="author-panel-nav-item__icon" aria-hidden>
                <AppstoreOutlined />
              </span>
              <span className="author-panel-nav-item__label">能力指挥台</span>
            </button>
            <button
              type="button"
              className="author-panel-nav-item"
              title="前往 Bot 搭档工作台"
              onClick={() => navigateWiseWorkbench("bot")}
            >
              <span className="author-panel-nav-item__icon" aria-hidden>
                <RobotOutlined />
              </span>
              <span className="author-panel-nav-item__label">Bot 搭档</span>
            </button>
            <button
              type="button"
              className="author-panel-nav-item"
              title="前往工作流工作台"
              onClick={() => navigateWiseWorkbench("workflows")}
            >
              <span className="author-panel-nav-item__icon" aria-hidden>
                <BranchesOutlined />
              </span>
              <span className="author-panel-nav-item__label">工作流工作台</span>
            </button>
            <button
              type="button"
              className="author-panel-nav-item"
              title="前往定时任务工作台"
              onClick={() => navigateWiseWorkbench("scheduled-tasks")}
            >
              <span className="author-panel-nav-item__icon" aria-hidden>
                <ClockCircleOutlined />
              </span>
              <span className="author-panel-nav-item__label">定时任务</span>
            </button>
            <button
              type="button"
              className="author-panel-nav-item"
              title="前往远程入口工作台"
              onClick={() => navigateWiseWorkbench("channels")}
            >
              <span className="author-panel-nav-item__icon" aria-hidden>
                <GatewayOutlined />
              </span>
              <span className="author-panel-nav-item__label">远程入口</span>
            </button>
          </div>
        </div>
      </nav>
    </Layout.Sider>
  );
});
