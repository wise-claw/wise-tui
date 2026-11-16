import { useEffect, useLayoutEffect, useRef } from "react";
import { attachExternalLinkDelegation } from "../../services/openExternal";
import { attachWiseLinkDelegation } from "../../services/wiseUiNavigation";
import { useMarkdownDisplaySource } from "../../hooks/useMarkdownDisplaySource";
import { useSmoothStreamingText } from "../../hooks/useSmoothStreamingText";
import { coerceMarkdownSourceText } from "../../utils/markdownRenderPipeline";
import { renderMermaidInContainer } from "../../utils/mermaidRender";
import { MarkdownBody } from "./MarkdownElements";

export { buildMarkdownDisplayHtml, clearMarkdownDisplayHtmlCache, prepareMarkdownForDisplay } from "../../utils/markdownRenderPipeline";

/** 思考态指示图标：灯泡轮廓，用于「思考中」文案前。 */
export function ThinkingHintIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M9.5 2A5.5 5.5 0 0 0 4 7.5c0 1.9.96 3.58 2.42 4.56L6 18h12l-.42-5.94A5.49 5.49 0 0 0 20 7.5 5.5 5.5 0 0 0 14.5 2h-5Z" />
      <path d="M9 18v1.5a1.5 1.5 0 0 0 1.5 1.5h3A1.5 1.5 0 0 0 15 19.5V18" />
      <path d="M10 14h4" />
    </svg>
  );
}

export function ThinkingDots() {
  return (
    <span className="app-thinking-dots" aria-hidden="true">
      <span /><span /><span />
    </span>
  );
}

export function StreamingReplyHint() {
  return (
    <div className="app-markdown-streaming-hint" role="status" aria-live="polite" aria-label="思考中">
      <span className="app-markdown-streaming-hint__icon app-thinking-hint-icon--active" aria-hidden>
        <ThinkingHintIcon />
      </span>
      <span className="app-markdown-streaming-hint__label app-status-text-shimmer">思考中</span>
      <ThinkingDots />
    </div>
  );
}

interface Props {
  text: string;
  streaming?: boolean;
  showPendingHint?: boolean;
  className?: string;
  /** 稳定流标识（会话:消息:part）：remount 时续播揭示进度，不重播已读正文。 */
  streamKey?: string;
}

export function Markdown({ text, streaming, showPendingHint, className, streamKey }: Props) {
  const safeText = coerceMarkdownSourceText(text);
  const isStreaming = Boolean(streaming);
  const showHint = showPendingHint ?? isStreaming;
  const containerRef = useRef<HTMLDivElement>(null);
  const smoothText = useSmoothStreamingText(safeText, isStreaming, streamKey);
  const { source: displaySource, plain: streamingPlain } = useMarkdownDisplaySource(smoothText, isStreaming);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || isStreaming || !displaySource || streamingPlain) return;

    let cancelled = false;
    void renderMermaidInContainer(container).finally(() => {
      if (cancelled) return;
    });

    return () => {
      cancelled = true;
    };
  }, [displaySource, isStreaming, streamingPlain]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const linkUnsub = attachExternalLinkDelegation(container);
    const wiseLinkUnsub = attachWiseLinkDelegation(container);

    return () => {
      if (linkUnsub) linkUnsub();
      wiseLinkUnsub();
    };
    // 容器节点稳定，委托对后续新增子节点同样生效；无需随 source 变化重挂监听。
  }, []);

  const isContinuation = safeText.includes("This session is being continued from a previous conversation");

  return (
    <div
      className={`app-markdown-host${showHint ? " app-markdown-host--streaming" : ""}${isContinuation ? " app-markdown-host--continuation" : ""}`}
    >
      <div ref={containerRef} className={`app-markdown ${className ?? ""}`} suppressHydrationWarning>
        {displaySource ? (
          streamingPlain ? (
            <pre className="app-markdown-streaming-plain">{displaySource}</pre>
          ) : (
            <MarkdownBody source={displaySource} streaming={isStreaming} />
          )
        ) : null}
      </div>
      {showHint && <StreamingReplyHint />}
    </div>
  );
}
