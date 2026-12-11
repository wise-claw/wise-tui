import { useCallback, useEffect, useState } from "react";
import { HoverHint } from "../shared/HoverHint";
import { Button, Spin } from "antd";
import {
  DownloadOutlined,
  FolderOpenOutlined,
  LeftOutlined,
  ReloadOutlined,
  RightOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
  RotateLeftOutlined,
  RotateRightOutlined,
  UndoOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import "./index.css";

// ── Types ──

interface Props {
  src: string;
  alt: string;
  currentIndex?: number;
  totalCount?: number;
  loading?: boolean;
  error?: string | null;
  variant?: "modal" | "panel";
  isActive?: boolean;
  downloadName?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onReload?: () => void;
  onOpenExternal?: () => void;
}

// ── Constants ──

const SCALE_MIN = 0.2;
const SCALE_MAX = 5;
const SCALE_STEP = 0.15;
const SCALE_WHEEL_FACTOR = 1.08;

// ── Main Component ──

export function RepositoryImagePreview({
  src,
  alt,
  currentIndex,
  totalCount,
  loading = false,
  error = null,
  variant = "modal",
  isActive = true,
  downloadName,
  onPrev,
  onNext,
  onReload,
  onOpenExternal,
}: Props) {
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);

  const hasMultiple = Boolean(totalCount && totalCount > 1 && onPrev && onNext);

  useEffect(() => {
    setScale(1);
    setRotation(0);
  }, [src]);

  useEffect(() => {
    if (!isActive || !hasMultiple || !onPrev || !onNext) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        onPrev();
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        onNext();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isActive, hasMultiple, onPrev, onNext]);

  const zoomIn = useCallback(() => {
    setScale((s) => Math.min(SCALE_MAX, Math.round((s + SCALE_STEP) * 100) / 100));
  }, []);

  const zoomOut = useCallback(() => {
    setScale((s) => Math.max(SCALE_MIN, Math.round((s - SCALE_STEP) * 100) / 100));
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setRotation(0);
  }, []);

  const rotateLeft = useCallback(() => {
    setRotation((r) => (r - 90 + 360) % 360);
  }, []);

  const rotateRight = useCallback(() => {
    setRotation((r) => (r + 90) % 360);
  }, []);

  const handleWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) {
      return;
    }
    event.preventDefault();
    const factor = event.deltaY < 0 ? SCALE_WHEEL_FACTOR : 1 / SCALE_WHEEL_FACTOR;
    setScale((s) => {
      const next = s * factor;
      return Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.round(next * 100) / 100));
    });
  }, []);

  const scalePct = Math.round(scale * 100);
  const displayIndex = (currentIndex ?? 0) + 1;

  const isPanel = variant === "panel";

  return (
    <div
      className={
        "app-repository-image-preview-root" +
        (isPanel ? " app-repository-image-preview-root--panel" : "")
      }
    >
      <div className="app-repository-image-preview-toolbar">
        {hasMultiple ? (
          <>
            <HoverHint title="上一张 (←)">
              <Button
                type="text"
                size="small"
                icon={<LeftOutlined />}
                onClick={onPrev}
                aria-label="上一张"
              />
            </HoverHint>
            <span className="app-repository-image-preview-counter">
              {displayIndex} / {totalCount}
            </span>
            <HoverHint title="下一张 (→)">
              <Button
                type="text"
                size="small"
                icon={<RightOutlined />}
                onClick={onNext}
                aria-label="下一张"
              />
            </HoverHint>
            <span className="app-repository-image-preview-divider" aria-hidden="true" />
          </>
        ) : null}
        <HoverHint title="缩小">
          <Button type="text" size="small" icon={<ZoomOutOutlined />} onClick={zoomOut} aria-label="缩小" />
        </HoverHint>
        <span className="app-repository-image-preview-scale">{scalePct}%</span>
        <HoverHint title="放大">
          <Button type="text" size="small" icon={<ZoomInOutlined />} onClick={zoomIn} aria-label="放大" />
        </HoverHint>
        <HoverHint title="逆时针旋转 90°">
          <Button
            type="text"
            size="small"
            icon={<RotateLeftOutlined />}
            onClick={rotateLeft}
            aria-label="逆时针旋转"
          />
        </HoverHint>
        <HoverHint title="顺时针旋转 90°">
          <Button
            type="text"
            size="small"
            icon={<RotateRightOutlined />}
            onClick={rotateRight}
            aria-label="顺时针旋转"
          />
        </HoverHint>
        <HoverHint title="重置缩放与旋转">
          <Button type="text" size="small" icon={<UndoOutlined />} onClick={resetView} aria-label="重置视图" />
        </HoverHint>
        {onReload || onOpenExternal || (src && downloadName) ? (
          <>
            <span className="app-repository-image-preview-divider" aria-hidden="true" />
            {onReload ? (
              <HoverHint title="重新加载图片">
                <Button
                  type="text"
                  size="small"
                  icon={<ReloadOutlined />}
                  onClick={onReload}
                  aria-label="重新加载"
                />
              </HoverHint>
            ) : null}
            {src && downloadName ? (
              <HoverHint title="下载图片">
                <Button
                  type="text"
                  size="small"
                  icon={<DownloadOutlined />}
                  href={src}
                  download={downloadName}
                  aria-label={`下载 ${downloadName}`}
                />
              </HoverHint>
            ) : null}
            {onOpenExternal ? (
              <HoverHint title="用系统默认应用打开">
                <Button
                  type="text"
                  size="small"
                  icon={<FolderOpenOutlined />}
                  onClick={onOpenExternal}
                  aria-label="用系统默认应用打开"
                />
              </HoverHint>
            ) : null}
          </>
        ) : null}
      </div>
      <div className="app-repository-image-preview-stage-wrap">
        {hasMultiple ? (
          <button
            type="button"
            className="app-repository-image-preview-nav-btn app-repository-image-preview-nav-btn--prev"
            onClick={onPrev}
            aria-label="上一张"
            title="上一张 (←)"
          >
            <LeftOutlined />
          </button>
        ) : null}
        <div
          className="app-repository-image-preview-stage"
          onWheel={handleWheel}
          role="region"
          aria-label="图片预览区域，可滚动查看放大后的内容"
          tabIndex={0}
        >
          {error ? (
            <div className="app-repository-image-preview-state" role="alert">
              <WarningOutlined />
              <span>{error}</span>
              {onReload ? (
                <Button size="small" onClick={onReload}>
                  重试
                </Button>
              ) : null}
            </div>
          ) : loading && !src ? (
            <div className="app-repository-image-preview-state" role="status">
              <Spin size="small" />
            </div>
          ) : (
            <div
              className="app-repository-image-preview-transform"
              style={{
                transform: `rotate(${rotation}deg) scale(${scale})`,
                transformOrigin: isPanel && scale === 1 && rotation === 0 ? "center top" : "center center",
              }}
            >
              <img
                src={src}
                alt={alt}
                className={
                  "app-repository-image-preview-img" +
                  (loading ? " app-repository-image-preview-img--loading" : "")
                }
                draggable={false}
              />
            </div>
          )}
        </div>
        {hasMultiple ? (
          <button
            type="button"
            className="app-repository-image-preview-nav-btn app-repository-image-preview-nav-btn--next"
            onClick={onNext}
            aria-label="下一张"
            title="下一张 (→)"
          >
            <RightOutlined />
          </button>
        ) : null}
      </div>
      {!isPanel ? (
        <p className="app-repository-image-preview-hint">
          {hasMultiple
            ? "在预览区域内按住 ⌘ 或 Ctrl 并滚动滚轮可缩放 · 按 ← / → 切换上一张/下一张"
            : "在预览区域内按住 ⌘ 或 Ctrl 并滚动滚轮可缩放"}
        </p>
      ) : null}
    </div>
  );
}
