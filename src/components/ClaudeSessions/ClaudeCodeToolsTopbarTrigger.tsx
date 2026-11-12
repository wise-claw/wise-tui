import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Popover } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { Suspense, useCallback, useEffect, useState } from "react";
import type { AuthorPane } from "../../types/viewMode";
import { runWhenIdle } from "../../utils/deferIdle";
import { IconExecutionEngine } from "../icons/IconExecutionEngine";
import { SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { prefetchClaudeCodeToolsSurface } from "./prefetchClaudeCodeToolsSurface";
import "./ClaudeCodeToolsTopbarTrigger.css";

const ClaudeCodeToolsPanel = lazyWithRetry(() =>
  import("../ClaudeCodeToolsPanel").then((module) => ({ default: module.ClaudeCodeToolsPanel })),
);

const ExecutionEnvironmentToolsPanel = lazyWithRetry(() =>
  import("./ExecutionEnvironmentToolsPanel").then((module) => ({ default: module.ExecutionEnvironmentToolsPanel })),
);

interface Props {
  engine?: SessionExecutionEngine;
  repositoryPath?: string;
  sessionId?: string;
  variant?: "chat" | "sidebar";
  /** 打开工作台配置中与本 Tab 对应的页面 */
  onOpenAuthorConfig?: (pane: AuthorPane) => void;
}

export function ClaudeCodeToolsTopbarTrigger({
  repositoryPath,
  sessionId,
  engine = "claude",
  variant = "chat",
  onOpenAuthorConfig,
}: Props) {
  const [open, setOpen] = useState(false);
  const [panelMounted, setPanelMounted] = useState(false);
  const isSidebar = variant === "sidebar";
  const title = SESSION_EXECUTION_ENGINE_LABELS[engine].title;
  const hint = engine === "claude" ? "Claude Code（MCP、技能、Hooks、子代理、插件）" : `${title} 配置`;

  const handleOpenChange = useCallback((next: boolean) => {
    if (next && engine === "claude") {
      prefetchClaudeCodeToolsSurface();
    }
    if (next) setPanelMounted(true);
    setOpen(next);
  }, [engine]);

  useEffect(() => {
    if (engine !== "claude") return;
    const cancel = runWhenIdle(() => prefetchClaudeCodeToolsSurface(), { timeoutMs: 1500 });
    return cancel;
  }, [engine]);

  const handlePrefetch = useCallback(() => {
    if (engine === "claude") prefetchClaudeCodeToolsSurface();
  }, [engine]);

  const handleOpenAuthorConfig = useCallback(
    (pane: AuthorPane) => {
      setOpen(false);
      onOpenAuthorConfig?.(pane);
    },
    [onOpenAuthorConfig],
  );

  return (
    <Popover
      trigger="click"
      placement={isSidebar ? "bottomRight" : "bottomRight"}
      open={open}
      onOpenChange={handleOpenChange}
      destroyOnHidden={false}
      overlayClassName={`app-claude-code-tools-topbar-popover${engine !== "claude" ? " app-execution-tools-popover" : ""}`}
      content={
        <Suspense fallback={<div className="app-claude-code-tools-topbar-popover-loading">加载中…</div>}>
          {engine === "claude" ? <ClaudeCodeToolsPanel
            repositoryPath={repositoryPath}
            variant="popover"
            surfaceActive={open}
            onOpenAuthorConfig={onOpenAuthorConfig ? handleOpenAuthorConfig : undefined}
            onClose={() => setOpen(false)}
          /> : panelMounted ? <ExecutionEnvironmentToolsPanel
            key={engine}
            engine={engine}
            sessionId={sessionId}
            repositoryPath={repositoryPath}
            surfaceActive={open}
            onOpenAuthorConfig={onOpenAuthorConfig ? handleOpenAuthorConfig : undefined}
            onClose={() => setOpen(false)}
          /> : null}
        </Suspense>
      }
    >
      {isSidebar ? (
        <HoverHint title={hint} open={open ? false : undefined}>
          <button
            type="button"
            className={
              "app-left-sidebar-topbar-btn app-claude-code-tools-topbar-btn" +
              (open ? " app-left-sidebar-topbar-btn--active" : "")
            }
            aria-label={`${title} 配置`}
            aria-expanded={open}
            onMouseEnter={handlePrefetch}
            onFocus={handlePrefetch}
          >
            <IconExecutionEngine engine={engine} />
          </button>
        </HoverHint>
      ) : (
        <HoverHint title={hint} open={open ? false : undefined}>
          <button
            type="button"
            className={
              "app-topbar-btn app-claude-code-tools-topbar-btn" + (open ? " active" : "")
            }
            aria-label={`${title} 配置`}
            aria-expanded={open}
            onMouseEnter={handlePrefetch}
            onFocus={handlePrefetch}
          >
            <IconExecutionEngine engine={engine} />
          </button>
        </HoverHint>
      )}
    </Popover>
  );
}
