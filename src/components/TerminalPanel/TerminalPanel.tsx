import type { RefObject } from "react";
import type { TerminalStatus } from "../../hooks/useTerminalSession";
import "@xterm/xterm/css/xterm.css";
import "./index.css";

type TerminalPanelProps = {
  containerRef: RefObject<HTMLDivElement | null>;
  status: TerminalStatus;
  message: string;
  onSurfacePointerDown?: () => void;
};

export function TerminalPanel({
  containerRef,
  status,
  message,
  onSurfacePointerDown,
}: TerminalPanelProps) {
  return (
    <div className="terminal-shell">
      {/* 终端 DOM 由 xterm 注入，这里不能有 React 子节点。 */}
      <div
        ref={containerRef}
        className="terminal-surface"
        onPointerDown={onSurfacePointerDown}
      />
      {status !== "ready" && (
        <div className="terminal-overlay">
          <div className="terminal-status">{message}</div>
        </div>
      )}
    </div>
  );
}
