import { beforeEach, expect, mock, test } from "bun:test";
import type { DetectedAgent, LatestVersionInfo } from "../types/detectedAgent";

const invoke = mock(async (_command: string, _args?: unknown): Promise<unknown> => undefined);
mock.module("@tauri-apps/api/core", () => ({ invoke }));
const { checkRuntimeVersion, getRuntimeVersion, subscribeRuntimeVersion, updateRuntimeEnvironment } = await import("./runtimeEnvironmentUpdate");
const { getAgentRegistrySnapshot } = await import("../stores/agentRegistryStore");

let installed: string;
let available: boolean;
let failure: string | null;
let updateGate: Promise<void> | null;

function agents(): DetectedAgent[] {
  return [{ id: "codex", kind: "codex", name: "Codex", command: "codex", backend: "codex", available,
    installedVersion: installed, detectedAt: "2026-10-26T00:00:00Z" }];
}

beforeEach(() => {
  installed = "0.1.0";
  available = true;
  failure = null;
  updateGate = null;
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "agent_registry_list") return agents();
    if (command === "agent_registry_refresh") return agents();
    if (command === "agent_registry_check_latest") {
      if (failure === "check") throw new Error("version lookup offline");
      const kind = (args as { kind: string }).kind;
      return { kind, installed, latest: "0.2.0", upgradable: true, manual: kind === "cursor", checkedAt: 1 } satisfies LatestVersionInfo;
    }
    if (command === "agent_registry_update_builtin") {
      await updateGate;
      if (failure === "update") throw new Error("npm failed");
      installed = "0.2.0";
      return agents();
    }
    throw new Error(`unexpected command: ${command}`);
  });
});

function calls(command: string) {
  return invoke.mock.calls.filter(call => call[0] === command);
}

test("checks only the effective engine and shares Codex CLI/RPC results", async () => {
  await checkRuntimeVersion("codex-rpc");
  expect(invoke.mock.calls[0]?.[0]).toBe("agent_registry_list");
  expect(calls("agent_registry_check_latest")).toEqual([["agent_registry_check_latest", { kind: "codex" }]]);
  expect(getRuntimeVersion("codex")).toBe(getRuntimeVersion("codex-rpc"));
  expect(calls("agent_registry_update_builtin")).toHaveLength(0);
  expect(calls("agent_registry_check_updates")).toHaveLength(0);
});

test("simultaneously opened panes deduplicate checks and notify subscribers", async () => {
  let notifications = 0;
  const unsubscribe = subscribeRuntimeVersion(() => notifications++);
  try {
    const first = checkRuntimeVersion("codex");
    const second = checkRuntimeVersion("codex-rpc");
    expect(first).toBe(second);
    expect(getRuntimeVersion("codex").status).toBe("checking");
    await Promise.all([first, second]);
    expect(calls("agent_registry_check_latest")).toHaveLength(1);
    expect(notifications).toBeGreaterThanOrEqual(2);
  } finally { unsubscribe(); }
});

test("failed version checks can be retried", async () => {
  failure = "check";
  await expect(checkRuntimeVersion("codex")).rejects.toThrow("offline");
  expect(getRuntimeVersion("codex").status).toBe("idle");
  expect(getRuntimeVersion("codex").error).toContain("offline");
  failure = null;
  await checkRuntimeVersion("codex");
  expect(getRuntimeVersion("codex").error).toBeUndefined();
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(true);
});

test("already-current and manually managed engines never invoke npm update", async () => {
  installed = "codex-cli 0.2.0";
  await checkRuntimeVersion("codex");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(false);
  await expect(updateRuntimeEnvironment("codex")).rejects.toThrow("没有可自动更新");
  await checkRuntimeVersion("cursor");
  await expect(updateRuntimeEnvironment("cursor")).rejects.toThrow("没有可自动更新");
  expect(calls("agent_registry_update_builtin")).toHaveLength(0);
});

