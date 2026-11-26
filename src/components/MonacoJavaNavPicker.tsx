import { useEffect, useRef, useState } from "react";
import type {
  JavaNavigationTarget,
  JavaNavigationTargetKind,
} from "../services/monacoJavaNavigation";

export interface MonacoJavaNavPickerState {
  headerTitle: string;
  targets: JavaNavigationTarget[];
  /** 相对 `.app-file-editor-monaco-wrap` 的锚点坐标（px）。 */
  top: number;
  left: number;
}

interface MonacoJavaNavPickerProps {
  state: MonacoJavaNavPickerState | null;
  onSelect: (target: JavaNavigationTarget) => void;
  onClose: () => void;
}

const KIND_LABELS: Record<JavaNavigationTargetKind, string> = {
  implementation: "实现",
  interface: "接口",
  superclass: "父类",
  controller: "Controller",
  service: "Service",
  mapper: "Mapper",
  "mapper-xml": "XML",
  definition: "定义",
  usage: "调用",
};

export function MonacoJavaNavPicker({ state, onSelect, onClose }: MonacoJavaNavPickerProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveIndex(0);
  }, [state]);

  useEffect(() => {
    if (!state) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((prev) => (prev + 1) % state.targets.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((prev) => (prev - 1 + state.targets.length) % state.targets.length);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const target = state.targets[activeIndex];
        if (target) onSelect(target);
      }
    };

    const handlePointerDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("mousedown", handlePointerDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("mousedown", handlePointerDown, true);
    };
  }, [state, activeIndex, onSelect, onClose]);

  if (!state || state.targets.length === 0) return null;

  return (
    <div
      ref={rootRef}
      className="wise-java-nav-picker"
      role="listbox"
      aria-label={`${state.headerTitle} 跳转目标`}
      style={{
        top: `${Math.max(8, state.top)}px`,
        left: `${Math.max(8, state.left)}px`,
      }}
    >
      <div className="wise-java-nav-picker__header">
        <span className="wise-java-nav-picker__title">{state.headerTitle}</span>
        <span className="wise-java-nav-picker__count">{state.targets.length} 个目标</span>
      </div>
      <div className="wise-java-nav-picker__list">
        {state.targets.map((target, index) => {
          const active = index === activeIndex;
          return (
            <button
              key={`${target.path}:${target.line}:${target.kind}`}
              type="button"
              role="option"
              aria-selected={active}
              className={`wise-java-nav-picker__item${active ? " wise-java-nav-picker__item--active" : ""}`}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => onSelect(target)}
            >
              <div className="wise-java-nav-picker__item-main">
                <span className={`wise-java-nav-picker__badge wise-java-nav-picker__badge--${target.kind}`}>
                  {KIND_LABELS[target.kind]}
                </span>
                <span className="wise-java-nav-picker__item-title">{target.title}</span>
                <span className="wise-java-nav-picker__item-line">:{target.line}</span>
              </div>
              {target.preview ? (
                <div className="wise-java-nav-picker__item-preview">{target.preview}</div>
              ) : null}
              {target.detail ? (
                <div className="wise-java-nav-picker__item-path">{target.detail}</div>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="wise-java-nav-picker__footer">
        ↑↓ 选择 · Enter 跳转 · Esc 关闭
      </div>
    </div>
  );
}
