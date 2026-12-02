import { message } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  getGlobalExternalTerminalPreExecCommandSync,
  hydrateGlobalExternalTerminalPreExecCommand,
  setGlobalExternalTerminalPreExecCommand,
} from "../../services/externalTerminalPreExecCommand";

export function useDefaultTerminalPreExecCommandSetting() {
  const [command, setCommand] = useState<string>(() =>
    getGlobalExternalTerminalPreExecCommandSync(),
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const loaded = await hydrateGlobalExternalTerminalPreExecCommand({ force: true });
      setCommand(loaded);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = useCallback(
    async (raw: string) => {
      setSaving(true);
      try {
        const saved = await setGlobalExternalTerminalPreExecCommand(raw);
        setCommand(saved);
        message.success(saved ? "已保存全局终端预执行命令" : "已清空全局终端预执行命令");
        return saved;
      } catch (err) {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [],
  );

  return {
    command,
    loading,
    saving,
    refresh,
    save,
  };
}
