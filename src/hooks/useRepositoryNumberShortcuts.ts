import { useEffect } from "react";
import type { Repository } from "../types";
import { isKeyShortcutCaptureListening } from "../utils/keyShortcutCaptureLock";

export function matchRepositoryNumberShortcut(event: KeyboardEvent): number | null {
  if (event.defaultPrevented || event.isComposing || event.repeat || !event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const digit = /^Digit[0-9]$/.test(event.code) ? event.code.slice(-1) : /^[0-9]$/.test(event.key) ? event.key : null;
  return digit === null ? null : digit === "0" ? 9 : Number(digit) - 1;
}

export function bindRepositoryNumberShortcuts(repositories: readonly Pick<Repository, "id">[], onSelect: (id: number) => void) {
  const handle = (event: KeyboardEvent) => {
    if (isKeyShortcutCaptureListening()) return;
    // 模态配置、快捷键录制等交互期间不切换背后的仓库。
    if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, [role="dialog"][aria-modal="true"]')) return;
    const index = matchRepositoryNumberShortcut(event);
    const repository = index == null ? undefined : repositories[index];
    if (!repository) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onSelect(repository.id);
  };
  window.addEventListener("keydown", handle, true);
  return () => window.removeEventListener("keydown", handle, true);
}

export function useRepositoryNumberShortcuts(repositories: readonly Repository[], onSelect: (id: number | null) => void, enabled = true) {
  useEffect(() => enabled ? bindRepositoryNumberShortcuts(repositories, onSelect) : undefined, [repositories, onSelect, enabled]);
}
