import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as claude from "./claude";
import * as cuaDriver from "./cuaDriver";
import * as computerUse from "./computerUse";
import type { ClaudeMcpItem, ClaudeMcpStatusResponse } from "../types";

const spies: Array<ReturnType<typeof spyOn>> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function mcpData(item: Partial<ClaudeMcpItem> | null = {}): ClaudeMcpStatusResponse {
  return {
    user: item
      ? [
          {
            id: `user::${computerUse.WISE_COMPUTER_USE_MCP_NAME}`,
            name: computerUse.WISE_COMPUTER_USE_MCP_NAME,
            command: "http://localhost:43120/mcp",
            enabled: true,
            scope: "user",
            sourcePath: "/config/claude.json",
            claudeJsonProjectKey: null,
            ...item,
          } as ClaudeMcpItem,
        ]
      : [],
    local: [],
    projectShared: [],
    legacyUserSettings: [],
    legacyProjectSettings: [],
    pluginMcp: [],
  };
}

describe("hybrid computer-use MCP registration", () => {
  test("defaults visual grounding to disabled without local model endpoints", () => {
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.grounding.provider).toBe("disabled");
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.grounding.baseUrl).toBe("");
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.grounding.model).toBe("");
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.incrementalDiffReads).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.autoVisualRegionsOnEmptyAx).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.allowForegroundFallback).toBe(false);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.safetyGuardEnabled).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.protectedApps).toEqual([]);
  });

  test("detects configured, disabled, invalid, and missing states", () => {
    expect(computerUse.getHybridComputerUseMcpRegistration(mcpData()).state).toBe("configured");
    expect(computerUse.getHybridComputerUseMcpRegistration(mcpData({ enabled: false })).state).toBe("disabled");
    expect(computerUse.getHybridComputerUseMcpRegistration(mcpData({ command: "node wrong.js" })).state).toBe("invalid");
    expect(computerUse.getHybridComputerUseMcpRegistration(mcpData(null)).state).toBe("missing");
  });

  test("registers Streamable HTTP MCP with bearer authorization header", async () => {
    const add = spyOn(claude, "addClaudeMcpServer").mockResolvedValue(undefined);
    spies.push(add);
    await computerUse.registerHybridComputerUseMcp(" http://localhost:45555/mcp ", " tok123 ");
    expect(add).toHaveBeenCalledWith({
      scope: "user",
      transport: "http",
      name: computerUse.WISE_COMPUTER_USE_MCP_NAME,
      repositoryPath: null,
      url: "http://localhost:45555/mcp",
      command: null,
      args: null,
      headers: ["Authorization: Bearer tok123"],
      envPairs: null,
    });
  });

  test("ensureHybridComputerUseSetup replaces stale gateway URL when ephemeral port changes", async () => {
    const ensureCua = spyOn(cuaDriver, "ensureCuaDriverComputerUseMcp").mockResolvedValue(undefined);
    const startGw = spyOn(computerUse, "startComputerUseGateway").mockResolvedValue({
      running: true,
      paused: false,
      url: "http://localhost:51234/mcp",
      authToken: "fresh-token",
      routerSkillInstalled: true,
      routerSkillPath: "/Users/test/.claude/skills/wise-computer-use-router/SKILL.md",
      activeSkillCount: 1,
      staleSkillCount: 0,
      candidateTrajectoryCount: 0,
    });
    const status = spyOn(claude, "getClaudeMcpStatus").mockResolvedValue(mcpData({ command: "http://localhost:40001/mcp" }));
    const remove = spyOn(claude, "removeClaudeMcpServer").mockResolvedValue(undefined);
    const add = spyOn(claude, "addClaudeMcpServer").mockResolvedValue(undefined);
    spies.push(ensureCua, startGw, status, remove, add);

    const gw = await computerUse.ensureHybridComputerUseSetup("/usr/local/bin/cua-driver", "/repo");
    expect(gw.url).toBe("http://localhost:51234/mcp");
    expect(ensureCua).toHaveBeenCalledWith("/usr/local/bin/cua-driver", "/repo");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith({
      scope: "user",
      transport: "http",
      name: computerUse.WISE_COMPUTER_USE_MCP_NAME,
      repositoryPath: null,
      url: "http://localhost:51234/mcp",
      command: null,
      args: null,
      headers: ["Authorization: Bearer fresh-token"],
      envPairs: null,
    });
  });
});

