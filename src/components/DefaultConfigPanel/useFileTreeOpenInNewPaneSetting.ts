import { message } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  loadFileTreeOpenInNewPaneFromStore,
  saveFileTreeOpenInNewPaneToStore,
  WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED,
} from "../../services/wiseDefaultConfigStore";

/**
 * 「文件打开」偏好：`true` 表示文件固定在当前会话右侧并排显示，`false` 表示在会话屏内打开。
 * 存储键沿用历史的 `fileTreeOpenInNewPane`（原「新屏」语义），以便旧偏好平滑迁移。
 */
export function useFileTreeOpenInNewPaneSetting() {
  const [openOnRight, setOpenOnRight] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setOpenOnRight(await loadFileTreeOpenInNewPaneFromStore());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ openInNewPane?: boolean }>).detail;
      if (typeof detail?.openInNewPane === "boolean") {
        setOpenOnRight(detail.openInNewPane);
      } else {
        void refresh();
      }
    };
    window.addEventListener(WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED, onChanged as EventListener);
    return () => {
      window.removeEventListener(WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED, onChanged as EventListener);
    };
  }, [refresh]);

  const save = useCallback(
    async (next: boolean) => {
      if (next === openOnRight) return;
      setSaving(true);
      try {
        await saveFileTreeOpenInNewPaneToStore(next);
        setOpenOnRight(next);
      } catch (err) {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [openOnRight],
  );

  return { openOnRight, loading, saving, refresh, save };
}
