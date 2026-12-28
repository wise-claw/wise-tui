import {
  getCurrentMainWorkspaceWindowLabel,
  isPrimaryMainWorkspaceWindowLabel,
  PRIMARY_MAIN_WINDOW_LABEL,
} from "../services/mainWindow";

/**
 * 内置终端的 PTY 命名空间（`workspaceId`）。
 *
 * 多屏下每屏独立一个命名空间，避免 terminal-created / terminal-output 事件串台；
 * 多窗口下辅助主窗再按窗口 label 前缀隔离，避免 main 与 main-dock-* 共用 `pane-0`。
 * 主窗第一屏恒为 `pane-0`：单屏与多屏走两套渲染路径，命名空间一致才能在切屏后 attach 回同一批 PTY。
 */

export const DEFAULT_TERMINAL_WORKSPACE_ID = "0";

export function paneTerminalWorkspaceId(
  paneIndex: number,
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): string {
  const base = !Number.isFinite(paneIndex) || paneIndex < 0 ? "pane-0" : `pane-${Math.floor(paneIndex)}`;
  const raw = (windowLabel ?? PRIMARY_MAIN_WINDOW_LABEL).trim();
  if (!raw || isPrimaryMainWorkspaceWindowLabel(raw)) {
    return base;
  }
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${safe}::${base}`;
}
