import { publishLatestVersions } from "../stores/agentRegistryStore";
import type { DetectedAgent, LatestVersionInfo } from "../types/detectedAgent";
import { loadAgentStartupAutoUpdateKinds } from "./agentAutoUpdatePreferences";
import {
  checkAllBuiltinAgentUpdates,
  checkBuiltinAgentLatest,
  listAgents,
  updateBuiltinAgent,
  type BuiltinInstallableKind,
} from "./agentRegistry";

export const AGENT_STARTUP_AUTO_UPDATE_DELAY_MS = 4_000;

export interface AgentStartupUpdateSuccess {
  kind: BuiltinInstallableKind;
  name: string;
  fromVersion?: string;
  toVersion?: string;
}

export interface AgentStartupUpdateFailure {
  kind: BuiltinInstallableKind;
  name: string;
  error: string;
}

export interface AgentStartupAutoUpdateResult {
  checkedKinds: BuiltinInstallableKind[];
  updated: AgentStartupUpdateSuccess[];
  failed: AgentStartupUpdateFailure[];
}

export interface AgentStartupAutoUpdateDeps {
  loadEnabledKinds?: () => Promise<BuiltinInstallableKind[]>;
  listAgents?: () => Promise<DetectedAgent[]>;
  checkAllUpdates?: (force?: boolean) => Promise<LatestVersionInfo[]>;
  updateAgent?: (kind: BuiltinInstallableKind) => Promise<DetectedAgent[]>;
  checkLatest?: (kind: string) => Promise<LatestVersionInfo>;
  publishLatest?: (list: LatestVersionInfo[]) => void;
}

function extractSemver(version: string | undefined): string | undefined {
  return version?.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? version?.trim();
}

export function isAgentUpdateNeeded(
  agent: DetectedAgent,
  latest: LatestVersionInfo | undefined,
): boolean {
  if (!latest || latest.manual || !latest.upgradable || !latest.latest) return false;
  const installed = extractSemver(latest.installed ?? agent.installedVersion);
  const target = extractSemver(latest.latest);
  if (!target) return false;
  if (installed && installed === target) return false;
  return true;
}

/**
 * Wise 启动时对用户开启「启动自动更新」的执行环境依次检查并静默更新。
 * 顺序执行更新命令，避免多个 npm 全局安装并发争抢锁。
 */
export async function runAgentStartupAutoUpdate(
  deps: AgentStartupAutoUpdateDeps = {},
): Promise<AgentStartupAutoUpdateResult> {
  const loadEnabledKinds = deps.loadEnabledKinds ?? loadAgentStartupAutoUpdateKinds;
  const fetchAgents = deps.listAgents ?? listAgents;
  const checkAllUpdates = deps.checkAllUpdates ?? checkAllBuiltinAgentUpdates;
  const updateAgent = deps.updateAgent ?? updateBuiltinAgent;
  const checkLatest = deps.checkLatest ?? checkBuiltinAgentLatest;
  const publishLatest = deps.publishLatest ?? publishLatestVersions;

  const enabledKinds = await loadEnabledKinds();
  if (enabledKinds.length === 0) {
    return { checkedKinds: [], updated: [], failed: [] };
  }

  const agents = await fetchAgents();
  const agentByKind = new Map<string, DetectedAgent>();
  for (const agent of agents) {
    if (agent.kind !== "custom") {
      agentByKind.set(agent.kind, agent);
    }
  }

  const candidates = enabledKinds.filter((kind) => {
    const agent = agentByKind.get(kind);
    return Boolean(agent?.available);
  });

  if (candidates.length === 0) {
    return { checkedKinds: [], updated: [], failed: [] };
  }

  let latestList: LatestVersionInfo[];
  try {
    latestList = await checkAllUpdates(false);
  } catch {
    return { checkedKinds: candidates, updated: [], failed: [] };
  }

  const latestByKind = new Map(latestList.map((entry) => [entry.kind, entry]));
  const updated: AgentStartupUpdateSuccess[] = [];
  const failed: AgentStartupUpdateFailure[] = [];

  for (const kind of candidates) {
    const agent = agentByKind.get(kind);
    if (!agent) continue;
    const latest = latestByKind.get(kind);
    if (!isAgentUpdateNeeded(agent, latest)) continue;

    const fromVersion = extractSemver(latest?.installed ?? agent.installedVersion);
    try {
      const refreshedAgents = await updateAgent(kind);
      const updatedAgent = refreshedAgents.find((entry) => entry.kind === kind);
      const toVersion = extractSemver(updatedAgent?.installedVersion ?? latest?.latest);
      if (updatedAgent?.installedVersion) {
        try {
          const refreshedLatest = await checkLatest(kind);
          publishLatest([{ ...refreshedLatest, installed: updatedAgent.installedVersion }]);
        } catch {
          if (latest) {
            publishLatest([
              {
                ...latest,
                installed: updatedAgent.installedVersion,
                upgradable: false,
              },
            ]);
          }
        }
      }
      updated.push({
        kind,
        name: agent.name,
        fromVersion,
        toVersion,
      });
    } catch (error) {
      failed.push({
        kind,
        name: agent.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { checkedKinds: candidates, updated, failed };
}
