import { useEffect, useEffectEvent, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { chordMatchesKeyboardEvent } from "../utils/atMentionShortcutChord";
import {
  isKeyShortcutCaptureListening,
  subscribeKeyShortcutCaptureLock,
} from "../utils/keyShortcutCaptureLock";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import {
  GLOBAL_REPOSITORY_ACTION_SHORTCUT_EVENT,
  registerRepositoryActionGlobalShortcuts,
} from "../services/wiseDefaultConfigStore";
import type { Repository } from "../types";
import { useRepositoryShortcutHints, type RepositoryActionShortcutKind } from "./useRepositoryShortcutHints";

export type { RepositoryActionShortcutKind } from "./useRepositoryShortcutHints";

const REPOSITORY_ACTION_DEDUPE_MS = 400;
let lastRepositoryActionAt = 0;
let lastRepositoryAction: RepositoryActionShortcutKind | null = null;

interface UseRepositoryActionShortcutsOptions {
  activeRepositoryId: number | null;
  repositories: readonly Repository[];
  onOpenInFinder: (repository: Repository) => void;
  onOpenInTerminal?: (repository: Repository) => void;
  openRepositoryInPreferredEditor: (repository: Repository) => void;
}

export function matchRepositoryActionShortcut(
  event: KeyboardEvent,
  options: {
    terminalShortcut: string;
    editorShortcut: string;
    directoryShortcut: string;
    shortcutCaptureListening: boolean;
  },
): RepositoryActionShortcutKind | null {
  if (event.isComposing || options.shortcutCaptureListening) return null;
  if (options.terminalShortcut && chordMatchesKeyboardEvent(options.terminalShortcut, event)) {
    return "terminal";
  }
  if (options.editorShortcut && chordMatchesKeyboardEvent(options.editorShortcut, event)) {
    return "editor";
  }
  if (options.directoryShortcut && chordMatchesKeyboardEvent(options.directoryShortcut, event)) {
    return "directory";
  }
  return null;
}

export function consumeRepositoryActionShortcut(
  action: RepositoryActionShortcutKind,
  now = Date.now(),
): boolean {
  if (
    lastRepositoryAction === action &&
    now - lastRepositoryActionAt < REPOSITORY_ACTION_DEDUPE_MS
  ) {
    return false;
  }
  lastRepositoryAction = action;
  lastRepositoryActionAt = now;
  return true;
}

export function resetRepositoryActionShortcutDedupeForTests(): void {
  lastRepositoryAction = null;
  lastRepositoryActionAt = 0;
}

function parseRepositoryActionPayload(payload: unknown): RepositoryActionShortcutKind | null {
  const action = (payload as { action?: unknown } | null)?.action;
  return action === "terminal" || action === "editor" || action === "directory" ? action : null;
}

export function useRepositoryActionShortcuts({
  activeRepositoryId,
  repositories,
  onOpenInFinder,
  onOpenInTerminal,
  openRepositoryInPreferredEditor,
}: UseRepositoryActionShortcutsOptions) {
  const { terminal: terminalShortcut, editor: editorShortcut, directory: directoryShortcut, loading } =
    useRepositoryShortcutHints();
  const [captureListening, setCaptureListening] = useState(isKeyShortcutCaptureListening);

  useEffect(() => {
    return subscribeKeyShortcutCaptureLock(() => {
      setCaptureListening(isKeyShortcutCaptureListening());
    });
  }, []);

  useEffect(() => {
    if (loading) return;
    const bindings = captureListening
      ? { terminalShortcut: "", editorShortcut: "", directoryShortcut: "" }
      : { terminalShortcut, editorShortcut, directoryShortcut };
    void registerRepositoryActionGlobalShortcuts(bindings).catch(() => {
      /* browser / non-Tauri */
    });
  }, [loading, captureListening, editorShortcut, terminalShortcut, directoryShortcut]);

  // 保持原生事件订阅稳定，每次触发时读取最新的仓库选择。
  const runAction = useEffectEvent((action: RepositoryActionShortcutKind) => {
    if (isKeyShortcutCaptureListening() || activeRepositoryId == null) return;
    const repository = repositories.find((item) => item.id === activeRepositoryId);
    if (!repository || !consumeRepositoryActionShortcut(action)) return;
    switch (action) {
      case "directory":
        onOpenInFinder(repository);
        break;
      case "terminal":
        onOpenInTerminal?.(repository);
        break;
      case "editor":
        openRepositoryInPreferredEditor(repository);
        break;
    }
  });

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen(GLOBAL_REPOSITORY_ACTION_SHORTCUT_EVENT, (event) => {
      const action = parseRepositoryActionPayload(event.payload);
      if (action) runAction(action);
    })
      .then((fn) => {
        if (cancelled) safeUnlisten(fn);
        else unlisten = fn;
      })
      .catch(() => {
        /* browser / non-Tauri */
      });
    return () => {
      cancelled = true;
      safeUnlisten(unlisten);
    };
  }, []);

  useEffect(() => {
    if (!terminalShortcut && !editorShortcut && !directoryShortcut) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const action = matchRepositoryActionShortcut(event, {
        terminalShortcut,
        editorShortcut,
        directoryShortcut,
        shortcutCaptureListening: isKeyShortcutCaptureListening(),
      });
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      runAction(action);
    };
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [terminalShortcut, editorShortcut, directoryShortcut]);
}
