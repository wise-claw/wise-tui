import { message } from "antd";
import { useState } from "react";
import { useRepositoryShortcutHints } from "../../hooks/useRepositoryShortcutHints";
import {
  saveOpenDirectoryShortcutToStore,
  saveOpenInEditorShortcutToStore,
  saveOpenInTerminalShortcutToStore,
} from "../../services/wiseDefaultConfigStore";

const actions = [
  {
    kind: "terminal",
    title: "打开终端",
    detail: "即使应用未聚焦，也会打开当前选中仓库的终端",
    save: saveOpenInTerminalShortcutToStore,
  },
  {
    kind: "editor",
    title: "打开编辑器",
    detail: "即使应用未聚焦，也会用编辑器打开当前选中仓库",
    save: saveOpenInEditorShortcutToStore,
  },
  {
    kind: "directory",
    title: "打开目录",
    detail: "即使应用未聚焦，也会在系统文件管理器中打开当前选中仓库的目录",
    save: saveOpenDirectoryShortcutToStore,
  },
] as const;

export function useRepositoryShortcutSettings() {
  const shortcuts = useRepositoryShortcutHints();
  const [saving, setSaving] = useState(false);

  return actions.map(({ kind, title, detail, save }) => ({
    kind,
    title,
    detail,
    value: shortcuts[kind],
    disabled: shortcuts.loading || saving,
    onChange: async (chord: string) => {
      if (chord === shortcuts[kind]) return;
      const conflict = chord && actions.find((action) => shortcuts[action.kind] === chord);
      if (conflict) {
        message.warning(`该快捷键已用于「${conflict.title}」，请先更改或清除原快捷键`);
        return;
      }
      setSaving(true);
      try {
        await save(chord);
      } catch (err) {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSaving(false);
      }
    },
  }));
}
