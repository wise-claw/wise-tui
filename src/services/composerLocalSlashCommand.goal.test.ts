import { afterEach, describe, expect, mock, test } from "bun:test";
import type { CodexThreadGoal } from "./codexRpc";

const goalFixture: CodexThreadGoal = {
  threadId: "thr-1",
  objective: "完成登录页",
  status: "active",
  tokenBudget: 50_000,
  tokensUsed: 120,
  timeUsedSeconds: 65,
  createdAt: 1,
  updatedAt: 2,
};

const getGoal = mock(async () => goalFixture as CodexThreadGoal | null);
const setGoal = mock(async (_target: unknown, patch: Partial<CodexThreadGoal>) => ({
  ...goalFixture,
  ...patch,
}));
const clearGoal = mock(async () => true);

mock.module("./codexRpc", () => ({
  getCodexThreadGoal: getGoal,
  setCodexThreadGoal: setGoal,
  clearCodexThreadGoal: clearGoal,
}));

const { executeComposerLocalSlashCommand } = await import("./composerLocalSlashCommand");
const {
  clearCodexThreadGoalStoreForTests,
  getCodexThreadGoalSnapshot,
  setCodexThreadGoalSnapshot,
} = await import("../stores/codexThreadGoalStore");
const { parseComposerLocalSlashCommand } = await import("../utils/composerLocalSlashCommand");

const codexSession = {
  id: "tab-1",
  claudeSessionId: "thr-1",
  repositoryPath: "/repo",
  executionEngine: "codex-rpc",
} as never;

function run(text: string, extra: Record<string, unknown> = {}) {
  const command = parseComposerLocalSlashCommand(text, "codex-rpc");
  if (!command) throw new Error(`未解析为本地命令：${text}`);
  return executeComposerLocalSlashCommand(command, {
    sessionId: "tab-1",
    repositoryPath: "/repo",
    session: codexSession,
    ...extra,
  });
}

afterEach(() => {
  clearCodexThreadGoalStoreForTests();
  getGoal.mockClear();
  setGoal.mockClear();
  clearGoal.mockClear();
  getGoal.mockImplementation(async () => goalFixture);
  clearGoal.mockImplementation(async () => true);
});

