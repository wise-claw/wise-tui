import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { HudComposerBar, type HudOverlayMode } from "./components/HudMode/HudComposerBar";
import {
  wiseHudIsActive,
  wiseHudLoadDetailsHeight,
  wiseHudRequestState,
  wiseHudSaveBounds,
  wiseHudSaveDetailsHeight,
  wiseHudSetOverlayHeight,
} from "./services/wiseHud";
import { setWiseHudModeActive } from "./stores/wiseHudModeStore";
import { bootstrapAppTheme, startSystemThemeWatch, useAppTheme } from "./stores/appThemeStore";
import { buildAppThemeConfig } from "./constants/appThemeTokens";
import { collectTauriListeners, ensureTauriEventUnlistenPatched, safeUnlisten } from "./utils/safeTauriUnlisten";
import { overlayHeightFor } from "./utils/hudOverlayHeight";
import { clampHudDetailsHeight, HUD_DETAILS_HEIGHT_DEFAULT } from "./utils/hudDetailsHeight";
import { loadHudDetailsDefaultsFromStore, saveHudDetailsDefaultsToStore } from "./services/wiseDefaultConfigStore";
import { useHudClickThrough } from "./hooks/useHudClickThrough";
import { useHudCompletionToasts } from "./hooks/useHudCompletionToasts";
import { getScreenshotEditorOpen, subscribeScreenshotEditor } from "./stores/screenshotEditorStore";
import { listenForScreenshotOcrStatus } from "./services/screenshotOcrStatus";
import {
  buildWiseHudSessionSnapshot,
  parseWiseHudActiveChanged,
  parseWiseHudSessionSnapshot,
  WISE_HUD_ACTIVE_EVENT,
  WISE_HUD_STATE_EVENT,
  type WiseHudSessionSnapshot,
} from "./utils/wiseHudSnapshot";
import "./components/ClaudeSessions/index.css";
import "./hud.css";
import "./styles/seasonalSkins.css";

ensureTauriEventUnlistenPatched();
listenForScreenshotOcrStatus();
bootstrapAppTheme();
startSystemThemeWatch();

function HudThemeRoot({ children }: { children: ReactNode }) {
  const { dark, skin } = useAppTheme();
  const themeConfig = useMemo(
    () => ({
      ...buildAppThemeConfig(dark, skin),
      cssVar: { prefix: "ant" },
    }),
    [dark, skin],
  );
  return (
    <ConfigProvider locale={zhCN} theme={themeConfig}>
      <AntdApp className="app-hud-antd-app">{children}</AntdApp>
    </ConfigProvider>
  );
}

