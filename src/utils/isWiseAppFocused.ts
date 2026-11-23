import { getCurrentWindow } from "@tauri-apps/api/window";
import { getWiseHudModeActive } from "../stores/wiseHudModeStore";

/** 当前 Wise 主 WebView 是否处于系统焦点（非 Tauri / 测试环境恒为 true）。 */
export function isWiseAppFocused(): boolean {
  if (typeof document === "undefined") return true;
  return document.hasFocus();
}

/**
 * 异步判定当前 Wise 宿主原生窗口是否处于系统焦点：
 * 当窗口内嵌的 `web_preview` 子 WebView 持有键盘焦点、或全局快捷键刚拉起窗口时，
 * 主 WebView 的 `document.hasFocus()` 可能暂时为 false，但原生窗口的 `isFocused()` 为 true。
 */
export async function isWiseWindowFocusedAsync(
  checkNativeWindowFocused: () => Promise<boolean> = () => getCurrentWindow().isFocused(),
): Promise<boolean> {
  if (isWiseAppFocused()) return true;
  try {
    return Boolean(await checkNativeWindowFocused());
  } catch {
    return false;
  }
}

/**
 * HUD 占用焦点并把主窗 hide 之后，主窗 `document.hasFocus()` 为 false。
 * 全局 claude-output/complete 若仍按焦点丢弃，HUD 发出的回合就只剩用户气泡。
 */
export function shouldAcceptBackgroundClaudeStream(): boolean {
  return isWiseAppFocused() || getWiseHudModeActive();
}
