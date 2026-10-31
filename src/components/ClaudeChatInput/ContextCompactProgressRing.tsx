import { memo, useMemo, useState } from "react";
import { Popover } from "antd";
import { ContextDetailPopover } from "./ContextDetailPopover";
import type { ContextBreakdownSnapshot } from "../../services/claudeContextBreakdown";

const RING_SIZE = 14;
const STROKE_WIDTH = 3;

export interface ContextCompactProgressRingProps {
  percent: number;
  toneClassName: string;
  /** 与底栏状态行 `ctx:…` 片段一致，用于详情面板摘要 */
  ctxStatusLine?: string;
  /** 后台 /compact 维护中：圆环轻 pulse，不阻断输入 */
  maintaining?: boolean;
  className?: string;
  "data-ui-anchor"?: string;
  breakdown?: ContextBreakdownSnapshot | null;
  breakdownLoading?: boolean;
  onBreakdownOpen?: () => void;
}

/** 输入框底栏：上下文占用圆环（点击查看详情） */
function ContextCompactProgressRingImpl({
  percent,
  toneClassName,
  ctxStatusLine,
  className,
  "data-ui-anchor": dataUiAnchor,
  breakdown,
  breakdownLoading = false,
  maintaining = false,
  onBreakdownOpen,
}: ContextCompactProgressRingProps) {
  const [open, setOpen] = useState(false);
  const pct = Math.min(100, Math.max(0, Math.round(percent)));
  const { radius, circumference, dashOffset, center } = useMemo(() => {
    const r = (RING_SIZE - STROKE_WIDTH) / 2;
    const c = 2 * Math.PI * r;
    return {
      radius: r,
      circumference: c,
      dashOffset: c * (1 - pct / 100),
      center: RING_SIZE / 2,
    };
  }, [pct]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      onBreakdownOpen?.();
    }
    setOpen(nextOpen);
  };

  return (
    <Popover
      trigger="click"
      placement="topLeft"
      open={open}
      destroyOnHidden
      overlayClassName="app-claude-context-detail-popover"
      onOpenChange={handleOpenChange}
      content={
        <ContextDetailPopover
          breakdown={breakdown ?? null}
          loading={breakdownLoading}
        />
      }
    >
      <button
        title={`上下文约 ${pct}%，点击查看详情`}
        type="button"
        className={[
          "app-claude-context-compact-ring",
          toneClassName,
          maintaining ? "app-claude-context-compact-ring--maintaining" : "",
          className,
        ]
          .filter(Boolean)
          .join(" ")}
        data-ui-anchor={dataUiAnchor}
        aria-label={`上下文约 ${pct}%，点击查看详情`}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <svg
          className="app-claude-context-compact-ring__svg"
          width={RING_SIZE}
          height={RING_SIZE}
          viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
          aria-hidden
        >
          <circle
            className="app-claude-context-compact-ring__track"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={STROKE_WIDTH}
          />
          <circle
            className="app-claude-context-compact-ring__progress"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={STROKE_WIDTH}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${center} ${center})`}
          />
        </svg>
        <span className="app-engine-status__context-label">上下文 {pct}%</span>
        {ctxStatusLine ? (
          <span className="app-claude-context-compact-ring__sr-only">{ctxStatusLine}</span>
        ) : null}
      </button>
    </Popover>
  );
}
// React.memo：Semi AIChatInput 每 transaction setState 会重渲染整棵子树；props 引用稳定时叶子 bail out，避免底栏组件每键 reconcile。
const MemoizedContextCompactProgressRing = memo(ContextCompactProgressRingImpl);
MemoizedContextCompactProgressRing.displayName = "ContextCompactProgressRing";
export const ContextCompactProgressRing = MemoizedContextCompactProgressRing;
