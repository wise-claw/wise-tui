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
