interface Props {
  onOpenConfig?: () => void;
  /** 是否正在配置已安装执行环境的显隐 */
  editingVisibility?: boolean;
  /** 切换显隐配置模式 */
  onToggleEditingVisibility?: () => void;
  /** 是否展示副标题（合并弹窗中仅保留标题行以节省高度） */
  showSubtitle?: boolean;
}

export function ExecutionEnvironmentDropdownHeader({
  onOpenConfig,
  editingVisibility = false,
  onToggleEditingVisibility,
  showSubtitle = true,
}: Props) {
  const hasActions = Boolean(onToggleEditingVisibility || onOpenConfig);
  return (
    <div className="app-claude-connection-kind-dropdown-header app-claude-connection-kind-dropdown-header--with-action">
      <div className="app-claude-connection-kind-dropdown-header__text">
        <span className="app-claude-connection-kind-dropdown-header-title">执行环境</span>
        {showSubtitle ? (
          <span className="app-claude-connection-kind-dropdown-header-subtitle">
            选择后台 AI 代码执行的 CLI 引擎
          </span>
        ) : null}
      </div>
      {hasActions ? (
        <div className="app-claude-connection-kind-dropdown-header__actions">
          {onToggleEditingVisibility ? (
            <button
              title={editingVisibility ? "完成显隐配置" : "配置已安装执行环境的显示与隐藏"}
              type="button"
              className={`app-claude-connection-kind-dropdown-header-config-btn app-claude-connection-kind-dropdown-header-visibility-btn${
                editingVisibility
                  ? " app-claude-connection-kind-dropdown-header-visibility-btn--active"
                  : ""
              }`}
              aria-label={editingVisibility ? "完成显隐配置" : "配置已安装执行环境显隐"}
              aria-pressed={editingVisibility}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onToggleEditingVisibility();
              }}
            >
              {editingVisibility ? "完成" : "显隐"}
            </button>
          ) : null}
          {onOpenConfig ? (
            <button
              title="打开工作台配置 · 执行环境"
              type="button"
              className="app-claude-connection-kind-dropdown-header-config-btn"
              aria-label="打开工作台配置 · 执行环境"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenConfig();
              }}
            >
              配置
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
