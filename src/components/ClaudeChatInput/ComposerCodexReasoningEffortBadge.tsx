import { CheckOutlined, ThunderboltOutlined } from "@ant-design/icons";
import { Popover } from "antd";
import { useCallback, useState, type ReactNode } from "react";
import {
  CODEX_REASONING_EFFORTS,
  CODEX_REASONING_EFFORT_HINTS,
  CODEX_REASONING_EFFORT_LABELS,
  type CodexReasoningEffort,
  codexReasoningEffortLabel,
  normalizeCodexReasoningEffort,
} from "../../constants/codexReasoningEffort";
import {
  getCodexRpcReasoningEffort,
  setCodexRpcReasoningEffort,
} from "../../stores/codexRpcReasoningEffortStore";
import "./CodexPermissionModeBadge.css";

const OPTIONS: Array<{
  value: CodexReasoningEffort;
  label: string;
  hint: string;
}> = CODEX_REASONING_EFFORTS.map((value) => ({
  value,
  label: CODEX_REASONING_EFFORT_LABELS[value],
  hint: CODEX_REASONING_EFFORT_HINTS[value],
}));

/**
 * Codex RPC Composer 底栏「推理强度」选择器。
 * 默认跟随原生线程/配置；显式选择写入会话并经 `turn/start.effort` 下发。
 */
export function ComposerCodexReasoningEffortBadge({
  sessionId,
  effort: effortProp,
  onEffortChange,
  disabled = false,
  iconOnly = false,
}: {
  sessionId: string;
  /** 会话落盘值；缺省时回退内存 store。 */
  effort?: string | null;
  onEffortChange?: (effort: string) => void;
  disabled?: boolean;
  iconOnly?: boolean;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const effort = normalizeCodexReasoningEffort(
    effortProp ?? getCodexRpcReasoningEffort(sessionId),
  );
  const label = codexReasoningEffortLabel(effort);

  const handleSelect = useCallback(
    (next: CodexReasoningEffort) => {
      setCodexRpcReasoningEffort(sessionId, next);
      onEffortChange?.(next);
      setOpen(false);
    },
    [sessionId, onEffortChange],
  );

  const tagLabel = effort === "default" ? "默认" : label;
  const isExplicit = effort !== "default";
  const isHighTier = effort === "high" || effort === "xhigh" || effort === "ultra";

  return (
    <Popover
      trigger="click"
      placement="topRight"
      open={open}
      onOpenChange={setOpen}
      arrow={false}
      overlayClassName="app-codex-permission-mode-popover app-composer-reasoning-popover"
      content={
        <div
          className="app-codex-permission-mode-menu app-composer-reasoning-menu"
          role="menu"
          aria-label="推理强度"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="app-codex-permission-mode-menu__header">推理强度</div>
          {OPTIONS.map((opt) => {
            const selected = opt.value === effort;
            return (
              <button
                title={`${opt.label}：${opt.hint}`}
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`app-codex-permission-mode-menu__item${selected ? " is-selected" : ""}`}
                disabled={disabled}
                onClick={() => handleSelect(opt.value)}
              >
                <span className="app-codex-permission-mode-menu__icon">
                  <ThunderboltOutlined />
                </span>
                <span className="app-composer-reasoning-menu__row">
                  <span className="app-codex-permission-mode-menu__label">{opt.label}</span>
                  <span className="app-codex-permission-mode-menu__hint">{opt.hint}</span>
                </span>
                {selected ? <CheckOutlined className="app-codex-permission-mode-menu__check" /> : null}
              </button>
            );
          })}
        </div>
      }
    >
      <button
        type="button"
        className={`app-codex-permission-mode-pill app-composer-reasoning-tag${
          isExplicit ? " app-composer-reasoning-tag--active" : ""
        }${isHighTier ? " app-composer-reasoning-tag--high" : ""}${
          iconOnly ? " app-codex-permission-mode-pill--icon-only app-composer-reasoning-tag--icon-only" : ""
        }`}
        data-codex-reasoning-effort={effort}
        aria-label={`推理强度：${label}`}
        title={`推理强度：${label}`}
        disabled={disabled}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <ThunderboltOutlined className="app-composer-reasoning-tag__icon" />
        {iconOnly ? null : (
          <span className="app-codex-permission-mode-pill__label">{tagLabel}</span>
        )}
      </button>
    </Popover>
  );
}
