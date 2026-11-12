import { useEffect, useState } from "react";
import {
  loadFileTreeOpenInNewPaneFromStore,
  WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED,
} from "../services/wiseDefaultConfigStore";

/**
 * 「文件打开」偏好：`true` 表示文件固定在当前会话右侧并排显示，`false` 表示在会话屏内打开。
 * 存储键沿用历史的 `fileTreeOpenInNewPane`（原「新屏」语义），让已保存的偏好平滑迁移为
 * 新交互下的「右侧」。所有文件入口共享同一份位置设置。
 */
export function useFileTreeOpenOnRight(): boolean {
  const [openOnRight, setOpenOnRight] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadFileTreeOpenInNewPaneFromStore().then((loaded) => {
      if (!cancelled) setOpenOnRight(loaded);
    });
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ openInNewPane?: boolean }>).detail;
      if (typeof detail?.openInNewPane === "boolean") {
        setOpenOnRight(detail.openInNewPane);
      } else {
        void loadFileTreeOpenInNewPaneFromStore().then((loaded) => {
          if (!cancelled) setOpenOnRight(loaded);
        });
      }
    };
    window.addEventListener(WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(WISE_FILE_TREE_OPEN_IN_NEW_PANE_CHANGED, onChanged);
    };
  }, []);

  return openOnRight;
}