describe("visual grounding settings", () => {
  const local = {
    ...computerUse.DEFAULT_COMPUTER_USE_CONFIG.grounding,
    provider: "openai_compat" as const,
    baseUrl: " http://127.0.0.1:8080/v1/ ",
    model: " MAI-UI-2B ",
  };

  test("saves deliberate local model selections without changing the default", () => {
    const value = computerUse.prepareGroundingConfig(local);
    expect(value.userConfigured).toBe(true);
    expect(value.model).toBe("MAI-UI-2B");
    expect(value.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(computerUse.groundingEndpoint(value).local).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.grounding.provider).toBe("disabled");
  });

  test("local preset uses the adapter contract and never carries a previous key", () => {
    const draft = computerUse.localMaiGroundingPreset();
    expect(computerUse.groundingEndpoint(draft)).toEqual({ local: true, origin: "http://127.0.0.1:48328" });
    expect(draft.normalized1000).toBe(true);
    expect(draft.model).toBe("MAI-UI-2B");
    draft.apiKey = "draft only";
    expect(computerUse.localMaiGroundingPreset().apiKey).toBe("");
    expect(computerUse.localGtaGroundingPreset()).toMatchObject({
      model: "GTA1-7B", baseUrl: "http://127.0.0.1:48328/v1", apiKey: "", normalized1000: false,
    });
  });

  test("checks the adapter key and coordinate units without imposing keys on custom URLs", () => {
    for (const preset of [computerUse.localMaiGroundingPreset(), computerUse.localGtaGroundingPreset()]) {
      expect(() => computerUse.prepareGroundingConfig(preset)).toThrow("密钥");
      const configured = { ...preset, apiKey: "test-local-service-key" };
      expect(computerUse.prepareGroundingConfig(configured).userConfigured).toBe(true);
      expect(() => computerUse.prepareGroundingConfig({
        ...configured, normalized1000: !configured.normalized1000,
      })).toThrow("坐标");
      expect(computerUse.prepareGroundingConfig({ ...preset, baseUrl: "http://127.0.0.1:8080/v1" }).apiKey).toBe("");
    }
  });

  test("distinguishes remote screenshot destinations and rejects insecure or ambiguous URLs", () => {
    const check = (baseUrl: string) => computerUse.prepareGroundingConfig({ ...local, baseUrl });
    expect(computerUse.groundingEndpoint(check("https://localhost.example.org/v1")).local).toBe(false);
    expect(computerUse.groundingEndpoint(check("http://[::1]:8080/v1")).local).toBe(true);
    for (const url of ["http://localhost.example.org/", "https://key@example.org", "file:///x", "https://host/v1?token=test"]) {
      expect(() => check(url)).toThrow();
    }
    expect(() => computerUse.prepareGroundingConfig({ ...local, model: " " })).toThrow();
  });
});

describe("skydive defaults and snapshot parsing", () => {
  test("exposes safe Skydive defaults", () => {
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveEnabled).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveExecutionMode).toBe("background");
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveActionSpeed).toBe("normal");
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveInteractiveSafety).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveDoubleEscStop).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydiveUserOverrideOnInput).toBe(true);
    expect(computerUse.DEFAULT_COMPUTER_USE_CONFIG.skydivePrivateScopeApp).toBeNull();
  });

  test("rejects malformed snapshots and normalizes partial valid payloads", () => {
    expect(computerUse.parseSkydiveSnapshot(null)).toBeNull();
    expect(computerUse.parseSkydiveSnapshot("invalid")).toBeNull();
    expect(computerUse.parseSkydiveSnapshot({})).toBeNull();

    const parsed = computerUse.parseSkydiveSnapshot({
      phase: "acting",
      activeApp: "Safari",
      stepIndex: 2,
      stepTotal: 4,
      recentEvents: "not-an-array",
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.phase).toBe("acting");
    expect(parsed?.activeApp).toBe("Safari");
    expect(parsed?.stepIndex).toBe(2);
    expect(parsed?.recentEvents).toEqual([]);
    expect(parsed?.pendingConfirmation).toBeNull();
  });
});

describe("cross-window computer-use config parsing", () => {
  test("validates untrusted config sync payloads and fills defaults", () => {
    expect(computerUse.parseComputerUseConfig(null)).toBeNull();
    expect(computerUse.parseComputerUseConfig({})).toBeNull();
    const cfg = computerUse.parseComputerUseConfig({
      mode: "hybrid",
      skydiveExecutionMode: "dry_run",
      skydivePrivateScopeApp: "Safari",
    });
    expect(cfg).not.toBeNull();
    expect(cfg?.skydiveExecutionMode).toBe("dry_run");
    expect(cfg?.skydivePrivateScopeApp).toBe("Safari");
    expect(cfg?.grounding.provider).toBe("disabled");
  });
});
