import { useSyncExternalStore } from "react";
import { deleteAppSetting, getAppSetting, setAppSetting } from "./appSettingsStore";
import { repositoryRunCommandStorageKeys } from "../utils/repositoryRunCommand";

export const GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY =
  "wise.ui.default-terminal-pre-exec-command.v1";

export type ExternalTerminalPreExecSource = "workspace" | "global" | "none";

export interface EffectiveExternalTerminalPreExec {
  command: string;
  source: ExternalTerminalPreExecSource;
  workspaceCommand: string;
  globalCommand: string;
}

const listeners = new Set<() => void>();
let version = 0;
let cachedGlobalCommand = "";
let globalHydrated = false;
let globalHydratePromise: Promise<string> | null = null;

function notifyChange(): void {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeExternalTerminalPreExecChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 规范化多行预执行命令：统一换行符、去除每行首尾空白并丢弃空行。
 */
export function normalizePreExecCommandText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** 拆分为待依次执行的非空命令行数组。 */
export function splitPreExecCommandLines(raw: string | null | undefined): string[] {
  const normalized = normalizePreExecCommandText(raw);
  return normalized ? normalized.split("\n") : [];
}

/** 供 Tooltip 展示的紧凑预览：单行截断，多行展示首行 + 总条数。 */
export function formatPreExecCommandPreview(
  raw: string | null | undefined,
  maxLen = 40,
): string {
  const lines = splitPreExecCommandLines(raw);
  if (lines.length === 0) return "";
  const first = lines[0]!;
  const truncated = first.length > maxLen ? `${first.slice(0, maxLen)}…` : first;
  if (lines.length === 1) return truncated;
  return `${truncated} 等 ${lines.length} 条`;
}

export function getGlobalExternalTerminalPreExecCommandSync(): string {
  return cachedGlobalCommand;
}

export async function hydrateGlobalExternalTerminalPreExecCommand(options?: {
  force?: boolean;
}): Promise<string> {
  if (!options?.force && globalHydrated) {
    return cachedGlobalCommand;
  }
  if (!options?.force && globalHydratePromise) {
    return globalHydratePromise;
  }
  const promise = getAppSetting(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY)
    .then((raw) => {
      const normalized = normalizePreExecCommandText(raw);
      const changed = normalized !== cachedGlobalCommand;
      cachedGlobalCommand = normalized;
      globalHydrated = true;
      if (changed) {
        notifyChange();
      }
      return cachedGlobalCommand;
    })
    .finally(() => {
      if (globalHydratePromise === promise) {
        globalHydratePromise = null;
      }
    });
  globalHydratePromise = promise;
  return promise;
}

export async function setGlobalExternalTerminalPreExecCommand(raw: string): Promise<string> {
  const normalized = normalizePreExecCommandText(raw);
  if (normalized) {
    await setAppSetting(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY, normalized);
  } else {
    await deleteAppSetting(GLOBAL_EXTERNAL_TERMINAL_PRE_EXEC_SETTING_KEY);
  }
  globalHydrated = true;
  if (normalized !== cachedGlobalCommand) {
    cachedGlobalCommand = normalized;
    notifyChange();
  }
  return cachedGlobalCommand;
}

/** 读取指定工作区目录单独配置的外部终端预执行命令（复用现有 localStorage 存储键）。 */
export function readWorkspaceExternalTerminalPreExecCommand(workspacePath: string): string {
  if (typeof window === "undefined") return "";
  const { terminalRunKey } = repositoryRunCommandStorageKeys(workspacePath);
  if (!terminalRunKey) return "";
  try {
    return normalizePreExecCommandText(window.localStorage.getItem(terminalRunKey));
  } catch {
    return "";
  }
}

/** 写入指定工作区目录单独配置的外部终端预执行命令；空内容则移除（回退全局默认）。 */
export function writeWorkspaceExternalTerminalPreExecCommand(
  workspacePath: string,
  raw: string,
): string {
  const normalized = normalizePreExecCommandText(raw);
  if (typeof window === "undefined") return normalized;
  const { terminalRunKey } = repositoryRunCommandStorageKeys(workspacePath);
  if (!terminalRunKey) return normalized;
  try {
    if (normalized) {
      window.localStorage.setItem(terminalRunKey, normalized);
    } else {
      window.localStorage.removeItem(terminalRunKey);
    }
  } catch {
    // ignore storage errors
  }
  notifyChange();
  return normalized;
}

/** 清空指定工作区目录的单独配置（若有全局默认则自动回退到全局默认）。 */
export function clearWorkspaceExternalTerminalPreExecCommand(workspacePath: string): void {
  writeWorkspaceExternalTerminalPreExecCommand(workspacePath, "");
}

/**
 * 解析工作区生效的外部终端预执行命令：工作区单独配置优先，未配置时回退全局默认。
 */
export function resolveEffectiveExternalTerminalPreExecCommand(
  workspacePath: string,
): EffectiveExternalTerminalPreExec {
  const workspaceCommand = readWorkspaceExternalTerminalPreExecCommand(workspacePath);
  const globalCommand = cachedGlobalCommand;
  if (workspaceCommand) {
    return {
      command: workspaceCommand,
      source: "workspace",
      workspaceCommand,
      globalCommand,
    };
  }
  if (globalCommand) {
    return {
      command: globalCommand,
      source: "global",
      workspaceCommand: "",
      globalCommand,
    };
  }
  return {
    command: "",
    source: "none",
    workspaceCommand: "",
    globalCommand: "",
  };
}

/**
 * 订阅指定工作区的外部终端预执行命令生效状态（同时感知全局默认与本工作区覆盖变化）。
 */
export function useExternalTerminalPreExecCommand(
  workspacePath: string | null | undefined,
): EffectiveExternalTerminalPreExec {
  useSyncExternalStore(
    subscribeExternalTerminalPreExecChange,
    () => version,
    () => version,
  );
  return resolveEffectiveExternalTerminalPreExecCommand(workspacePath ?? "");
}

/** 测试用：重置模块级内存缓存。 */
export function resetExternalTerminalPreExecCacheForTest(): void {
  cachedGlobalCommand = "";
  globalHydrated = false;
  globalHydratePromise = null;
  notifyChange();
}
