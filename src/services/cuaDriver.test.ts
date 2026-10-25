import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as mcp from "./mcp";
import * as claude from "./claude";
import { testCuaDriverConnection, computerUseMcpLikelyRegistered, getComputerUseMcpRegistration, ensureCuaDriverComputerUseMcp } from "./cuaDriver";
import type { ClaudeMcpItem, ClaudeMcpStatusResponse } from "../types";

let probe: ReturnType<typeof spyOn> | undefined;
const registrationSpies: Array<ReturnType<typeof spyOn>> = [];
afterEach(() => { probe?.mockRestore(); for (const spy of registrationSpies.splice(0)) spy.mockRestore(); });

function data(item: Partial<ClaudeMcpItem> | null = {}): ClaudeMcpStatusResponse {
  return { user: item ? [{ id: "user::cua-driver", name: "cua-driver", command: "/driver/cua-driver mcp", enabled: true, scope: "user", sourcePath: "/config/claude.json", claudeJsonProjectKey: null, ...item } as ClaudeMcpItem] : [],
    local: [], projectShared: [], legacyUserSettings: [], legacyProjectSettings: [], pluginMcp: [] };
}

function mockRegistration(before: ClaudeMcpStatusResponse, after = before) {
  const read = spyOn(claude, "getClaudeMcpStatus").mockResolvedValueOnce(before).mockResolvedValue(after);
  const add = spyOn(claude, "addClaudeMcpServer").mockResolvedValue(undefined);
  const enable = spyOn(claude, "setClaudeMcpServerEnabled").mockResolvedValue(undefined);
  registrationSpies.push(read, add, enable);
  return { read, add, enable };
}

describe("desktop-control connection diagnostics", () => {
  test("probes the absolute driver executable and requires snapshot capability", async () => {
    probe = spyOn(mcp, "testMcpConnectionDraft").mockResolvedValue({ ok: true, tools: [{ name: "get_window_state" }, { name: "click" }] });
    expect((await testCuaDriverConnection(" /Applications/CuaDriver.app/Contents/MacOS/cua-driver ")).ok).toBe(true);
    expect(probe).toHaveBeenCalledWith({ name: "cua-driver", transport: {
      type: "stdio", command: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", args: ["mcp", "--claude-code-computer-use-compat"],
    } });
  });

  test("does not treat a successful handshake without window tools as ready", async () => {
    probe = spyOn(mcp, "testMcpConnectionDraft").mockResolvedValue({ ok: true, tools: [] });
    expect(await testCuaDriverConnection("/driver")).toMatchObject({ ok: false });
  });

  test("retains transport errors and rejects an absent driver", async () => {
    probe = spyOn(mcp, "testMcpConnectionDraft").mockResolvedValue({ ok: false, error: "MCP timeout" });
    expect(await testCuaDriverConnection("/driver")).toEqual({ ok: false, error: "MCP timeout" });
    await expect(testCuaDriverConnection(" ")).rejects.toThrow("请先安装");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  test("recognizes plugin-provided drivers to avoid duplicate registration", () => {
    const data: ClaudeMcpStatusResponse = { user: [], local: [], projectShared: [], legacyUserSettings: [], legacyProjectSettings: [], pluginMcp: [
      { name: "desktop", command: "/driver/cua-driver mcp" } as ClaudeMcpItem,
    ] };
    expect(computerUseMcpLikelyRegistered(data)).toBe(true);
  });

  test("enables a disabled driver in its existing scope without duplicating it", async () => {
    const before = data({ enabled: false });
    const { enable, add } = mockRegistration(before, data());
    await ensureCuaDriverComputerUseMcp("/driver/cua-driver", "/workspace");
    expect(enable).toHaveBeenCalledWith({ name: "cua-driver", scope: "user", sourcePath: "/config/claude.json", enabled: true, repositoryPath: "/workspace", claudeJsonProjectKey: null });
    expect(add).not.toHaveBeenCalled();
  });

  test("respects a repository override over the same user server name", () => {
    const settings = data();
    settings.local = [{ ...settings.user[0], enabled: false, scope: "local", sourcePath: "/workspace/.claude.json" }];
    expect(getComputerUseMcpRegistration(settings).state).toBe("disabled");
    expect(getComputerUseMcpRegistration(settings).item?.scope).toBe("local");
  });

  test("does not overwrite an invalid named configuration", async () => {
    const { enable, add } = mockRegistration(data({ command: "node another-server.js" }));
    await expect(ensureCuaDriverComputerUseMcp("/driver/cua-driver")).rejects.toThrow("启动命令无效");
    expect(add).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
  });

  test("accepts quoted launch wrappers without mistaking directory names for arguments", () => {
    expect(getComputerUseMcpRegistration(data({ command: "bash -lc '/driver/cua-driver mcp'" })).state).toBe("configured");
    expect(getComputerUseMcpRegistration(data({ command: "/tools/mcp/cua-driver" })).state).toBe("invalid");
  });

  test("keeps disabled plugin declarations read-only", async () => {
    const settings = data();
    settings.pluginMcp = [{ ...settings.user[0], enabled: false, scope: "plugin" }];
    settings.user = [];
    const { enable, add } = mockRegistration(settings);
    await expect(ensureCuaDriverComputerUseMcp("/driver/cua-driver")).rejects.toThrow("插件设置");
    expect(add).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
  });

  test("verifies enabled state after registration and rejects a failed enable", async () => {
    const { add, read } = mockRegistration(data(null), data());
    await ensureCuaDriverComputerUseMcp("/driver/cua-driver");
    expect(add).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockReset().mockResolvedValue(data({ enabled: false }));
    await expect(ensureCuaDriverComputerUseMcp("/driver/cua-driver")).rejects.toThrow("尚未启用");
  });
});
