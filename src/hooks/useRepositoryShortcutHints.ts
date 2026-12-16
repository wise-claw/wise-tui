import { useSyncExternalStore } from "react";
import {
  loadWiseDefaultConfig,
  WISE_OPEN_DIRECTORY_SHORTCUT_CHANGED,
  WISE_OPEN_IN_EDITOR_SHORTCUT_CHANGED,
  WISE_OPEN_IN_TERMINAL_SHORTCUT_CHANGED,
} from "../services/wiseDefaultConfigStore";
import { formatChordForDisplay } from "../utils/atMentionShortcutChord";

const shortcutEvents = {
  terminal: WISE_OPEN_IN_TERMINAL_SHORTCUT_CHANGED,
  editor: WISE_OPEN_IN_EDITOR_SHORTCUT_CHANGED,
  directory: WISE_OPEN_DIRECTORY_SHORTCUT_CHANGED,
};
export type RepositoryActionShortcutKind = keyof typeof shortcutEvents;

let snapshot = { editor: "", terminal: "", directory: "", loading: true };
const listeners = new Set<() => void>();
let dispose: (() => void) | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!dispose) {
    let active = true;
    const changed = new Set<RepositoryActionShortcutKind>();
    const cleanups = (Object.keys(shortcutEvents) as RepositoryActionShortcutKind[]).map((kind) => {
      const onChange = (event: Event) => {
        const chord = (event as CustomEvent<{ chord?: string }>).detail?.chord;
        if (typeof chord !== "string") return;
        changed.add(kind);
        snapshot = { ...snapshot, [kind]: chord };
        listeners.forEach((notify) => notify());
      };
      window.addEventListener(shortcutEvents[kind], onChange);
      return () => window.removeEventListener(shortcutEvents[kind], onChange);
    });
    void loadWiseDefaultConfig().then((config) => {
      if (!active) return;
      // 读取期间录入或清除的快捷键优先于旧配置。
      snapshot = {
        editor: changed.has("editor") ? snapshot.editor : config.openInEditorShortcut,
        terminal: changed.has("terminal") ? snapshot.terminal : config.openInTerminalShortcut,
        directory: changed.has("directory") ? snapshot.directory : config.openDirectoryShortcut,
        loading: false,
      };
      listeners.forEach((notify) => notify());
    }).catch(() => {
      if (!active) return;
      snapshot = { ...snapshot, loading: false };
      listeners.forEach((notify) => notify());
    });
    dispose = () => {
      active = false;
      cleanups.forEach((cleanup) => cleanup());
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { dispose?.(); dispose = undefined; }
  };
}

/** 快捷键注册、设置和各仓库入口共享同一份配置。 */
export function useRepositoryShortcutHints() {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

export function withRepositoryShortcutHint(label: string, chord: string): string {
  const keys = formatChordForDisplay(chord);
  return keys ? `${label}（${keys}，当前选中仓库）` : label;
}
