import { invoke, isTauri } from "@tauri-apps/api/core";
import { addClaudeMcpServer, getClaudeMcpStatus, setClaudeMcpServerEnabled } from "./claude";
import { testMcpConnectionDraft, type McpConnectionTestResult } from "./mcp";
import type { ClaudeMcpItem, ClaudeMcpStatusResponse } from "../types";

export interface CuaDriverStatus {
  platformMacos: boolean;
  installed: boolean;
  resolvedPath: string | null;
  versionLine: string | null;
  hint: string;
}

const BROWSER_STATUS: CuaDriverStatus = {
  platformMacos: false,
  installed: false,
  resolvedPath: null,
  versionLine: null,
  hint: "当前为浏览器预览，无法安装或检测 cua-driver；请在 Wise 桌面端使用 MCP 面板的「安装」。",
};

export async function getCuaDriverStatus(): Promise<CuaDriverStatus> {
  if (!isTauri()) return BROWSER_STATUS;
  return invoke<CuaDriverStatus>("get_cua_driver_status");
}

export interface CuaPermissionStatus {
  accessibility: boolean | null;
  screenRecording: boolean | null;
  screenRecordingCapturable: boolean | null;
  directCaptureStatus: string | null;
  attribution: string | null;
  bundleId: string | null;
  hint: string;
}

export async function checkCuaDriverPermissions(): Promise<CuaPermissionStatus> {
  return invoke<CuaPermissionStatus>("check_cua_driver_permissions");
}

export async function testCuaDriverConnection(executablePath: string): Promise<McpConnectionTestResult> {
  const command = executablePath.trim();
  if (!command) throw new Error("请先安装桌面控制驱动");
  const result = await testMcpConnectionDraft({
    name: "cua-driver",
    transport: { type: "stdio", command, args: ["mcp", "--claude-code-computer-use-compat"] },
  });
  if (result.ok && !result.tools?.some((tool) => tool.name === "get_window_state")) {
    return { ok: false, error: "MCP 已响应，但未发现窗口快照工具。请检查驱动版本和启动参数。" };
  }
  return result;
}

/** 执行官方 cua-driver install.sh（需网络）。 */
export async function installCuaDriver(): Promise<string> {
  return invoke<string>("install_cua_driver");
}

/** 已安装时再次执行同一 install.sh，用于升级到官方脚本当前提供的最新构建（需网络）。 */
export async function updateCuaDriver(): Promise<string> {
  return installCuaDriver();
}

/** 打开 macOS 系统设置中的隐私子页面（不经前端 opener 白名单限制）。 */
export async function macosOpenPrivacyPane(
  pane: "accessibility" | "screenCapture" | "microphone" | "speechRecognition",
): Promise<void> {
  return invoke("macos_open_privacy_pane", { pane });
}

function itemLooksLikeCuaDriverMcp(it: ClaudeMcpItem): boolean {
  if (it.name.trim() === "cua-driver") return true;
  const cmd = it.command.toLowerCase();
  return cmd.includes("cua-driver") && cmd.includes("mcp");
}

export function computerUseMcpLikelyRegistered(data: ClaudeMcpStatusResponse): boolean {
  return getComputerUseMcpRegistration(data).state !== "missing";
}

export type ComputerUseMcpRegistrationState = "missing" | "disabled" | "configured" | "invalid";

export function getComputerUseMcpRegistration(data: ClaudeMcpStatusResponse): {
  state: ComputerUseMcpRegistrationState; item?: ClaudeMcpItem;
} {
  const lists: ClaudeMcpItem[][] = [
    data.local,
    data.projectShared,
    data.user,
    data.legacyProjectSettings,
    data.legacyUserSettings,
    data.pluginMcp,
  ];
  const effective = new Map<string, ClaudeMcpItem>();
  for (const item of lists.flatMap((items) => items ?? [])) {
    if (!effective.has(item.name)) effective.set(item.name, item);
  }
  const matches = [...effective.values()].filter(itemLooksLikeCuaDriverMcp);
  const valid = matches.filter((item) => /cua-driver/i.test(item.command) && /(?:^|[\s"'])mcp(?:[\s"']|$)/i.test(item.command));
  const enabled = valid.find((item) => item.enabled !== false);
  if (enabled) return { state: "configured", item: enabled };
  if (valid.length) return { state: "disabled", item: valid[0] };
  if (matches.length) return { state: "invalid", item: matches[0] };
  return { state: "missing" };
}

/** Reuse existing configuration; enable disabled entries without creating duplicates. */
export async function ensureCuaDriverComputerUseMcp(executablePath: string, repositoryPath?: string | null): Promise<void> {
  const registration = getComputerUseMcpRegistration(await getClaudeMcpStatus(repositoryPath ?? null));
  if (registration.state === "invalid") throw new Error("已有 cua-driver 配置的启动命令无效，请在 MCP Hub 修复该条目后重试。");
  if (registration.state === "disabled" && registration.item) {
    const item = registration.item;
    if (item.scope === "plugin") throw new Error("桌面控制由插件提供且已禁用，请在插件设置中启用；无需重复安装。");
    await setClaudeMcpServerEnabled({
      name: item.name, scope: item.scope, sourcePath: item.sourcePath, enabled: true,
      repositoryPath: repositoryPath ?? null, claudeJsonProjectKey: item.claudeJsonProjectKey,
    });
  } else if (registration.state === "missing") {
    try { await registerCuaDriverComputerUseMcp(executablePath); }
    catch (error) {
      if (!/exist|已存在|duplicate|already|相同/i.test(String(error))) throw error;
    }
  }
  if (getComputerUseMcpRegistration(await getClaudeMcpStatus(repositoryPath ?? null)).state !== "configured") {
    throw new Error("桌面控制 MCP 尚未启用，请刷新接入状态后重试。");
  }
}

/**
 * 向 Claude Code 用户范围注册 stdio MCP：`绝对路径 mcp --claude-code-computer-use-compat`
 *（与 Cua 文档中 Claude Code 兼容模式一致，便于截图 + 坐标 / SOM 工作流）。
 */
export async function registerCuaDriverComputerUseMcp(executablePath: string): Promise<void> {
  const cmd = executablePath.trim();
  if (!cmd) throw new Error("cua-driver 路径为空");
  await addClaudeMcpServer({
    scope: "user",
    transport: "stdio",
    name: "cua-driver",
    repositoryPath: null,
    url: null,
    command: cmd,
    args: ["mcp", "--claude-code-computer-use-compat"],
    headers: null,
    envPairs: null,
  });
}
