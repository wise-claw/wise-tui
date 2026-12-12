import { message } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  getAppSetting,
  setAppSetting,
  WISE_ANTIGRAVITY_DEFAULT_SETTINGS_KEY,
} from "../../services/appSettingsStore";
import {
  extractAntigravityPermissionMode,
  resolveEffectiveAntigravityPermissionMode,
  resolveEffectiveAntigravitySandbox,
  setAntigravityPermissionModeInSettings,
  setAntigravitySandboxInSettings,
  type AntigravityPermissionMode,
} from "./antigravityDefaultSettings";

type Listener = () => void;
const listeners = new Set<Listener>();

function notifyAntigravityDefaultSettingsChange(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch (err) {
      console.warn("[wise:antigravity-default-settings] listener threw", err);
    }
  }
}

/** Composer 徽标与配置面板共享：写入后广播，订阅端重读。 */
export function subscribeAntigravityDefaultSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAntigravityDefaultSettingsSetting() {
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async (opts?: { quiet?: boolean }) => {
    if (!opts?.quiet) setLoading(true);
    try {
      const stored = await getAppSetting(WISE_ANTIGRAVITY_DEFAULT_SETTINGS_KEY);
      setValue(stored ?? "");
    } finally {
      if (!opts?.quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return subscribeAntigravityDefaultSettings(() => {
      void refresh({ quiet: true });
    });
  }, [refresh]);

  const persist = useCallback(async (next: string) => {
    await setAppSetting(WISE_ANTIGRAVITY_DEFAULT_SETTINGS_KEY, next);
    setValue(next);
    notifyAntigravityDefaultSettingsChange();
  }, []);

  const savePermissionMode = useCallback(
    async (mode: AntigravityPermissionMode) => {
      setSaving(true);
      try {
        const next = setAntigravityPermissionModeInSettings(value, mode);
        await persist(next);
      } catch (err) {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [value, persist],
  );

  const saveSandbox = useCallback(
    async (enabled: boolean) => {
      setSaving(true);
      try {
        const next = setAntigravitySandboxInSettings(value, enabled);
        await persist(next);
      } catch (err) {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [value, persist],
  );

  return {
    value,
    permissionMode: extractAntigravityPermissionMode(value),
    effectivePermissionMode: resolveEffectiveAntigravityPermissionMode(value),
    sandboxEnabled: resolveEffectiveAntigravitySandbox(value),
    loading,
    saving,
    refresh,
    savePermissionMode,
    saveSandbox,
  };
}
