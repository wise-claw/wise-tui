import { Alert, Button, Drawer, Empty, Spin, Typography } from "antd";
import { Suspense, useCallback, useRef, useState } from "react";
import { HoverHint } from "../shared/HoverHint";
import type { ClaudeSession } from "../../types";
import { useSessionFeedbackLoopWorkspace } from "../../hooks/useSessionFeedbackLoopWorkspace";
import type { FeedbackLoopDispatchKind } from "../../utils/sessionFeedbackLoopDispatch";
import { isFeedbackLoopPhaseActive } from "../../utils/sessionFeedbackLoop";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import "./SessionFeedbackLoopTopbarTrigger.css";

const LazySessionFeedbackLoopPanel = lazyWithRetry(() =>
  import("./SessionFeedbackLoopPanel").then((m) => ({ default: m.SessionFeedbackLoopPanel })),
);

const { Text } = Typography;

/** 反馈神经网：三层节点 + 横向反馈弧。 */
export function IconSessionFeedbackLoop() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <g transform="translate(12 12) scale(0.88) translate(-12 -12)">
        <circle cx="5" cy="6" r="2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="12" cy="4" r="2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="19" cy="6" r="2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="8" cy="14" r="2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="16" cy="14" r="2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="12" cy="20" r="2" fill="currentColor" />
        <path
          d="M6.6 7.4 10.2 5.4M13.8 5.4l3.6 2M7.2 12.2l2.2-5.4M16.8 12.2l-2.2-5.4M9.4 15l1.2 3.4M14.6 15l-1.2 3.4"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          d="M12 20c-4-2.5-6-5.5-6-8.5 0-1.2.4-2.3 1.2-3.2"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeDasharray="2.5 2"
          opacity="0.75"
        />
      </g>
    </svg>
  );
}

export interface SessionFeedbackLoopTopbarTriggerProps {
  mainSession: ClaudeSession | null;
  onDispatchSessionFeedbackLoop?: (input: {
    anchorSessionId: string;
    prompt: string;
    kind: FeedbackLoopDispatchKind;
    cycleIndex?: number;
  }) => void | Promise<void>;
  getClaudeSessions?: () => readonly ClaudeSession[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerHidden?: boolean;
}

export function SessionFeedbackLoopTopbarTrigger({
  mainSession,
  onDispatchSessionFeedbackLoop,
  getClaudeSessions,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  triggerHidden = false,
}: SessionFeedbackLoopTopbarTriggerProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const hasOpenedRef = useRef(false);
  if (open) {
    hasOpenedRef.current = true;
  }

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOnOpenChange) {
        controlledOnOpenChange(next);
      } else {
        setInternalOpen(next);
      }
    },
    [controlledOnOpenChange],
  );

  const workspace = useSessionFeedbackLoopWorkspace({
    session: mainSession,
    drawerOpen: open,
    onDispatchSessionFeedbackLoop,
    getClaudeSessions,
  });

  const handleClick = useCallback(() => {
    setOpen(true);
  }, [setOpen]);

  const dispatchPrompt = useCallback(
    async (prompt: string, kind: FeedbackLoopDispatchKind, cycleIndex?: number) => {
      if (!mainSession?.id || !onDispatchSessionFeedbackLoop) return;
      await onDispatchSessionFeedbackLoop({
        anchorSessionId: mainSession.id,
        prompt,
        kind,
        cycleIndex,
      });
    },
    [mainSession?.id, onDispatchSessionFeedbackLoop],
  );

  const loopActive = isFeedbackLoopPhaseActive(workspace.loop.state.phase);
  const tooltipTitle = mainSession
    ? `反馈神经网 · 当前会话：${mainSession.repositoryName.trim() || "未命名"}${loopActive ? "（运行中）" : ""}`
    : "反馈神经网（尚未选择会话）";

  return (
    <>
      {triggerHidden ? (
        <span className="app-topbar-overflow-anchor" tabIndex={-1} aria-hidden />
      ) : (
        <HoverHint title={tooltipTitle} open={open ? false : undefined}>
          <button
            type="button"
            className={
              "app-topbar-btn app-session-feedback-loop-topbar-btn" +
              (open ? " active" : "") +
              (loopActive ? " app-session-feedback-loop-topbar-btn--running" : "")
            }
            aria-label="反馈神经网"
            aria-expanded={open}
            onClick={handleClick}
          >
            <IconSessionFeedbackLoop />
          </button>
        </HoverHint>
      )}
      <Drawer
        rootClassName="app-session-feedback-loop-drawer-root"
        title={
          mainSession ? (
            <div className="app-session-feedback-loop-drawer__title">
              <span className="title-dot" />
              <span className="title-text">反馈神经网</span>
              <span className="title-divider">·</span>
              <span className="title-session-label">当前会话</span>
              <span className="title-session-name" title={`${mainSession.repositoryName} · ${mainSession.id}`}>
                ({mainSession.threadName?.trim() || mainSession.repositoryName.trim() || "未命名"})
              </span>
            </div>
          ) : (
            "反馈神经网"
          )
        }
        placement="right"
        size={640}
        destroyOnHidden={false}
        open={open}
        onClose={() => setOpen(false)}
        styles={{ body: { padding: "12px 14px", overflow: "auto" } }}
      >
        {workspace.linkDataError && <Alert type="warning" showIcon title="日志加载失败，使用内存记录分析" description={workspace.linkDataError} action={<Button size="small" onClick={workspace.refreshLinkData}>重试</Button>} />}
        {!mainSession ? (
          <Empty description="请先打开一个会话" />
        ) : workspace.linkDataLoading && !workspace.insights ? (
          <div className="app-session-feedback-loop-drawer__loading">
            <Spin size="small" />
            <Text type="secondary">正在加载会话链路数据…</Text>
          </div>
        ) : hasOpenedRef.current ? (
          <Suspense
            fallback={
              <div className="app-session-feedback-loop-drawer__loading">
                <Spin size="small" />
                <Text type="secondary">正在加载反馈神经网…</Text>
              </div>
            }
          >
            <LazySessionFeedbackLoopPanel
              loop={workspace.loop}
              insights={workspace.insights}
              anchorSessionId={mainSession.id}
              featureEnabled={workspace.setting.enabled}
              injectHabitsToSystemPrompt={workspace.setting.injectHabitsToSystemPrompt}
              optimizeConfigArtifacts={workspace.setting.optimizeConfigArtifacts}
              onDispatchSessionFeedbackLoop={onDispatchSessionFeedbackLoop ? dispatchPrompt : undefined}
            />
          </Suspense>
        ) : null}
      </Drawer>
    </>
  );
}
