import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { buildAppThemeConfig } from "./constants/appThemeTokens";
import { bootstrapAppTheme, startSystemThemeWatch, useAppTheme } from "./stores/appThemeStore";
import { collectTauriListeners, ensureTauriEventUnlistenPatched, safeUnlisten } from "./utils/safeTauriUnlisten";
import {
  COMPUTER_USE_CONFIG_CHANGED_EVENT,
  DEFAULT_COMPUTER_USE_CONFIG,
  DEFAULT_SKYDIVE_SNAPSHOT,
  getComputerUseConfig,
  getSkydiveSnapshot,
  parseComputerUseConfig,
  parseSkydiveSnapshot,
  saveComputerUseConfig,
  saveSkydiveCompanionPosition,
  setSkydiveCompanionHeight,
  SKYDIVE_STATE_EVENT,
  type ComputerUseConfig,
  type SkydiveRuntimeSnapshot,
} from "./services/computerUse";
import { SkydiveCompanionPill } from "./components/SkydiveCompanion/SkydiveCompanionPill";
import "./skydive.css";
import "./styles/seasonalSkins.css";

ensureTauriEventUnlistenPatched();
bootstrapAppTheme();
startSystemThemeWatch();

function SkydiveThemeRoot({ children }: { children: ReactNode }) {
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
      <AntdApp className="app-skydive-antd-app">{children}</AntdApp>
    </ConfigProvider>
  );
}

function SkydiveApp() {
  const [snapshot, setSnapshot] = useState<SkydiveRuntimeSnapshot>(DEFAULT_SKYDIVE_SNAPSHOT);
  const [config, setConfig] = useState<ComputerUseConfig>(DEFAULT_COMPUTER_USE_CONFIG);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressMoveSaveUntilRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const unsubs: UnlistenFn[] = [];
    void (async () => {
      try {
        const [snap, cfg] = await Promise.all([
          getSkydiveSnapshot().catch(() => DEFAULT_SKYDIVE_SNAPSHOT),
          getComputerUseConfig().catch(() => DEFAULT_COMPUTER_USE_CONFIG),
        ]);
        if (cancelled) return;
        setSnapshot(snap);
        setConfig(cfg);

        const win = getCurrentWindow();
        const persistPos = () => {
          if (Date.now() < suppressMoveSaveUntilRef.current) return;
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(() => {
            saveTimerRef.current = null;
            if (Date.now() < suppressMoveSaveUntilRef.current) return;
            void win
              .outerPosition()
              .then((pos) => saveSkydiveCompanionPosition(pos.x, pos.y))
              .catch(() => undefined);
          }, 260);
        };

        const registered = await collectTauriListeners([
          listen<unknown>(SKYDIVE_STATE_EVENT, (event) => {
            const parsed = parseSkydiveSnapshot(event.payload);
            if (parsed) setSnapshot(parsed);
          }),
          listen<unknown>(COMPUTER_USE_CONFIG_CHANGED_EVENT, (event) => {
            const parsed = parseComputerUseConfig(event.payload);
            if (parsed) setConfig(parsed);
          }),
          win.onMoved(persistPos),
        ]);
        if (cancelled) {
          registered.forEach(safeUnlisten);
          return;
        }
        unsubs.push(...registered);
      } catch {
        /* non-Tauri preview */
      }
    })();

    return () => {
      cancelled = true;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      for (const u of unsubs) safeUnlisten(u);
    };
  }, []);

  const handleUpdateConfig = async (patch: Partial<ComputerUseConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    try {
      const saved = await saveComputerUseConfig(next);
      setConfig(saved);
    } catch {
      const fallback = await getComputerUseConfig().catch(() => DEFAULT_COMPUTER_USE_CONFIG);
      setConfig(fallback);
    }
  };

  return (
    <SkydiveCompanionPill
      snapshot={snapshot}
      config={config}
      onUpdateConfig={handleUpdateConfig}
      onDesiredHeightChange={(height) => {
        suppressMoveSaveUntilRef.current = Date.now() + 450;
        void setSkydiveCompanionHeight(height).catch(() => undefined);
      }}
    />
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <SkydiveThemeRoot>
      <SkydiveApp />
    </SkydiveThemeRoot>,
  );
}
