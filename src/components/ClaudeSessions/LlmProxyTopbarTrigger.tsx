import { Popover } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { useCallback, useState, useSyncExternalStore } from "react";
import { LlmProxyTrafficPanel } from "../ProgressMonitorPanel/LlmProxyTrafficPanel";
import { getLlmProxyStore } from "../../stores/claudeLlmProxyStore";
import { SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import "./LlmProxyTopbarTrigger.css";

function IconLlmProxy() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <path
        d="M4 8h6M14 8h6M4 16h6M14 16h6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <path
        d="M10 8v8M14 8v8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="7" cy="8" r="2" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="17" cy="16" r="2" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export interface LlmProxyTopbarTriggerProps {
  repositoryPath?: string;
  executionEngine?: SessionExecutionEngine;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerHidden?: boolean;
}

export function LlmProxyTopbarTrigger({
  repositoryPath,
  executionEngine = "claude",
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  triggerHidden = false,
}: LlmProxyTopbarTriggerProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const store = getLlmProxyStore(executionEngine);
  const title = `LLM 代理 · ${SESSION_EXECUTION_ENGINE_LABELS[executionEngine].title}`;
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (controlledOnOpenChange) {
        controlledOnOpenChange(next);
      } else {
        setInternalOpen(next);
      }
      if (next) {
        void store.refresh(repositoryPath);
      }
    },
    [controlledOnOpenChange, repositoryPath, store],
  );

  const recordCount = snapshot.status?.recordCount ?? snapshot.records.length;
  const listening = snapshot.status?.listening === true && snapshot.status?.running === true;
  const showBadge = snapshot.status?.listening === true || recordCount > 0;

  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      open={open}
      onOpenChange={handleOpenChange}
      destroyOnHidden
      overlayClassName="app-llm-proxy-topbar-popover"
      content={
        open ? (
          <LlmProxyTrafficPanel
            key={executionEngine}
            executionEngine={executionEngine}
            repositoryPath={repositoryPath}
            variant="popover"
          />
        ) : null
      }
    >
      {triggerHidden ? (
        <span className="app-topbar-overflow-anchor" tabIndex={-1} aria-hidden />
      ) : (
        <HoverHint title={title} open={open ? false : undefined}>
          <button
            type="button"
            className={
              "app-topbar-btn app-llm-proxy-topbar-btn" + (open ? " active" : "")
            }
            aria-label={title}
            aria-expanded={open}
          >
            <IconLlmProxy />
            {showBadge ? (
              <span
                className={
                  "app-llm-proxy-topbar-btn__badge" +
                  (listening ? " app-llm-proxy-topbar-btn__badge--live" : "")
                }
                aria-hidden
              />
            ) : null}
          </button>
        </HoverHint>
      )}
    </Popover>
  );
}