describe("/goal 命令执行", () => {
  test("set 走回合链路而不是直接写 goal RPC", async () => {
    const startCodexGoal = mock(async () => {});
    const result = await run("/goal 完成登录页", { startCodexGoal });
    expect(result).toBeNull();
    expect(startCodexGoal).toHaveBeenCalledWith("完成登录页", "/goal 完成登录页");
    expect(setGoal).not.toHaveBeenCalled();
  });

  test("set 缺少回合入口时明确报错", async () => {
    await expect(run("/goal 完成登录页")).rejects.toThrow(/不支持 \/goal/);
  });

  test("status 读取服务端目标并投影到 per-tab store", async () => {
    const result = await run("/goal status");
    expect(result).toContain("完成登录页");
    expect(result).toContain("待继续");
    expect(result).toContain("50,000");
    expect(getCodexThreadGoalSnapshot("tab-1")?.objective).toBe("完成登录页");
  });

  test("只有正在执行的 active 目标才显示进行中", async () => {
    const result = await run("/goal status", {
      session: { id: "tab-1", executionEngine: "codex-rpc", claudeSessionId: "thr-1", status: "running" },
    });
    expect(result).toContain("进行中");
  });

  test("尚无线程时 status 用本地投影回答，不冷启动 app-server", async () => {
    setCodexThreadGoalSnapshot("tab-1", { ...goalFixture, status: "paused" });
    const result = await executeComposerLocalSlashCommand(
      { kind: "goal", raw: "/goal", goal: { action: "status" } },
      {
        sessionId: "tab-1",
        repositoryPath: "/repo",
        session: { id: "tab-1", executionEngine: "codex-rpc" } as never,
      },
    );
    expect(result).toContain("已暂停");
    expect(getGoal).not.toHaveBeenCalled();
  });

  test("pause / resume / complete 只改状态字段", async () => {
    await run("/goal pause");
    expect(setGoal).toHaveBeenLastCalledWith(
      { sessionId: "tab-1", threadId: "thr-1", projectPath: "/repo" },
      { status: "paused" },
    );
    await run("/goal resume");
    expect(setGoal).toHaveBeenLastCalledWith(expect.anything(), { status: "active" });
    await run("/goal complete");
    expect(setGoal).toHaveBeenLastCalledWith(expect.anything(), { status: "complete" });
    expect(getCodexThreadGoalSnapshot("tab-1")?.status).toBe("complete");
  });

  test("resume 在空闲时开启目标回合，而不是只改 status", async () => {
    const startCodexGoal = mock(async () => {});
    const result = await run("/goal resume", { startCodexGoal });
    expect(startCodexGoal).toHaveBeenCalledWith("完成登录页", "/goal resume");
    expect(setGoal).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  test("budget 写入 token 预算，off 表示不限", async () => {
    await run("/goal budget 80k");
    expect(setGoal).toHaveBeenLastCalledWith(expect.anything(), { tokenBudget: 80_000 });
    await run("/goal budget off");
    expect(setGoal).toHaveBeenLastCalledWith(expect.anything(), { tokenBudget: null });
  });

  test("裸 budget 视为查询，不写入", async () => {
    const result = await run("/goal budget");
    expect(result).toContain("完成登录页");
    expect(setGoal).not.toHaveBeenCalled();
  });

  test("无目标时状态类操作给出设置指引而非服务端报错", async () => {
    getGoal.mockImplementation(async () => null);
    const result = await run("/goal pause");
    expect(result).toContain("尚未设置持久目标");
    expect(setGoal).not.toHaveBeenCalled();
    expect(getCodexThreadGoalSnapshot("tab-1")).toBeNull();
  });

  test("clear 调用清除 RPC 并清空本地投影", async () => {
    setCodexThreadGoalSnapshot("tab-1", goalFixture);
    const result = await run("/goal clear");
    expect(result).toContain("已清除");
    expect(clearGoal).toHaveBeenCalledWith({
      sessionId: "tab-1",
      threadId: "thr-1",
      projectPath: "/repo",
    });
    expect(getCodexThreadGoalSnapshot("tab-1")).toBeNull();
  });

  test("clear 在无目标时给出中性提示", async () => {
    clearGoal.mockImplementation(async () => false);
    expect(await run("/goal clear")).toContain("没有可清除");
  });

  test("尚无线程时 pause/clear 不冷启动 app-server", async () => {
    const session = { id: "tab-1", executionEngine: "codex-rpc" } as never;
    const pause = await executeComposerLocalSlashCommand(
      { kind: "goal", raw: "/goal pause", goal: { action: "pause" } },
      { sessionId: "tab-1", repositoryPath: "/repo", session },
    );
    expect(pause).toContain("尚未设置持久目标");
    const clear = await executeComposerLocalSlashCommand(
      { kind: "goal", raw: "/goal clear", goal: { action: "clear" } },
      { sessionId: "tab-1", repositoryPath: "/repo", session },
    );
    expect(clear).toContain("没有可清除");
    expect(getGoal).not.toHaveBeenCalled();
    expect(clearGoal).not.toHaveBeenCalled();
  });

  test("非法预算直接返回用法错误，不触达 RPC", async () => {
    const result = await run("/goal budget abc");
    expect(result).toContain("无法识别的 token 预算");
    expect(getGoal).not.toHaveBeenCalled();
    expect(setGoal).not.toHaveBeenCalled();
  });

  test("非 Codex 引擎拒绝执行", async () => {
    const result = await executeComposerLocalSlashCommand(
      { kind: "goal", raw: "/goal status", goal: { action: "status" } },
      {
        sessionId: "tab-1",
        repositoryPath: "/repo",
        session: { id: "tab-1", executionEngine: "claude" } as never,
      },
    );
    expect(result).toContain("仅支持 Codex 引擎");
    expect(getGoal).not.toHaveBeenCalled();
  });

  test("会话继承全局 Codex 引擎时允许执行 /goal", async () => {
    const startCodexGoal = mock(async () => {});
    const command = parseComposerLocalSlashCommand("/goal 继承默认引擎", "codex-rpc");
    const result = await executeComposerLocalSlashCommand(command!, {
      sessionId: "tab-1",
      repositoryPath: "/repo",
      session: { id: "tab-1", claudeSessionId: "thr-1", repositoryPath: "/repo" } as never,
      executionEngine: "codex-rpc",
      startCodexGoal,
    });
    expect(result).toBeNull();
    expect(startCodexGoal).toHaveBeenCalledWith("继承默认引擎", "/goal 继承默认引擎");
  });

  test("回合运行中更新 /goal 直接走 setCodexThreadGoal 而不重开回合", async () => {
    const startCodexGoal = mock(async () => {});
    const result = await executeComposerLocalSlashCommand(
      parseComposerLocalSlashCommand("/goal 改为修复测试", "codex-rpc")!,
      {
        sessionId: "tab-1",
        repositoryPath: "/repo",
        session: {
          id: "tab-1",
          claudeSessionId: "thr-1",
          repositoryPath: "/repo",
          executionEngine: "codex-rpc",
          status: "running",
        } as never,
        executionEngine: "codex-rpc",
        startCodexGoal,
      },
    );
    expect(startCodexGoal).not.toHaveBeenCalled();
    expect(setGoal).toHaveBeenLastCalledWith(
      { sessionId: "tab-1", threadId: "thr-1", projectPath: "/repo" },
      { objective: "改为修复测试", status: "active" },
    );
    expect(result).toContain("改为修复测试");
  });

  test("回合运行中执行 /goal resume 直接走 RPC 恢复 active", async () => {
    const startCodexGoal = mock(async () => {});
    const result = await executeComposerLocalSlashCommand(
      parseComposerLocalSlashCommand("/goal resume", "codex-rpc")!,
      {
        sessionId: "tab-1",
        repositoryPath: "/repo",
        session: {
          id: "tab-1",
          claudeSessionId: "thr-1",
          repositoryPath: "/repo",
          executionEngine: "codex-rpc",
          status: "running",
        } as never,
        executionEngine: "codex-rpc",
        startCodexGoal,
      },
    );
    expect(startCodexGoal).not.toHaveBeenCalled();
    expect(setGoal).toHaveBeenLastCalledWith(
      { sessionId: "tab-1", threadId: "thr-1", projectPath: "/repo" },
      { status: "active" },
    );
    expect(result).toContain("已继续 Codex 持久目标");
  });
});

describe("/goal 与普通消息一致的消息呈现", () => {
  test("不再插入同步提示", async () => {
    const { composerLocalSlashPendingMessage } = await import("./composerLocalSlashCommand");
    const command = parseComposerLocalSlashCommand("/goal 完成登录页", "codex-rpc");
    expect(command?.kind).toBe("goal");
    expect(composerLocalSlashPendingMessage(command!)).toBeNull();
  });

  test("开回合的命令不写用户气泡，纯文本命令仍写", async () => {
    const { composerLocalSlashDispatchesTurn } = await import("./composerLocalSlashCommand");
    const set = parseComposerLocalSlashCommand("/goal 完成登录页", "codex-rpc");
    const resume = parseComposerLocalSlashCommand("/goal resume", "codex-rpc");
    const status = parseComposerLocalSlashCommand("/goal status", "codex-rpc");
    const usage = parseComposerLocalSlashCommand("/goal", "codex-rpc");
    expect(composerLocalSlashDispatchesTurn(set!)).toBe(true);
    expect(composerLocalSlashDispatchesTurn(resume!)).toBe(true);
    expect(composerLocalSlashDispatchesTurn(status!)).toBe(false);
    // 参数非法时只回本地用法提示，不会开回合。
    expect(composerLocalSlashDispatchesTurn(usage!)).toBe(false);
  });
});
