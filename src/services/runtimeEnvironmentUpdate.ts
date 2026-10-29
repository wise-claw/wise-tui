import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { LatestVersionInfo } from "../types/detectedAgent";
import { publishLatestVersions } from "../stores/agentRegistryStore";
import { checkBuiltinAgentLatest, listAgents, refreshAgents, updateBuiltinAgent } from "./agentRegistry";

export interface RuntimeVersionState {
  status: "idle" | "checking" | "updating";
  info?: LatestVersionInfo;
  error?: string;
}

const idle: RuntimeVersionState = { status: "idle" };
const states = new Map<string, RuntimeVersionState>();
const checks = new Map<string, Promise<void>>();
const updates = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

export function runtimeAgentKind(engine: SessionExecutionEngine) {
  return engine === "codex-rpc" ? "codex" : engine;
}

function versionNumber(value: string | undefined) {
  return value?.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? value;
}

function normalizeInfo(info: LatestVersionInfo): LatestVersionInfo {
  return { ...info, upgradable: info.upgradable && !!info.installed && !!info.latest &&
    versionNumber(info.installed) !== versionNumber(info.latest) };
}

function publish(kind: string, state: RuntimeVersionState) {
  states.set(kind, state);
  if (state.info) publishLatestVersions([state.info]);
  for (const listener of listeners) listener();
}

export function subscribeRuntimeVersion(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getRuntimeVersion(engine: SessionExecutionEngine): RuntimeVersionState {
  return states.get(runtimeAgentKind(engine)) ?? idle;
}

/** Each opened menu checks its effective engine; concurrent panes share one request. */
export function checkRuntimeVersion(engine: SessionExecutionEngine, force = false): Promise<void> {
  const kind = runtimeAgentKind(engine);
  const existing = updates.get(kind) ?? checks.get(kind);
  if (existing) return existing;
  publish(kind, { ...getRuntimeVersion(engine), status: "checking", error: undefined });
  const request = (async () => {
    // The native latest-version command reads the registry snapshot, so initialize it first.
    if (force) await refreshAgents(true);
    else await listAgents();
    const info = normalizeInfo(await checkBuiltinAgentLatest(kind));
    publish(kind, { status: "idle", info });
  })().catch(error => {
    publish(kind, { status: "idle", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }).finally(() => { checks.delete(kind); });
  checks.set(kind, request);
  return request;
}

/** Shared, non-cancellable job: closing the menu or changing panes must not stop npm. */
export function updateRuntimeEnvironment(engine: SessionExecutionEngine): Promise<void> {
  const kind = runtimeAgentKind(engine);
  const existing = updates.get(kind);
  if (existing) return existing;
  const state = getRuntimeVersion(engine);
  if (kind === "cursor" || state.status === "checking" || !state.info?.upgradable || state.info.manual) {
    return Promise.reject(new Error("当前执行环境没有可自动更新的版本"));
  }
  publish(kind, { ...state, status: "updating", error: undefined });
  const request = (async () => {
    const agents = await updateBuiltinAgent(kind);
    const agent = agents.find(entry => entry.kind === kind);
    if (!agent?.available) throw new Error("更新后未探测到执行环境，请检查安装结果后重试");
    if (!agent.installedVersion || versionNumber(agent.installedVersion) === versionNumber(state.info?.installed)) {
      throw new Error(`更新未生效：实际使用的版本仍为 ${agent.installedVersion ?? "未知"}，请检查当前执行文件是否来自另一份安装`);
    }
    // Re-read the installed version after updating; do not trust the cached upgradable flag.
    let info: LatestVersionInfo = { ...state.info!, installed: agent.installedVersion };
    try {
      info = { ...await checkBuiltinAgentLatest(kind), installed: agent.installedVersion };
    } catch {
      // npm succeeded even if the subsequent version lookup is offline.
    }
    publish(kind, { status: "idle", info: normalizeInfo(info) });
  })().catch(error => {
    publish(kind, { ...state, status: "idle", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }).finally(() => { updates.delete(kind); });
  updates.set(kind, request);
  return request;
}
