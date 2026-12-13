import { describe, expect, mock, test } from "bun:test";
import type { DetectedAgent, LatestVersionInfo } from "../types/detectedAgent";
import { normalizeAgentStartupAutoUpdateKinds } from "./agentAutoUpdatePreferences";
import { isAgentUpdateNeeded, runAgentStartupAutoUpdate } from "./agentStartupAutoUpdate";

function makeAgent(overrides: Partial<DetectedAgent> & { id: string; kind: DetectedAgent["kind"]; name: string }): DetectedAgent {
  return {
    available: true,
    backend: overrides.kind,
    command: overrides.kind,
    args: [],
    env: {},
    detectedAt: "2026-12-13T00:00:00.000Z",
    ...overrides,
  };
}

describe("agentAutoUpdatePreferences", () => {
  test("normalizes valid builtin kinds and strips duplicates or unsupported kinds", () => {
    expect(
      normalizeAgentStartupAutoUpdateKinds([
        "claude",
        "codex",
        "claude",
        "cursor",
        "custom",
        "unknown",
        123,
      ]),
    ).toEqual(["claude", "codex"]);
    expect(normalizeAgentStartupAutoUpdateKinds(null)).toEqual([]);
  });
});

describe("isAgentUpdateNeeded", () => {
  test("ignores false-positive upgradable when semver matches after prefix normalization", () => {
    const codex = makeAgent({
      id: "codex",
      kind: "codex",
      name: "Codex CLI",
      installedVersion: "codex-cli 0.177.4",
    });
    const latest: LatestVersionInfo = {
      kind: "codex",
      installed: "codex-cli 0.177.4",
      latest: "0.177.4",
      upgradable: true,
      manual: false,
      checkedAt: "2026-12-13T00:00:00.000Z",
    };
    expect(isAgentUpdateNeeded(codex, latest)).toBe(false);
  });

  test("returns true when a newer semver is available", () => {
    const claude = makeAgent({
      id: "claude",
      kind: "claude",
      name: "Claude Code",
      installedVersion: "2.1.331",
    });
    const latest: LatestVersionInfo = {
      kind: "claude",
      installed: "2.1.331",
      latest: "2.1.346",
      upgradable: true,
      manual: false,
      checkedAt: "2026-12-13T00:00:00.000Z",
    };
    expect(isAgentUpdateNeeded(claude, latest)).toBe(true);
  });
});

describe("runAgentStartupAutoUpdate", () => {
  test("skips all network/registry calls when no agents are opted in", async () => {
    const listAgents = mock(async () => []);
    const checkAllUpdates = mock(async () => []);
    const result = await runAgentStartupAutoUpdate({
      loadEnabledKinds: async () => [],
      listAgents,
      checkAllUpdates,
    });
    expect(result).toEqual({ checkedKinds: [], updated: [], failed: [] });
    expect(listAgents).not.toHaveBeenCalled();
    expect(checkAllUpdates).not.toHaveBeenCalled();
  });

  test("updates only enabled, available, truly upgradable agents sequentially and isolates failures", async () => {
    const order: string[] = [];
    const published: LatestVersionInfo[][] = [];

    const claude = makeAgent({ id: "claude", kind: "claude", name: "Claude Code", installedVersion: "2.1.331" });
    const codex = makeAgent({ id: "codex", kind: "codex", name: "Codex CLI", installedVersion: "codex-cli 0.177.4" });
    const qoder = makeAgent({ id: "qoder", kind: "qoder", name: "Qoder CLI", installedVersion: "1.1.96" });
    const opencode = makeAgent({ id: "opencode", kind: "opencode", name: "OpenCode", available: false });

    const result = await runAgentStartupAutoUpdate({
      loadEnabledKinds: async () => ["claude", "codex", "qoder", "opencode"],
      listAgents: async () => [claude, codex, qoder, opencode],
      checkAllUpdates: async () => [
        { kind: "claude", installed: "2.1.331", latest: "2.1.346", upgradable: true, manual: false, checkedAt: "2026-12-13T00:00:00.000Z" },
        { kind: "codex", installed: "codex-cli 0.177.4", latest: "0.177.4", upgradable: true, manual: false, checkedAt: "2026-12-13T00:00:00.000Z" },
        { kind: "qoder", installed: "1.1.96", latest: "1.1.111", upgradable: true, manual: false, checkedAt: "2026-12-13T00:00:00.000Z" },
      ],
      updateAgent: async (kind) => {
        order.push(kind);
        if (kind === "qoder") {
          throw new Error("npm EACCES");
        }
        return [
          { ...claude, installedVersion: "2.1.346" },
          codex,
          qoder,
          opencode,
        ];
      },
      checkLatest: async (kind) => ({
        kind,
        installed: "2.1.346",
        latest: "2.1.346",
        upgradable: false,
        manual: false,
        checkedAt: "2026-12-13T00:01:00.000Z",
      }),
      publishLatest: (list) => {
        published.push(list);
      },
    });

    expect(order).toEqual(["claude", "qoder"]);
    expect(result.checkedKinds).toEqual(["claude", "codex", "qoder"]);
    expect(result.updated).toEqual([
      { kind: "claude", name: "Claude Code", fromVersion: "2.1.331", toVersion: "2.1.346" },
    ]);
    expect(result.failed).toEqual([
      { kind: "qoder", name: "Qoder CLI", error: "npm EACCES" },
    ]);
    expect(published).toHaveLength(1);
    expect(published[0]?.[0]?.upgradable).toBe(false);
  });
});
