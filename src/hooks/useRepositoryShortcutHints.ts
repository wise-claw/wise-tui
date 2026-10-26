import { useSyncExternalStore } from "react";
import { loadOpenInEditorShortcutFromStore, loadOpenInTerminalShortcutFromStore,
  WISE_OPEN_IN_EDITOR_SHORTCUT_CHANGED, WISE_OPEN_IN_TERMINAL_SHORTCUT_CHANGED } from "../services/wiseDefaultConfigStore";
import { formatChordForDisplay } from "../utils/atMentionShortcutChord";

let snapshot = { editor: "", terminal: "" };
const listeners = new Set<() => void>();
let dispose: (() => void) | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!dispose) {
    let active = true;
    const changed = { editor: false, terminal: false };
    const publish = (kind: keyof typeof snapshot, chord: string) => {
      if (!active || snapshot[kind] === chord) return;
      snapshot = { ...snapshot, [kind]: chord };
      listeners.forEach(notify => notify());
    };
    const editor = (event: Event) => {
      const chord = (event as CustomEvent<{ chord?: string }>).detail?.chord;
      if (typeof chord !== "string") return;
      changed.editor = true;
      publish("editor", chord);
    };
    const terminal = (event: Event) => {
      const chord = (event as CustomEvent<{ chord?: string }>).detail?.chord;
      if (typeof chord !== "string") return;
      changed.terminal = true;
      publish("terminal", chord);
    };
    window.addEventListener(WISE_OPEN_IN_EDITOR_SHORTCUT_CHANGED, editor);
    window.addEventListener(WISE_OPEN_IN_TERMINAL_SHORTCUT_CHANGED, terminal);
    void loadOpenInEditorShortcutFromStore().then(chord => { if (!changed.editor) publish("editor", chord); }).catch(() => {});
    void loadOpenInTerminalShortcutFromStore().then(chord => { if (!changed.terminal) publish("terminal", chord); }).catch(() => {});
    dispose = () => {
      active = false;
      window.removeEventListener(WISE_OPEN_IN_EDITOR_SHORTCUT_CHANGED, editor);
      window.removeEventListener(WISE_OPEN_IN_TERMINAL_SHORTCUT_CHANGED, terminal);
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { dispose?.(); dispose = undefined; }
  };
}

/** 多个仓库入口共享一份配置订阅，避免每行读取一次配置。 */
export function useRepositoryShortcutHints() {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

export function withRepositoryShortcutHint(label: string, chord: string): string {
  const keys = formatChordForDisplay(chord);
  return keys ? `${label}（${keys}，当前选中仓库）` : label;
}
