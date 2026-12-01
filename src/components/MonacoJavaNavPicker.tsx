import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CodeNavigationTarget,
  CodeNavigationTargetKind,
} from "../services/monacoFrontendNavigation";
import type { JavaNavigationTarget } from "../services/monacoJavaNavigation";

export interface MonacoCodeNavPickerState<
  T extends CodeNavigationTarget = CodeNavigationTarget,
> {
  headerTitle: string;
  targets: T[];
  /** 相对 `.app-file-editor-monaco-wrap` 的锚点坐标（px）。 */
  top: number;
  left: number;
}

/** 保持 Java 调用方类型兼容。 */
export type MonacoJavaNavPickerState = MonacoCodeNavPickerState<JavaNavigationTarget>;

interface MonacoCodeNavPickerProps<T extends CodeNavigationTarget = CodeNavigationTarget> {
  state: MonacoCodeNavPickerState<T> | null;
  onSelect: (target: T) => void;
  onClose: () => void;
}

const KIND_LABELS: Record<CodeNavigationTargetKind, string> = {
  implementation: "实现",
  interface: "接口",
  superclass: "父类",
  controller: "Controller",
  service: "Service",
  mapper: "Mapper",
  "mapper-xml": "XML",
  definition: "定义",
  usage: "引用",
  component: "组件",
  hook: "Hook",
  function: "函数",
  type: "类型",
  prop: "Prop",
  emit: "事件",
  style: "样式",
  file: "文件",
};

type KindFilter = "all" | CodeNavigationTargetKind;

export function MonacoCodeNavPicker<T extends CodeNavigationTarget = CodeNavigationTarget>({
  state,
  onSelect,
  onClose,
}: MonacoCodeNavPickerProps<T>) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveIndex(0);
    setQuery("");
    setKindFilter("all");
    if (state) {
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [state]);

  const kindTabs = useMemo(() => {
    if (!state) return [];
    const counts = new Map<CodeNavigationTargetKind, number>();
    for (const t of state.targets) {
      counts.set(t.kind, (counts.get(t.kind) ?? 0) + 1);
    }
    if (counts.size <= 1) return [];
    return [
      { key: "all" as KindFilter, label: "全部", count: state.targets.length },
      ...Array.from(counts.entries()).map(([kind, count]) => ({
        key: kind as KindFilter,
        label: KIND_LABELS[kind],
        count,
      })),
    ];
  }, [state]);

  const filteredTargets = useMemo(() => {
    if (!state) return [];
    const q = query.trim().toLowerCase();
    return state.targets.filter((target) => {
      if (kindFilter !== "all" && target.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        target.title.toLowerCase().includes(q) ||
        target.detail.toLowerCase().includes(q) ||
        (target.preview?.toLowerCase().includes(q) ?? false) ||
        KIND_LABELS[target.kind].toLowerCase().includes(q)
      );
    });
  }, [state, query, kindFilter]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, kindFilter]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>(".wise-java-nav-picker__item--active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, filteredTargets.length]);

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
        if (filteredTargets.length > 0) {
          setActiveIndex((prev) => (prev + 1) % filteredTargets.length);
        }
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        if (filteredTargets.length > 0) {
          setActiveIndex((prev) => (prev - 1 + filteredTargets.length) % filteredTargets.length);
        }
        return;
      }
      if (event.key === "Tab" && kindTabs.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const curIdx = kindTabs.findIndex((t) => t.key === kindFilter);
        const nextIdx = (curIdx + (event.shiftKey ? -1 : 1) + kindTabs.length) % kindTabs.length;
        setKindFilter(kindTabs[nextIdx]!.key);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const target = filteredTargets[activeIndex];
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
  }, [state, filteredTargets, activeIndex, kindTabs, kindFilter, onSelect, onClose]);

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
        <span className="wise-java-nav-picker__count">
          {filteredTargets.length === state.targets.length
            ? `${state.targets.length} 个目标`
            : `${filteredTargets.length} / ${state.targets.length}`}
        </span>
      </div>
      {state.targets.length > 2 ? (
        <div className="wise-java-nav-picker__search">
          <input
            ref={inputRef}
            type="text"
            className="wise-java-nav-picker__input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入类名 / 路径 / 代码片段筛选…"
            aria-label="筛选跳转目标"
          />
        </div>
      ) : null}
      {kindTabs.length > 1 ? (
        <div className="wise-java-nav-picker__tabs" role="tablist">
          {kindTabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={kindFilter === tab.key}
              className={`wise-java-nav-picker__tab${kindFilter === tab.key ? " wise-java-nav-picker__tab--active" : ""}`}
              onClick={() => setKindFilter(tab.key)}
            >
              {tab.label}
              <span className="wise-java-nav-picker__tab-count">{tab.count}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div ref={listRef} className="wise-java-nav-picker__list">
        {filteredTargets.length === 0 ? (
          <div className="wise-java-nav-picker__empty">无匹配项</div>
        ) : (
          filteredTargets.map((target, index) => {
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
          })
        )}
      </div>
      <div className="wise-java-nav-picker__footer">
        ↑↓ 选择 · Enter 跳转{kindTabs.length > 1 ? " · Tab 切换分类" : ""} · Esc 关闭
      </div>
    </div>
  );
}

/** 兼容导出：Java 与 Vue/TSX/TS 共用同一套多目标跳转选择器。 */
export const MonacoJavaNavPicker = MonacoCodeNavPicker;
