import { Popover } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { Suspense, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import {
  getFccTracesStoreSnapshot,
  refreshFccTracesStoreNow,
  startFccTracesPolling,
  stopFccTracesPolling,
  subscribeFccTracesStore,
} from "../../stores/fccTracesStore";
import { runWhenIdle } from "../../utils/deferIdle";
import "./FccTrafficTopbarTrigger.css";

const LazyFccTrafficPanel = lazyWithRetry(() =>
  import("../ProgressMonitorPanel/FccTrafficPanel").then((m) => ({ default: m.FccTrafficPanel })),
);

function IconFccTraffic() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <path
        d="M5 7h14M5 12h10M5 17h12"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="19" cy="7" r="1.75" fill="currentColor" />
      <circle cx="17" cy="12" r="1.75" fill="currentColor" />
      <circle cx="19" cy="17" r="1.75" fill="currentColor" />
    </svg>
  );
}

export interface FccTrafficTopbarTriggerProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerHidden?: boolean;
}

export function FccTrafficTopbarTrigger({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  triggerHidden = false,
}: FccTrafficTopbarTriggerProps = {}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const snapshot = useSyncExternalStore(
    subscribeFccTracesStore,
    getFccTracesStoreSnapshot,
    getFccTracesStoreSnapshot,
  );

  useEffect(() => {
    let started = false;
    const cancelIdle = runWhenIdle(
      () => {
        started = true;
        startFccTracesPolling();
      },
      { timeoutMs: 2500 },
    );
    return () => {
      cancelIdle();
      if (started) stopFccTracesPolling();
    };
  }, []);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (controlledOnOpenChange) {
        controlledOnOpenChange(next);
      } else {
        setInternalOpen(next);
      }
      if (next) {
        void refreshFccTracesStoreNow();
      }
    },
    [controlledOnOpenChange],
  );

  const recordCount = snapshot.traces.length;
  const running = snapshot.status?.serverRunning === true;
  const showBadge = running || recordCount > 0;

  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      open={open}
      onOpenChange={handleOpenChange}
      classNames={{ root: "app-fcc-traffic-topbar-popover" }}
      styles={{
        container: { padding: 0 },
        content: { padding: 0 },
      }}
      content={
        open ? (
          <Suspense fallback={null}>
            <LazyFccTrafficPanel active={open} variant="popover" />
          </Suspense>
        ) : null
      }
    >
      {triggerHidden ? (
        <span className="app-topbar-overflow-anchor" tabIndex={-1} aria-hidden />
      ) : (
        <HoverHint title="FCC 请求流量" open={open ? false : undefined}>
          <button
            type="button"
            className={
              "app-topbar-btn app-fcc-traffic-topbar-btn" + (open ? " active" : "")
            }
            aria-label="FCC 请求流量"
            aria-expanded={open}
          >
            <IconFccTraffic />
            {showBadge ? (
              <span
                className={
                  "app-fcc-traffic-topbar-btn__badge" +
                  (running ? " app-fcc-traffic-topbar-btn__badge--live" : "")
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
