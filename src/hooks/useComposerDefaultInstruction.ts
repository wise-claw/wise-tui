import { loadPaneDefaultInstruction, savePaneDefaultInstruction, PANE_DEFAULT_INSTRUCTION_CHANGED } from "../services/paneDefaultInstruction";
import { message } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  loadComposerDefaultInstructionFromStore,
  saveComposerDefaultInstructionToStore,
  WISE_COMPOSER_DEFAULT_INSTRUCTION_CHANGED,
} from "../services/wiseDefaultConfigStore";

export function useComposerDefaultInstruction(paneIndex?: number) {
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    setLoading(true);
    try {
      const value = paneIndex === undefined
        ? await loadComposerDefaultInstructionFromStore()
        : await loadPaneDefaultInstruction(paneIndex);
      if (revision.current === request) setText(value);
    } finally {
      if (revision.current === request) setLoading(false);
    }
  }, [paneIndex]);

  useEffect(() => {
    void refresh();
    return () => { revision.current++; };
  }, [refresh]);

  useEffect(() => {
    const onChanged = (event: Event) => {
      if (paneIndex !== undefined) {
        if (event.type === PANE_DEFAULT_INSTRUCTION_CHANGED) {
          const detail = (event as CustomEvent<{ paneIndex: number; text: string }>).detail;
          if (detail?.paneIndex === paneIndex) {
            revision.current++;
            setText(detail.text);
            setLoading(false);
          }
        } else {
          void refresh();
        }
        return;
      }
      const detail = (event as CustomEvent<{ composerDefaultInstruction?: string }>).detail;
      if (typeof detail?.composerDefaultInstruction === "string") {
        revision.current++;
        setText(detail.composerDefaultInstruction);
        setLoading(false);
      }
    };
    window.addEventListener(WISE_COMPOSER_DEFAULT_INSTRUCTION_CHANGED, onChanged);
    window.addEventListener(PANE_DEFAULT_INSTRUCTION_CHANGED, onChanged);
    return () => {
      window.removeEventListener(WISE_COMPOSER_DEFAULT_INSTRUCTION_CHANGED, onChanged);
      window.removeEventListener(PANE_DEFAULT_INSTRUCTION_CHANGED, onChanged);
    };
  }, [paneIndex, refresh]);

  const save = useCallback(async (next: string) => {
    setSaving(true);
    try {
      const saved = paneIndex === undefined
        ? await saveComposerDefaultInstructionToStore(next)
        : await savePaneDefaultInstruction(paneIndex, next);
      setText(saved);
    } catch (err) {
      message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      throw err;
    } finally {
      setSaving(false);
    }
  }, [paneIndex]);

  return { text, loading, saving, save, refresh };
}
