import type { DetectedAgent, LatestVersionInfo } from "../types/detectedAgent";
import { isAgentKind } from "../types/detectedAgent";

type Listener = () => void;

export type AgentRegistryStoreSnapshot = {
  agents: DetectedAgent[];
  loaded: boolean;
  /** 来自后端 `agent_registry_check_updates` 的批量结果,按 kind(`"claude"` / `"custom:abc"`)索引。 */
  latestByKind: ReadonlyMap<string, LatestVersionInfo>;
};

let agents: DetectedAgent[] = [];
let loaded = false;
let latestByKind: ReadonlyMap<string, LatestVersionInfo> = new Map();
let snapshot: AgentRegistryStoreSnapshot = { agents, loaded, latestByKind };
const listeners = new Set<Listener>();

export function getAgentRegistrySnapshot(): AgentRegistryStoreSnapshot {
  return snapshot;
}

export function subscribeAgentRegistry(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function versionToken(version: string | undefined): string | undefined {
  return version?.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? version?.trim();
}

function reconcileLatestByKind(
  current: ReadonlyMap<string, LatestVersionInfo>,
  nextAgents: DetectedAgent[],
): ReadonlyMap<string, LatestVersionInfo> {
  if (current.size === 0) return current;
  let changed = false;
  const next = new Map(current);
  for (const agent of nextAgents) {
    const existing = next.get(agent.id);
    if (!existing) continue;
    const installed = agent.available ? agent.installedVersion : undefined;
    const upgradable = Boolean(
      !existing.manual &&
        installed &&
        existing.latest &&
        existing.upgradable &&
        versionToken(installed) !== versionToken(existing.latest),
    );
    if (existing.installed !== installed || existing.upgradable !== upgradable) {
      next.set(agent.id, { ...existing, installed, upgradable });
      changed = true;
    }
  }
  return changed ? next : current;
}

export function publishAgentRegistry(nextAgents: DetectedAgent[]): void {
  agents = nextAgents;
  loaded = true;
  latestByKind = reconcileLatestByKind(latestByKind, nextAgents);
  snapshot = { agents, loaded, latestByKind };
  for (const fn of listeners) {
    fn();
  }
}

export function publishLatestVersions(list: LatestVersionInfo[]): void {
  if (list.length === 0) return;
  const next = new Map(latestByKind);
  for (const info of list) {
    next.set(info.kind, info);
  }
  latestByKind = next;
  snapshot = { agents, loaded, latestByKind };
  for (const fn of listeners) {
    fn();
  }
}

export function selectCodexAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "codex") && agent.available);
}

export function selectCursorAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "cursor") && agent.available);
}

export function selectOpencodeAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "opencode") && agent.available);
}

export function selectDeepseekAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "deepseek") && agent.available);
}

export function selectCodebuddyAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "codebuddy") && agent.available);
}

export function selectQoderAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "qoder") && agent.available);
}

export function selectAntigravityAvailable(snap: AgentRegistryStoreSnapshot): boolean {
  if (!snap.loaded) return false;
  return snap.agents.some((agent) => isAgentKind(agent, "antigravity") && agent.available);
}

export function selectLatestForKind(
  snap: AgentRegistryStoreSnapshot,
  kind: string,
): LatestVersionInfo | undefined {
  return snap.latestByKind.get(kind);
}

export function selectUpgradableCount(snap: AgentRegistryStoreSnapshot): number {
  let n = 0;
  for (const v of snap.latestByKind.values()) {
    if (v.upgradable) n++;
  }
  return n;
}