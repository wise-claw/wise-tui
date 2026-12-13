import type { BuiltinInstallableKind } from "./agentRegistry";
import { getAppSettingJson, setAppSettingJson } from "./appSettingsStore";

export const AGENT_STARTUP_AUTO_UPDATE_KEY = "wise.agentRegistry.startupAutoUpdate.v1";
export const AGENT_STARTUP_AUTO_UPDATE_CHANGED = "wise-agent-startup-auto-update-changed";

const VALID_KINDS = new Set<BuiltinInstallableKind>([
  "claude",
  "codex",
  "deepseek",
  "codebuddy",
  "opencode",
  "qoder",
  "antigravity",
]);

export function normalizeAgentStartupAutoUpdateKinds(raw: unknown): BuiltinInstallableKind[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<BuiltinInstallableKind>();
  const result: BuiltinInstallableKind[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    if (!VALID_KINDS.has(item as BuiltinInstallableKind)) continue;
    const kind = item as BuiltinInstallableKind;
    if (seen.has(kind)) continue;
    seen.add(kind);
    result.push(kind);
  }
  return result;
}

export async function loadAgentStartupAutoUpdateKinds(): Promise<BuiltinInstallableKind[]> {
  const saved = await getAppSettingJson<unknown>(AGENT_STARTUP_AUTO_UPDATE_KEY);
  return normalizeAgentStartupAutoUpdateKinds(saved);
}

export async function saveAgentStartupAutoUpdateKinds(
  kinds: readonly BuiltinInstallableKind[],
): Promise<BuiltinInstallableKind[]> {
  const normalized = normalizeAgentStartupAutoUpdateKinds(kinds);
  await setAppSettingJson(AGENT_STARTUP_AUTO_UPDATE_KEY, normalized);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<BuiltinInstallableKind[]>(AGENT_STARTUP_AUTO_UPDATE_CHANGED, {
        detail: normalized,
      }),
    );
  }
  return normalized;
}

export async function setAgentStartupAutoUpdate(
  kind: BuiltinInstallableKind,
  enabled: boolean,
): Promise<BuiltinInstallableKind[]> {
  const current = await loadAgentStartupAutoUpdateKinds();
  const next = enabled
    ? [...current, kind]
    : current.filter((entry) => entry !== kind);
  return saveAgentStartupAutoUpdateKinds(next);
}
