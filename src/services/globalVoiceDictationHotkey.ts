import { listen } from "@tauri-apps/api/event";
import { getWiseHudModeActive } from "../stores/wiseHudModeStore";
import { shouldHandleComposerGlobalShortcut } from "../utils/composerShortcutSurface";
import { isCurrentHudWindowSync } from "./mainWindow";

export type GlobalVoiceDictationPhase = "start" | "stop";

export interface GlobalVoiceDictationRecipient {
  onStart: () => void;
  onStop: () => void;
}

const recipients = new Map<string, GlobalVoiceDictationRecipient>();

/** 最近一次在输入区内有过焦点或点击的会话（⌥V 按住说话的投递目标） */
let lastTouchedSessionId: string | null = null;

let globalVoiceDictationListenStarted = false;

function shouldHandleVoiceDictationOnThisWindow(): boolean {
  return shouldHandleComposerGlobalShortcut(
    isCurrentHudWindowSync() ? "hud" : "main",
    getWiseHudModeActive(),
    typeof document !== "undefined" && document.visibilityState === "hidden",
  );
}

function resolveTargetSessionId(): string | null {
  if (lastTouchedSessionId && recipients.has(lastTouchedSessionId)) {
    return lastTouchedSessionId;
  }
  return recipients.keys().next().value ?? null;
}

/** 路由全局 ⌥V 事件；主窗 / HUD 各自按可见性决定是否处理，避免双窗重复响应。 */
export function routeGlobalVoiceDictation(phase: GlobalVoiceDictationPhase): void {
  if (!shouldHandleVoiceDictationOnThisWindow()) return;
  const sid = resolveTargetSessionId();
  const recipient = sid ? recipients.get(sid) : undefined;
  if (!recipient) return;
  if (phase === "stop") {
    recipient.onStop();
  } else {
    recipient.onStart();
  }
}

function ensureGlobalVoiceDictationListener(): void {
  if (globalVoiceDictationListenStarted) return;
  globalVoiceDictationListenStarted = true;
  void listen<{ phase?: string }>("global-voice-dictation", (event) => {
    routeGlobalVoiceDictation(event.payload?.phase === "stop" ? "stop" : "start");
  }).catch((err) => {
    console.error("[voice-dictation-hotkey] global listen failed:", err);
    globalVoiceDictationListenStarted = false;
  });
}

/** 用户在某个会话输入区点击或聚焦时调用，用于 ⌥V 定位目标输入面。 */
export function noteComposerVoiceDictationFocus(sessionId: string): void {
  if (recipients.has(sessionId)) {
    lastTouchedSessionId = sessionId;
  }
}

/** 注册本会话接收 ⌥V 按住说话事件；双栏时按最近触摸的会话投递。 */
export function registerGlobalVoiceDictationRecipient(
  sessionId: string,
  recipient: GlobalVoiceDictationRecipient,
): () => void {
  ensureGlobalVoiceDictationListener();
  recipients.set(sessionId, recipient);
  if (recipients.size === 1) {
    lastTouchedSessionId = sessionId;
  }
  return () => {
    recipients.delete(sessionId);
    if (lastTouchedSessionId === sessionId) {
      lastTouchedSessionId = recipients.keys().next().value ?? null;
    }
  };
}
