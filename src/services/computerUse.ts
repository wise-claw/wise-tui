import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  addClaudeMcpServer,
  getClaudeMcpStatus,
  removeClaudeMcpServer,
  setClaudeMcpServerEnabled,
} from "./claude";
import { ensureCuaDriverComputerUseMcp, type ComputerUseMcpRegistrationState } from "./cuaDriver";
import type { ClaudeMcpItem, ClaudeMcpStatusResponse } from "../types";

export type ComputerUseMode = "hybrid" | "cua_only";
export type GroundingProvider = "disabled" | "openai_compat" | "anthropic";

export interface VisualGroundingConfig {
  userConfigured?: boolean;
  provider: GroundingProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  normalized1000: boolean;
  timeoutMs: number;
}

export interface ComputerUseConfig {
  mode: ComputerUseMode;
  microReflection: boolean;
  recordTrajectories: boolean;
  circuitBreakerThreshold: number;
  preferBrowserDomRoute: boolean;
  incrementalDiffReads: boolean;
  nativeAxActions: boolean;
  autoVisualRegionsOnEmptyAx: boolean;
  allowForegroundFallback: boolean;
  safetyGuardEnabled: boolean;
  protectedApps: string[];
  grounding: VisualGroundingConfig;
}

export interface ComputerUseGatewayStatus {
  running: boolean;
  paused: boolean;
  url: string | null;
  authToken: string | null;
  routerSkillInstalled: boolean;
  routerSkillPath: string | null;
  activeSkillCount: number;
  staleSkillCount: number;
  candidateTrajectoryCount: number;
}

