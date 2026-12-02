import { invoke } from "@tauri-apps/api/core";
import { isMacPlatform } from "./macosTerminal";
import type { OpenAppTarget } from "../types";
import { ensureMacTerminalsDetected, detectedMacTerminalToOpenTarget } from "./macosTerminal";
import { OPEN_WORKSPACE_ERROR, openWorkspaceWithOpenAppTarget } from "./openWorkspaceWithPreference";
import { hydrateTerminalAppPreference, resolveStoredTerminalOpenTarget } from "./terminalAppPreference";
import {
  hydrateGlobalExternalTerminalPreExecCommand,
  normalizePreExecCommandText,
  readWorkspaceExternalTerminalPreExecCommand,
  resolveEffectiveExternalTerminalPreExecCommand,
} from "./externalTerminalPreExecCommand";

/** 读取指定工作区目录已保存的外部终端预执行命令（与顶栏外部终端设置共用存储键）。 */
export function readStoredExternalTerminalRunCommand(workspacePath: string): string {
  return readWorkspaceExternalTerminalPreExecCommand(workspacePath);
}

/** 使用已保存的默认 macOS 终端打开目录（需先完成检测与偏好设置）。 */
export async function openWorkspaceWithDefaultTerminal(workspacePath: string): Promise<void> {
  const path = workspacePath.trim();
  if (!path) {
    throw new Error(OPEN_WORKSPACE_ERROR.EMPTY_PATH);
  }
  const terminal = resolveStoredTerminalOpenTarget();
  if (!terminal) {
    throw new Error(OPEN_WORKSPACE_ERROR.NOT_CONFIGURED);
  }
  const target: OpenAppTarget = detectedMacTerminalToOpenTarget(terminal);
  await openWorkspaceWithOpenAppTarget(path, target);
}

export function resolveOpenDefaultTerminalUserMessage(err: unknown): string {
  const code = err instanceof Error ? err.message : "";
  if (code === OPEN_WORKSPACE_ERROR.NOT_CONFIGURED) {
    return "请先在「工作台配置 → 默认配置」中选择默认终端";
  }
  if (code === OPEN_WORKSPACE_ERROR.EMPTY_PATH) {
    return "目录路径为空";
  }
  if (code === OPEN_WORKSPACE_ERROR.NO_TARGET) {
    return "未找到可用的终端";
  }
  return err instanceof Error ? err.message : String(err);
}

/** 检测终端并尝试用默认终端打开目录；供侧栏菜单等 UI 调用。 */
export async function tryOpenWorkspaceInDefaultTerminal(
  workspacePath: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  await ensureMacTerminalsDetected();
  await hydrateTerminalAppPreference();
  try {
    await openWorkspaceWithDefaultTerminal(workspacePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: resolveOpenDefaultTerminalUserMessage(err) };
  }
}

/**
 * 在默认终端中打开工作目录并执行用户配置的运行指令。
 *
 * - macOS：调用后端 `macos_open_terminal_with_command`，由后端按终端类型分发
 *   AppleScript / `open -a --args` 路径。新窗口以工作区为工作目录后执行命令
 *   （能原生设 cwd 的终端不再注入 `cd`）。
 * - 其它平台 / 未配置默认终端：直接退化为 `tryOpenWorkspaceInDefaultTerminal`
 *   （只打开终端，不注入命令）。
 */
export async function tryOpenWorkspaceInDefaultTerminalWithCommand(
  workspacePath: string,
  command: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const normalized = normalizePreExecCommandText(command);
  // 命令为空时走原有"只打开终端"路径，避免额外加 IPC 调用。
  if (!normalized) {
    return tryOpenWorkspaceInDefaultTerminal(workspacePath);
  }
  if (!isMacPlatform()) {
    return tryOpenWorkspaceInDefaultTerminal(workspacePath);
  }

  await ensureMacTerminalsDetected();
  await hydrateTerminalAppPreference();
  const terminal = resolveStoredTerminalOpenTarget();
  if (!terminal) {
    return {
      ok: false,
      message: resolveOpenDefaultTerminalUserMessage(
        new Error(OPEN_WORKSPACE_ERROR.NOT_CONFIGURED),
      ),
    };
  }

  try {
    await invoke("macos_open_terminal_with_command", {
      appName: terminal.appName,
      path: workspacePath.trim(),
      command: normalized,
    });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[external-terminal] macos_open_terminal_with_command failed", {
      appName: terminal.appName,
      path: workspacePath.trim(),
      command: normalized,
      err,
    });
    return { ok: false, message: msg };
  }
}

/**
 * 在默认终端中打开工作目录；优先执行该目录单独配置的预执行命令，
 * 若未单独配置则回退执行全局默认预执行命令，均为空时仅打开终端。
 */
export async function tryOpenWorkspaceInDefaultTerminalWithConfiguredCommand(
  workspacePath: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  await hydrateGlobalExternalTerminalPreExecCommand();
  const { command } = resolveEffectiveExternalTerminalPreExecCommand(workspacePath);
  return command
    ? tryOpenWorkspaceInDefaultTerminalWithCommand(workspacePath, command)
    : tryOpenWorkspaceInDefaultTerminal(workspacePath);
}
