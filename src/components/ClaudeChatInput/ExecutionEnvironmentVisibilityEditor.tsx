import { Switch } from "antd";
import {
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { isExecutionEngineVisible } from "../../hooks/useExecutionEngineVisibility";

interface Props {
  installedEngines: readonly SessionExecutionEngine[];
  hiddenEngines: ReadonlySet<SessionExecutionEngine>;
  allowHideAll?: boolean;
  onToggleVisible: (
    engine: SessionExecutionEngine,
    visible: boolean,
    installedEngines?: readonly SessionExecutionEngine[],
  ) => void;
  onShowAll: () => void;
}

export function ExecutionEnvironmentVisibilityEditor({
  installedEngines,
  hiddenEngines,
  allowHideAll = false,
  onToggleVisible,
  onShowAll,
}: Props) {
  const visibleCount = installedEngines.filter((key) =>
    isExecutionEngineVisible(key, hiddenEngines),
  ).length;
  const hiddenCount = installedEngines.length - visibleCount;

  return (
    <div
      className="app-execution-env-visibility-editor"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="app-execution-env-visibility-editor__bar">
        <span className="app-execution-env-visibility-editor__hint">
          仅显示开启的已安装环境（{visibleCount}/{installedEngines.length}）
        </span>
        {hiddenCount > 0 ? (
          <button
            type="button"
            className="app-execution-env-visibility-editor__reset-btn"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onShowAll();
            }}
          >
            全部显示
          </button>
        ) : null}
      </div>
      <div className="app-execution-env-visibility-editor__list">
        {installedEngines.map((key) => {
          const meta = SESSION_EXECUTION_ENGINE_LABELS[key];
          const visible = isExecutionEngineVisible(key, hiddenEngines);
          const isLastVisible = !allowHideAll && visible && visibleCount <= 1;

          return (
            <div
              key={key}
              className={`app-execution-env-visibility-editor__row${
                visible ? "" : " app-execution-env-visibility-editor__row--hidden"
              }`}
            >
              <div className="app-execution-env-visibility-editor__meta">
                <div className="app-claude-connection-kind-menu-item__title-row">
                  <span className="app-claude-connection-kind-menu-item__title">
                    {meta.title}
                  </span>
                  {key === "claude" ? (
                    <span className="app-claude-connection-kind-menu-item__badge">默认</span>
                  ) : null}
                  {key === "cursor" ? (
                    <span className="app-claude-connection-kind-menu-item__badge app-claude-connection-kind-menu-item__badge--cursor">
                      CLI
                    </span>
                  ) : null}
                  {key === "codex" ||
                  key === "codex-rpc" ||
                  key === "gemini" ||
                  key === "opencode" ||
                  key === "qoder" ||
                  key === "antigravity" ||
                  key === "deepseek" ||
                  key === "codebuddy" ? (
                    <span className="app-claude-connection-kind-menu-item__badge app-claude-connection-kind-menu-item__badge--codex">
                      本地
                    </span>
                  ) : null}
                </div>
                <span className="app-claude-connection-kind-menu-item__desc">
                  {meta.description}
                </span>
              </div>
              <Switch
                size="small"
                checked={visible}
                disabled={isLastVisible}
                title={isLastVisible ? "至少保留一个显示的执行环境" : undefined}
                aria-label={`${visible ? "隐藏" : "显示"} ${meta.title}`}
                onChange={(checked) =>
                  onToggleVisible(key, checked, allowHideAll ? undefined : installedEngines)
                }
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