export interface ComputerUseSkillRecord {
  id: string;
  appBundleId: string;
  skillName: string;
  displayName: string;
  description: string;
  status: "active" | "candidate" | "stale" | "disabled";
  skillDir: string;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  avgDurationMs: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ComputerUseTrajectoryRecord {
  id: string;
  appBundleId: string;
  routeTier: string;
  goal: string;
  stepCount: number;
  success: boolean;
  durationMs: number;
  stepsJson: string;
  errorSummary: string | null;
  distilledSkillId: string | null;
  createdAt: number;
}

export interface DistillationCandidate {
  appBundleId: string;
  sampleGoal: string;
  runCount: number;
  avgSteps: number;
  avgDurationMs: number;
  latestTrajectoryId: string;
}

export const WISE_COMPUTER_USE_MCP_NAME = "wise-computer-use";

export const DEFAULT_COMPUTER_USE_CONFIG: ComputerUseConfig = {
  mode: "hybrid",
  microReflection: true,
  recordTrajectories: true,
  circuitBreakerThreshold: 2,
  preferBrowserDomRoute: true,
  incrementalDiffReads: true,
  nativeAxActions: true,
  autoVisualRegionsOnEmptyAx: true,
  allowForegroundFallback: false,
  safetyGuardEnabled: true,
  protectedApps: [],
  grounding: {
    provider: "disabled",
    baseUrl: "",
    model: "",
    apiKey: "",
    normalized1000: true,
    timeoutMs: 12_000,
  },
};

const BROWSER_GATEWAY_STATUS: ComputerUseGatewayStatus = {
  running: false,
  paused: false,
  url: null,
  authToken: null,
  routerSkillInstalled: false,
  routerSkillPath: null,
  activeSkillCount: 0,
  staleSkillCount: 0,
  candidateTrajectoryCount: 0,
};

export async function getComputerUseConfig(): Promise<ComputerUseConfig> {
  if (!isTauri()) return DEFAULT_COMPUTER_USE_CONFIG;
  const loaded = await invoke<Partial<ComputerUseConfig>>("computer_use_get_config");
  return {
    ...DEFAULT_COMPUTER_USE_CONFIG,
    ...loaded,
    grounding: {
      ...DEFAULT_COMPUTER_USE_CONFIG.grounding,
      ...(loaded.grounding ?? {}),
    },
  };
}

export async function saveComputerUseConfig(config: ComputerUseConfig): Promise<ComputerUseConfig> {
  if (!isTauri()) return config;
  return invoke<ComputerUseConfig>("computer_use_save_config", { config });
}

// This preset only fills the draft. It never starts a server, reuses a
// different service's key, or enables network inference without saving.
export function localMaiGroundingPreset(): VisualGroundingConfig {
  return {
    provider: "openai_compat",
    baseUrl: "http://127.0.0.1:48328/v1",
    model: "MAI-UI-2B",
    apiKey: "",
    normalized1000: true,
    timeoutMs: 12000,
  };
}

export function localGtaGroundingPreset(): VisualGroundingConfig {
  return {
    ...localMaiGroundingPreset(),
    model: "GTA1-7B",
    normalized1000: false,
    timeoutMs: 30000,
  };
}

export function isWiseMlxPreset(config: VisualGroundingConfig): boolean {
  return config.provider === "openai_compat"
    && config.baseUrl.trim().replace(/\/+$/, "") === localMaiGroundingPreset().baseUrl
    && ["GTA1-7B", "MAI-UI-2B"].includes(config.model.trim());
}

export function groundingEndpoint(config: VisualGroundingConfig) {
  let url: URL;
  try {
    url = new URL(config.baseUrl.trim());
  } catch {
    throw new Error("请输入完整的模型服务地址。");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("非本机模型服务请使用 HTTPS。");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("服务地址不能包含凭据、查询参数或片段。");
  }
  return { local, origin: url.origin };
}

export function prepareGroundingConfig(config: VisualGroundingConfig): VisualGroundingConfig {
  if (config.provider === "disabled") return { ...config, userConfigured: true };
  const { local } = groundingEndpoint(config);
  if (!config.model.trim()) throw new Error("请输入视觉模型名称。");
  if (isWiseMlxPreset(config)) {
    if (!/^[\x20-\x7e]{16,}$/.test(config.apiKey.trim())) {
      throw new Error("请填写启动本机 MLX 服务时设置的密钥，至少 16 个可打印 ASCII 字符。");
    }
    if (config.model.trim() === "MAI-UI-2B" && !config.normalized1000) {
      throw new Error("本机 MAI-UI 使用归一化坐标，请切换坐标格式。");
    }
  }
  if (local && config.provider === "openai_compat" && config.model.trim() === "GTA1-7B" && config.normalized1000) {
    throw new Error("本机 GTA1 使用截图像素，请关闭归一化坐标。");
  }
  return {
    ...config,
    baseUrl: config.baseUrl.trim().replace(/\/+$/, ""),
    model: config.model.trim(),
    apiKey: config.apiKey.trim(),
    userConfigured: true,
  };
}

export async function testComputerUseGrounding(config: VisualGroundingConfig): Promise<number> {
  if (!isTauri()) throw new Error("请在 Wise 桌面端测试视觉定位。");
  return invoke<number>("computer_use_test_grounding", { config: prepareGroundingConfig(config) });
}

export async function getComputerUseGatewayStatus(): Promise<ComputerUseGatewayStatus> {
  if (!isTauri()) return BROWSER_GATEWAY_STATUS;
  return invoke<ComputerUseGatewayStatus>("computer_use_gateway_status");
}

export async function startComputerUseGateway(): Promise<ComputerUseGatewayStatus> {
  return invoke<ComputerUseGatewayStatus>("computer_use_gateway_start");
}

export async function stopComputerUseGateway(): Promise<ComputerUseGatewayStatus> {
  return invoke<ComputerUseGatewayStatus>("computer_use_gateway_stop");
}

export async function setComputerUsePaused(paused: boolean): Promise<ComputerUseGatewayStatus> {
  if (!isTauri()) return { ...BROWSER_GATEWAY_STATUS, paused };
  return invoke<ComputerUseGatewayStatus>("computer_use_set_paused", { paused });
}

export async function syncComputerUseRouterSkill(): Promise<string> {
  return invoke<string>("computer_use_sync_router_skill");
}

export async function listComputerUseSkills(appBundleId?: string | null): Promise<ComputerUseSkillRecord[]> {
  if (!isTauri()) return [];
  return invoke<ComputerUseSkillRecord[]>("computer_use_list_skills", {
    appBundleId: appBundleId ?? null,
  });
}

export async function setComputerUseSkillStatus(
  skillId: string,
  status: ComputerUseSkillRecord["status"],
): Promise<ComputerUseSkillRecord> {
  return invoke<ComputerUseSkillRecord>("computer_use_set_skill_status", { skillId, status });
}

export async function deleteComputerUseSkill(skillId: string): Promise<void> {
  return invoke("computer_use_delete_skill", { skillId });
}

export async function listComputerUseTrajectories(limit = 50): Promise<ComputerUseTrajectoryRecord[]> {
  if (!isTauri()) return [];
  return invoke<ComputerUseTrajectoryRecord[]>("computer_use_list_trajectories", { limit });
}

export async function listComputerUseDistillationCandidates(limit = 20): Promise<DistillationCandidate[]> {
  if (!isTauri()) return [];
  return invoke<DistillationCandidate[]>("computer_use_list_distillation_candidates", { limit });
}

export async function distillComputerUseTrajectory(
  trajectoryId: string,
  skillName?: string | null,
): Promise<ComputerUseSkillRecord> {
  return invoke<ComputerUseSkillRecord>("computer_use_distill_trajectory", {
    trajectoryId,
    skillName: skillName?.trim() || null,
  });
}

function itemLooksLikeHybridComputerUseMcp(item: ClaudeMcpItem): boolean {
  return item.name.trim() === WISE_COMPUTER_USE_MCP_NAME;
}

export function getHybridComputerUseMcpRegistration(data: ClaudeMcpStatusResponse): {
  state: ComputerUseMcpRegistrationState;
  item?: ClaudeMcpItem;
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
  const match = [...effective.values()].find(itemLooksLikeHybridComputerUseMcp);
  if (!match) return { state: "missing" };
  const validUrl = /^https?:\/\/localhost:\d+\/mcp/i.test(match.command.trim());
  if (!validUrl && !match.command.toLowerCase().includes("/mcp")) {
    return { state: "invalid", item: match };
  }
  if (match.enabled === false) return { state: "disabled", item: match };
  return { state: "configured", item: match };
}

/**
 * 一键完成混合 Computer Use（方案 C）接入：
 * 1. 确保底层 cua-driver 已启用（修复废弃 compat 参数）；
 * 2. 启动 Rust 内置 Streamable HTTP MCP 网关并同步 R0-R3 路由 Skill；
 * 3. 在 Claude Code 用户范围注册/刷新 `wise-computer-use` HTTP MCP（含随机 Bearer Token）。
 */
export async function ensureHybridComputerUseSetup(
  cuaExecutablePath: string,
  repositoryPath?: string | null,
): Promise<ComputerUseGatewayStatus> {
  await ensureCuaDriverComputerUseMcp(cuaExecutablePath, repositoryPath);
  const gateway = await startComputerUseGateway();
  const url = gateway.url?.trim();
  const token = gateway.authToken?.trim();
  if (!url || !token) {
    throw new Error("Wise 桌面控制混合网关启动后未返回有效监听地址或认证令牌。");
  }

  const before = await getClaudeMcpStatus(repositoryPath ?? null);
  const reg = getHybridComputerUseMcpRegistration(before);
  if (reg.item && reg.item.scope !== "plugin") {
    // 网关端口与随机令牌随会话更新，存在旧条目时先移除再以新地址重新注册。
    if (reg.item.command.trim() !== url) {
      await removeClaudeMcpServer({
        name: reg.item.name,
        scope: reg.item.scope,
        sourcePath: reg.item.sourcePath,
        repositoryPath: repositoryPath ?? null,
        claudeJsonProjectKey: reg.item.claudeJsonProjectKey,
      });
      await registerHybridComputerUseMcp(url, token);
    } else if (reg.state === "disabled") {
      await setClaudeMcpServerEnabled({
        name: reg.item.name,
        scope: reg.item.scope,
        sourcePath: reg.item.sourcePath,
        enabled: true,
        repositoryPath: repositoryPath ?? null,
        claudeJsonProjectKey: reg.item.claudeJsonProjectKey,
      });
    }
  } else if (reg.state === "missing") {
    await registerHybridComputerUseMcp(url, token);
  }

  return gateway;
}

export async function registerHybridComputerUseMcp(url: string, authToken: string): Promise<void> {
  await addClaudeMcpServer({
    scope: "user",
    transport: "http",
    name: WISE_COMPUTER_USE_MCP_NAME,
    repositoryPath: null,
    url: url.trim(),
    command: null,
    args: null,
    headers: [`Authorization: Bearer ${authToken.trim()}`],
    envPairs: null,
  });
}
