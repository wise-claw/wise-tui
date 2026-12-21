import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Containers can request a compact user-input preview without changing ordinary chats. */
export const UserMessagePreviewLinesContext = createContext<1 | 2>(2);

interface Props {
  children: ReactNode;
  /** 为 false 时不做高度折叠（如已展开「原始输入」时避免与其叠加两个展开按钮）。 */
  collapsible?: boolean;
}

/** 主会话用户消息：默认限制高度，过长时提供展开/收起。 */
export function UserMessageCollapsibleBody({ children, collapsible = true }: Props) {
  const previewLines = useContext(UserMessagePreviewLinesContext);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    if (!collapsible || expanded) {
      setOverflows((prev) => (prev ? false : prev));
      return;
    }
    const el = bodyRef.current;
    if (!el) return;

    let rafId = 0;
    const measure = () => {
      // 折叠态会把多行压成单行预览（见 index.css），显式换行的消息仍然视为可折叠内容。
      const hasLineBreaks = (el.textContent ?? "").includes("\n");
      const nextOverflows =
        hasLineBreaks ||
        el.scrollHeight > el.clientHeight + 1 ||
        el.scrollWidth > el.clientWidth + 1;
      setOverflows((prev) => (prev === nextOverflows ? prev : nextOverflows));
    };
    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measure);
    };

    scheduleMeasure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleMeasure) : null;
    observer?.observe(el);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [collapsible, expanded]);

  const effectiveExpanded = !collapsible || expanded;

  return (
    <div
      className={`app-claude-user-message-collapsible${previewLines === 1 ? " app-claude-user-message-collapsible--single-line" : ""}${
        effectiveExpanded ? " app-claude-user-message-collapsible--expanded" : ""
      }${collapsible && overflows && !expanded ? " app-claude-user-message-collapsible--truncated" : ""}`}
    >
      <div ref={bodyRef} className="app-claude-user-message-collapsible__body">
        {children}
      </div>
      {collapsible && overflows && !expanded ? (
        <button
          type="button"
          className="app-claude-user-message-collapsible__toggle"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          {previewLines === 1 ? "更多" : "展开全文"}
        </button>
      ) : null}
      {collapsible && expanded ? (
        <button
          type="button"
          className="app-claude-user-message-collapsible__toggle"
          aria-expanded={true}
          onClick={() => setExpanded(false)}
        >
          收起
        </button>
      ) : null}
    </div>
  );
}