function HudApp() {
  const screenshotEditorOpen = useSyncExternalStore(subscribeScreenshotEditor, getScreenshotEditorOpen);
  const [snapshot, setSnapshot] = useState<WiseHudSessionSnapshot>(() =>
    buildWiseHudSessionSnapshot(null),
  );
  const [overlayMode, setOverlayMode] = useState<HudOverlayMode>("none");
  const [persistentDetailsEnabled, setPersistentDetailsEnabled] = useState(false);
  const [detailsPreferenceRevision, setDetailsPreferenceRevision] = useState(0);
  const [detailsHeight, setDetailsHeight] = useState(HUD_DETAILS_HEIGHT_DEFAULT);
  const overlayModeRef = useRef(overlayMode);
  overlayModeRef.current = overlayMode;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapshotReceivedRef = useRef(false);
  const { toasts, queuedCount, renderedCount, dismiss } = useHudCompletionToasts();
  const toastCountRef = useRef(renderedCount);
  toastCountRef.current = renderedCount;
  useHudClickThrough();
  const lastOverlayHeightRef = useRef<number | null>(null);
  const requestedOverlayHeightRef = useRef(HUD_DETAILS_HEIGHT_DEFAULT);
  const overlayHeightSyncingRef = useRef(false);

  const syncWindowHeight = useCallback((
    mode: HudOverlayMode,
    toastCount: number,
    preferredDetailsHeight: number,
  ) => {
    const height = overlayHeightFor(mode, toastCount, preferredDetailsHeight, screenshotEditorOpen);
    requestedOverlayHeightRef.current = height;
    if (overlayHeightSyncingRef.current || lastOverlayHeightRef.current === height) return;
    overlayHeightSyncingRef.current = true;
    void (async () => {
      try {
        while (lastOverlayHeightRef.current !== requestedOverlayHeightRef.current) {
          const nextHeight = requestedOverlayHeightRef.current;
          await wiseHudSetOverlayHeight(nextHeight);
          lastOverlayHeightRef.current = nextHeight;
        }
      } catch {
        lastOverlayHeightRef.current = null;
      } finally {
        overlayHeightSyncingRef.current = false;
      }
    })();
  }, [screenshotEditorOpen]);

  useEffect(() => {
    syncWindowHeight(overlayMode, renderedCount, detailsHeight);
  }, [overlayMode, renderedCount, detailsHeight, syncWindowHeight]);

  useEffect(() => {
    let cancelled = false;
    const unsubs: UnlistenFn[] = [];
    const stateRequestTimers: Array<ReturnType<typeof setTimeout>> = [];
    const clearStateRequestTimers = () => {
      for (const timer of stateRequestTimers) clearTimeout(timer);
      stateRequestTimers.length = 0;
    };
    /**
     * 先注册监听再请求状态：首次进入 HUD 时 WebView 刚挂载，主窗响应
     * request-state 发出的快照可能早于 listen 完成，丢失后 HUD 会一直显示空态。
     * 主窗监听尚未就绪时同样会丢请求，故收到快照前再补两次请求。
     */
    const requestStateWithRetry = (attempt = 0) => {
      if (cancelled) return;
      void wiseHudRequestState().catch(() => undefined);
      if (snapshotReceivedRef.current || attempt >= 2) return;
      stateRequestTimers.push(
        setTimeout(() => requestStateWithRetry(attempt + 1), attempt === 0 ? 240 : 640),
      );
    };
    void (async () => {
      void wiseHudLoadDetailsHeight()
        .then((height) => {
          if (height != null) setDetailsHeight(clampHudDetailsHeight(height));
        })
        .catch(() => undefined);
      void loadHudDetailsDefaultsFromStore()
        .then((defaults) => {
          setPersistentDetailsEnabled(defaults.showHudPersistentDetails);
          setDetailsPreferenceRevision((revision) => revision + 1);
        })
        .catch(() => {
          setPersistentDetailsEnabled(false);
          setDetailsPreferenceRevision((revision) => revision + 1);
        });
      void wiseHudIsActive()
        .then((active) => setWiseHudModeActive(active))
        .catch(() => setWiseHudModeActive(false));
      const win = getCurrentWindow();
      const persist = () => {
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
          saveTimer.current = null;
          void (async () => {
            try {
              if (overlayModeRef.current !== "none" || toastCountRef.current > 0 || getScreenshotEditorOpen()) return;
              const pos = await win.outerPosition();
              const size = await win.outerSize();
              const scale = await win.scaleFactor();
              await wiseHudSaveBounds(pos.x, pos.y, size.width / scale);
            } catch {
              /* ignore */
            }
          })();
        }, 280);
      };
      try {
        const registered = await collectTauriListeners([
          listen<unknown>(WISE_HUD_STATE_EVENT, (event) => {
            const next = parseWiseHudSessionSnapshot(event.payload);
            if (!next) return;
            snapshotReceivedRef.current = true;
            clearStateRequestTimers();
            setSnapshot(next);
          }),
          listen<unknown>(WISE_HUD_ACTIVE_EVENT, (event) => {
            const active = parseWiseHudActiveChanged(event.payload);
            if (active == null) return;
            setWiseHudModeActive(active);
            if (active) {
              void loadHudDetailsDefaultsFromStore()
                .then((defaults) => {
                  setPersistentDetailsEnabled(defaults.showHudPersistentDetails);
                  setDetailsPreferenceRevision((revision) => revision + 1);
                })
                .catch(() => undefined);
              requestStateWithRetry();
            }
          }),
          win.onMoved(persist),
          win.onResized(persist),
        ]);
        if (cancelled) {
          registered.forEach(safeUnlisten);
          return;
        }
        unsubs.push(...registered);
        requestStateWithRetry();
      } catch {
        /* 非 Tauri 预览或窗口已关闭 */
      }
    })();
    return () => {
      cancelled = true;
      clearStateRequestTimers();
      if (saveTimer.current) clearTimeout(saveTimer.current);
      for (const u of unsubs) safeUnlisten(u);
    };
  }, []);

  return (
    <HudComposerBar
      snapshot={snapshot}
      persistentDetailsEnabled={persistentDetailsEnabled}
      onPersistentDetailsChange={async (enabled) => {
        await saveHudDetailsDefaultsToStore({ showHudPersistentDetails: enabled });
        setPersistentDetailsEnabled(enabled);
      }}
      detailsPreferenceRevision={detailsPreferenceRevision}
      toasts={toasts}
      queuedToastCount={queuedCount}
      onDismissToast={dismiss}
      onOverlayOpenChange={setOverlayMode}
      detailsHeight={detailsHeight}
      onDetailsHeightChange={setDetailsHeight}
      onDetailsHeightCommit={(height) => void wiseHudSaveDetailsHeight(height)}
    />
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <HudThemeRoot>
      <HudApp />
    </HudThemeRoot>,
  );
}