test("an asynchronous update survives unsubscribe, deduplicates clicks and verifies the installed version", async () => {
  await checkRuntimeVersion("codex-rpc");
  let finish!: () => void;
  updateGate = new Promise(resolve => { finish = resolve; });
  const unsubscribe = subscribeRuntimeVersion(() => {});
  const first = updateRuntimeEnvironment("codex-rpc");
  const second = updateRuntimeEnvironment("codex");
  expect(first).toBe(second);
  expect(checkRuntimeVersion("codex")).toBe(first);
  expect(getRuntimeVersion("codex").status).toBe("updating");
  unsubscribe();
  finish();
  await first;
  expect(calls("agent_registry_update_builtin")).toEqual([["agent_registry_update_builtin", { kind: "codex" }]]);
  expect(calls("agent_registry_check_latest")).toHaveLength(2);
  expect(getRuntimeVersion("codex").info?.installed).toBe("0.2.0");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(false);
  expect(getAgentRegistrySnapshot().latestByKind.get("codex")?.upgradable).toBe(false);
});

test("failed updates preserve the offer and allow retry", async () => {
  await checkRuntimeVersion("codex");
  failure = "update";
  await expect(updateRuntimeEnvironment("codex")).rejects.toThrow("npm failed");
  expect(getRuntimeVersion("codex").status).toBe("idle");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(true);
  failure = null;
  await updateRuntimeEnvironment("codex");
  expect(getRuntimeVersion("codex").error).toBeUndefined();
});

test("an unavailable runtime after npm completes is reported as failure", async () => {
  await checkRuntimeVersion("codex");
  available = false;
  await expect(updateRuntimeEnvironment("codex")).rejects.toThrow("更新后未探测到");
  expect(getRuntimeVersion("codex").error).toContain("更新后未探测到");
});

test("a post-update lookup failure does not misreport a successful npm update as failed", async () => {
  await checkRuntimeVersion("codex");
  let finish!: () => void;
  updateGate = new Promise(resolve => { finish = resolve; });
  const pending = updateRuntimeEnvironment("codex");
  failure = "check";
  finish();
  await pending;
  expect(getRuntimeVersion("codex").error).toBeUndefined();
  expect(getRuntimeVersion("codex").info?.installed).toBe("0.2.0");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(false);
});

test("a late check for the previous engine does not replace the selected engine's version", async () => {
  let finishCodex!: (info: LatestVersionInfo) => void;
  invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "agent_registry_list") return agents();
    const kind = (args as { kind: string }).kind;
    if (kind === "codex") return new Promise<LatestVersionInfo>(resolve => { finishCodex = resolve; });
    return { kind, installed: "1.0.0", latest: "1.0.0", manual: false, upgradable: false, checkedAt: 1 };
  });
  const previous = checkRuntimeVersion("codex");
  await checkRuntimeVersion("claude");
  const selected = getRuntimeVersion("claude");
  finishCodex({ kind: "codex", installed: "0.1.0", latest: "0.2.0", manual: false, upgradable: true, checkedAt: 1 });
  await previous;
  expect(getRuntimeVersion("claude")).toBe(selected);
  expect(getRuntimeVersion("claude").info?.kind).toBe("claude");
});

test("manual detection bypasses the registry cache and publishes newly installed runtimes", async () => {
  await checkRuntimeVersion("codex");
  installed = "0.2.0";
  await checkRuntimeVersion("codex-rpc", true);
  expect(calls("agent_registry_refresh")).toEqual([["agent_registry_refresh", { force: true }]]);
  expect(getRuntimeVersion("codex").info?.installed).toBe("0.2.0");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(false);
  expect(getAgentRegistrySnapshot().agents.find(agent => agent.kind === "codex")?.installedVersion).toBe("0.2.0");
});

test("failed manual detection can be retried without leaving the checking state stuck", async () => {
  invoke.mockImplementationOnce(async () => { throw new Error("probe failed"); });
  await expect(checkRuntimeVersion("codex", true)).rejects.toThrow("probe failed");
  expect(getRuntimeVersion("codex").status).toBe("idle");
  await checkRuntimeVersion("codex", true);
  expect(getRuntimeVersion("codex").error).toBeUndefined();
});

test("a successful command that leaves the selected runtime unchanged is a failed update", async () => {
  await checkRuntimeVersion("codex");
  invoke.mockImplementation(async (command: string) => {
    if (command === "agent_registry_update_builtin") return [{ ...agents()[0], installedVersion: "codex-cli 0.1.0" }];
    throw new Error(`unexpected command: ${command}`);
  });
  await expect(updateRuntimeEnvironment("codex")).rejects.toThrow("更新未生效");
  expect(getRuntimeVersion("codex").error).toContain("另一份安装");
  expect(getRuntimeVersion("codex").info?.upgradable).toBe(true);
});
