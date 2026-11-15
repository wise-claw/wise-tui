import { Button } from "antd";
import { CloseOutlined, CheckOutlined } from "@ant-design/icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

const BAR_COUNT = 16;
/** 柱条最小可见高度（相对柱容器高度的比例），让静音态仍有底线。 */
const MIN_BAR_RATIO = 0.18;
/** 柱条最大高度比例。 */
const MAX_BAR_RATIO = 1;
/** 监听状态下的电平衰减系数：避免波形长时间停在峰值。 */
const LISTEN_DECAY = 0.85;
/** 转写/整理中脉冲动效周期（ms）。 */
const POLISH_PULSE_PERIOD_MS = 900;
/** rAF 节流上限（ms）。约 60fps。 */
const FRAME_INTERVAL_MS = 1000 / 60;

export type ComposerVoiceBubblePhase = "idle" | "listening" | "transcribing" | "polishing";

export interface ComposerVoiceDictationBubbleProps {
  /** 是否在听写中，决定圆点颜色与柱条是否随电平起伏。 */
  phase: ComposerVoiceBubblePhase;
  /** 0..1 区间电平，由 useComposerSpeechLevelMeter 暴露的 ref.current 读取。 */
  levelRef: MutableRefObject<number>;
  /** 段实时草稿；仅展示用。 */
  previewText: string;
  /** 取消当前听写（保留当前整理入框行为 = 直接丢弃，不发 final）。 */
  onCancel: () => void;
  /** 立即转写并停止当前段（继续保留 listening=false，与 toggle 的"按一下停"语义对齐）。 */
  onFinalizeNow: () => void;
}

interface BarState {
  current: number;
  target: number;
}

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 听写中浮层（胶囊形，样式见 composer-semi-tokens.css 的 app-voice-bubble）：
 * - 听写中：镜像波形随电平起伏，红点脉冲
 * - 转写/整理中：波形呼吸脉冲，徽标变琥珀色
 * - 隐藏状态：null（受 phase 控制）
 *
 * 性能：组件内部 rAF 循环读 `levelRef.current`，避免 React 重渲染。
 */
export function ComposerVoiceDictationBubble({
  phase,
  levelRef,
  previewText,
  onCancel,
  onFinalizeNow,
}: ComposerVoiceDictationBubbleProps) {
  const [heights, setHeights] = useState<number[]>(() =>
    Array.from({ length: BAR_COUNT }, () => MIN_BAR_RATIO),
  );
  const [hover, setHover] = useState(false);
  const rafRef = useRef<number | null>(null);
  const barsStateRef = useRef<BarState[]>(
    Array.from({ length: BAR_COUNT }, () => ({ current: MIN_BAR_RATIO, target: MIN_BAR_RATIO })),
  );
  const reducedMotion = useMemo(() => isReducedMotion(), []);

  // 主循环：rAF 内根据 phase 决定渲染策略
  useEffect(() => {
    if (phase === "idle") {
      // 重置柱条到最小，避免下次显示时还残留上次峰值
      barsStateRef.current = Array.from({ length: BAR_COUNT }, () => ({
        current: MIN_BAR_RATIO,
        target: MIN_BAR_RATIO,
      }));
      setHeights(Array.from({ length: BAR_COUNT }, () => MIN_BAR_RATIO));
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      return;
    }

    let lastFrameAt = 0;
    let pulseStartedAt = performance.now();
    const tick = (now: number) => {
      if (now - lastFrameAt < FRAME_INTERVAL_MS) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      lastFrameAt = now;

      if (phase === "listening" && !reducedMotion) {
        const level = Math.max(0, Math.min(1, levelRef.current ?? 0));
        // 把"整段电平"映射为镜像波形的目标振幅；靠近中心的略高、两侧稍弱
        const next = barsStateRef.current.map((bar, idx) => {
          const distance = Math.abs(idx - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2);
          const local = Math.max(0, level - distance * 0.35);
          const jitter = (Math.sin(now / 110 + idx * 1.3) + 1) * 0.06;
          const target = Math.max(
            MIN_BAR_RATIO,
            Math.min(MAX_BAR_RATIO, local * 1.6 + jitter),
          );
          return {
            current: bar.current * LISTEN_DECAY + target * (1 - LISTEN_DECAY),
            target,
          };
        });
        barsStateRef.current = next;
        setHeights(next.map((b) => b.current));
      } else if (phase === "transcribing" || phase === "polishing") {
        // 脉冲动效：从中心向外扩散的"呼吸"
        const elapsed = now - pulseStartedAt;
        const phase01 = (elapsed % POLISH_PULSE_PERIOD_MS) / POLISH_PULSE_PERIOD_MS;
        const next = barsStateRef.current.map((_, idx) => {
          const distance = Math.abs(idx - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2);
          const localPhase = (phase01 + distance * 0.4) % 1;
          const v = Math.sin(localPhase * Math.PI * 2) * 0.5 + 0.5;
          return {
            current: v,
            target: v,
          };
        });
        barsStateRef.current = next;
        setHeights(next.map((b) => b.current));
      } else if (reducedMotion && phase === "listening") {
        // 退化：等高柱条
        const level = Math.max(0, Math.min(1, levelRef.current ?? 0));
        const h = MIN_BAR_RATIO + level * (MAX_BAR_RATIO - MIN_BAR_RATIO);
        const next = barsStateRef.current.map(() => ({ current: h, target: h }));
        barsStateRef.current = next;
        setHeights(next.map((b) => b.current));
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [levelRef, phase, reducedMotion]);

  const statusLabel = useMemo(() => {
    if (phase === "polishing") return "整理中";
    if (phase === "transcribing") return "转写中";
    return "听写中";
  }, [phase]);

  const statusText = useMemo(() => {
    if (phase === "polishing") return "正在整理转写…";
    if (phase === "transcribing") return "正在转写…";
    if (phase === "listening") return previewText.trim() ? previewText : "请说话…";
    return "";
  }, [phase, previewText]);

  const handleFinalizeNow = useCallback(() => {
    onFinalizeNow();
  }, [onFinalizeNow]);

  if (phase === "idle") return null;

  return (
    <div
      className={`app-voice-bubble app-voice-bubble--${phase}`}
      role="status"
      aria-live="polite"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <span className="app-voice-bubble__status">
        <span className="app-voice-bubble__dot" aria-hidden />
        {statusLabel}
      </span>
      <span className="app-voice-bubble__wave" aria-hidden>
        {heights.map((h, idx) => (
          <span
            // eslint-disable-next-line react/no-array-index-key
            key={idx}
            className="app-voice-bubble__bar"
            style={{ height: `${Math.round(h * 100)}%` }}
          />
        ))}
      </span>
      <span className="app-voice-bubble__text">{statusText}</span>
      <span className="app-voice-bubble__actions">
        <Button
          size="small"
          type="text"
          icon={<CheckOutlined />}
          onClick={handleFinalizeNow}
          disabled={phase === "transcribing" || phase === "polishing"}
          aria-label="立即转写并结束本段"
          title="立即转写并结束本段"
        />
        <Button
          size="small"
          type="text"
          danger={hover}
          icon={<CloseOutlined />}
          onClick={onCancel}
          aria-label="取消听写"
          title="取消听写"
        />
      </span>
    </div>
  );
}
