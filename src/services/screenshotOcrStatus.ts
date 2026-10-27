import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

function showOcrStatus(kind: string | undefined, text: string, duration?: number): void {
  void import("antd").then(({ message }) => {
    if (kind === "success") void message.success(text, duration);
    else if (kind === "warning") void message.warning(text, duration);
    else void message.error(text, duration);
  }).catch((error) => console.warn("[screenshot-ocr] 无法显示识别状态", error));
}

/** The native shortcut works even when no composer is mounted. */
export function listenForScreenshotOcrStatus(checkShortcut = false): void {
  void listen<{ kind?: string; message?: string }>("global-ocr-status", ({ payload }) => {
    if (!payload || typeof payload.message !== "string" || !payload.message) return;
    showOcrStatus(payload.kind, payload.message);
  }).catch((error) => console.warn("[screenshot-ocr] 无法监听识别状态", error));
  if (checkShortcut) {
    void invoke<boolean | null>("screenshot_ocr_shortcut_available").then((available) => {
      if (available === false) showOcrStatus("warning", "F4 文字识别快捷键注册失败，请检查是否被系统或其他应用占用。", 8);
    }).catch(() => { /* 浏览器预览或后端尚未就绪 */ });
  }
}
