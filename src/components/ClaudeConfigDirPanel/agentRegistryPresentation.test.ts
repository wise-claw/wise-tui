import { describe, expect, test } from "bun:test";
import type { DetectedAgent } from "../../types/detectedAgent";
import {
  canInstallBuiltinAgent,
  canUninstallBuiltinAgent,
  canUpdateBuiltinAgent,
  deriveAgentRegistryStats,
  describeAgentRuntime,
  filterAgents,
  formatDetectedAt,
  getAgentKindLabel,
  getAgentPathLabel,
  getBuiltinInstallCommand,
  getBuiltinUninstallCommand,
  getBuiltinUpdateCommand,
  getEmptyDescription,
  isDispatchableAgent,
} from "./agentRegistryPresentation";

const agents = [
  {
    id: "claude",
    name: "Claude Code",
    kind: "claude",
    available: true,
    backend: "claude",
    binaryPath: "/usr/local/bin/claude",
    command: "claude",
    detectedAt: "2026-05-17T00:00:00.000Z",
  },
  {
    id: "codex",
    name: "Codex CLI",
    kind: "codex",
    available: false,
    backend: "codex",
    command: "codex",
    detectedAt: "2026-05-17T00:00:00.000Z",
    failureReason: "command not found",
  },
  {
    id: "custom:local",
    name: "Local Agent",
    kind: "custom",
    available: true,
    backend: "custom",
    command: "/opt/wise/local-agent",
    args: ["--stdio", "--profile", "team"],
    env: { WISE_PROFILE: "team" },
    detectedAt: "2026-05-17T00:00:00.000Z",
  },
] satisfies DetectedAgent[];

describe("agent registry presentation helpers", () => {
  test("derives summary counters for runtime entry states", () => {
    expect(deriveAgentRegistryStats(agents)).toEqual({
      total: 3,
      available: 2,
      dispatchable: 1,
      detectedReserved: 1,
      custom: 1,
      builtin: 2,
      unavailable: 1,
    });
  });

  test("filters by availability, custom source, errors, and search text", () => {
    expect(filterAgents(agents, "available", "").map((agent) => agent.id)).toEqual(["claude"]);
    expect(filterAgents(agents, "custom", "").map((agent) => agent.id)).toEqual(["custom:local"]);
    expect(filterAgents(agents, "errors", "").map((agent) => agent.id)).toEqual(["codex"]);
    expect(filterAgents(agents, "all", "WISE_PROFILE").map((agent) => agent.id)).toEqual(["custom:local"]);
    expect(filterAgents(agents, "all", "command not found").map((agent) => agent.id)).toEqual(["codex"]);
  });

  test("returns Chinese empty-state descriptions for every filter", () => {
    expect(getEmptyDescription("all", "")).toBe("暂未探测到 Claude Code 运行入口");
    expect(getEmptyDescription("available", "")).toBe("当前没有可派发的执行环境，请重新探测或安装本机 Agent");
    expect(getEmptyDescription("custom", "")).toBe("还没有自定义预留入口");
    expect(getEmptyDescription("errors", "")).toBe("没有异常运行入口");
    expect(getEmptyDescription("all", "claude")).toBe("没有匹配的运行入口");
  });

  test("formats labels, runtime descriptions, paths, and invalid dates", () => {
    expect(isDispatchableAgent(agents[0])).toBe(true);
    expect(isDispatchableAgent(agents[2])).toBe(false);
    expect(canInstallBuiltinAgent(agents[0])).toBe(false);
    expect(canUpdateBuiltinAgent(agents[0])).toBe(true);
    expect(canUpdateBuiltinAgent(agents[1])).toBe(false);
    expect(canInstallBuiltinAgent(agents[1])).toBe(true);
    expect(canInstallBuiltinAgent(agents[2])).toBe(false);
    expect(
      canInstallBuiltinAgent({
        id: "cursor",
        name: "Cursor CLI",
        kind: "cursor",
        available: false,
        backend: "cursor",
        command: "agent",
        detectedAt: "2026-05-17T00:00:00.000Z",
        failureReason: "未配置 Cursor API Key",
      }),
    ).toBe(false);
    expect(getBuiltinInstallCommand("codex")).toBe("npm install -g @openai/codex");
    expect(getBuiltinUpdateCommand("codex")).toBe("npm install -g @openai/codex");
    expect(getBuiltinUninstallCommand("codex")).toBe("npm uninstall -g @openai/codex");
    expect(getBuiltinUninstallCommand("cursor")).toBe("清除 Cursor API Key（本地 app_settings）");
    expect(getAgentKindLabel("claude")).toBe("Claude");
    expect(getAgentKindLabel("codex")).toBe("Codex");
    expect(getAgentKindLabel("gemini")).toBe("Gemini");
    expect(getAgentKindLabel("opencode")).toBe("OpenCode");
    expect(getAgentKindLabel("qoder")).toBe("Qoder CLI");
    expect(getAgentKindLabel("antigravity")).toBe("Antigravity CLI");
    expect(getAgentKindLabel("cursor")).toBe("Cursor");
    expect(getAgentKindLabel("custom")).toBe("自定义");
    expect(getBuiltinInstallCommand("opencode")).toBe("npm install -g opencode-ai@latest");
    expect(getBuiltinInstallCommand("qoder")).toBe("npm install -g @qoder-ai/qodercli");
    expect(getBuiltinInstallCommand("antigravity")).toBe(
      "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    );
    expect(getBuiltinUpdateCommand("antigravity")).toBe(
      "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    );
    expect(getBuiltinUninstallCommand("antigravity")).toBe(
      "移除本机 Antigravity CLI（~/.local/bin/agy）",
    );
    expect(
      canInstallBuiltinAgent({
        id: "antigravity",
        name: "Antigravity CLI",
        kind: "antigravity",
        available: false,
        backend: "antigravity",
        command: "agy",
        detectedAt: "2026-05-17T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      canUpdateBuiltinAgent({
        id: "antigravity",
        name: "Antigravity CLI",
        kind: "antigravity",
        available: true,
        backend: "antigravity",
        command: "agy",
        detectedAt: "2026-05-17T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      canUninstallBuiltinAgent({
        id: "antigravity",
        name: "Antigravity CLI",
        kind: "antigravity",
        available: true,
        backend: "antigravity",
        command: "agy",
        detectedAt: "2026-05-17T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(getAgentPathLabel(agents[0])).toBe("/usr/local/bin/claude");
    expect(getAgentPathLabel(agents[1])).toBe("command not found");
    expect(getAgentPathLabel(agents[2])).toBe("/opt/wise/local-agent");
    expect(describeAgentRuntime(agents[0])).toContain("当前主运行时");
    expect(describeAgentRuntime(agents[0])).not.toContain("配置目录");
    expect(describeAgentRuntime(agents[1])).toContain("等待本机命令就绪");
    expect(describeAgentRuntime(agents[2])).toBe("本机预留命令（暂不可派发） · 3 个默认参数 · 1 个环境变量");
    expect(formatDetectedAt("not-a-date")).toBe("未记录");
    expect(
      canUninstallBuiltinAgent({
        id: "cursor",
        name: "Cursor CLI",
        kind: "cursor",
        available: true,
        backend: "cursor",
        command: "agent",
        detectedAt: "2026-05-17T00:00:00.000Z",
      }),
    ).toBe(true);
  });
});
