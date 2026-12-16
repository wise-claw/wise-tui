import { afterEach, describe, expect, test } from "bun:test";
import {
  clearCodexThreadGoalStoreForTests,
  getCodexThreadGoalSnapshot,
  hasHydratedCodexGoal,
  markCodexGoalHydrated,
  pruneCodexThreadGoalSessions,
  setCodexThreadGoalSnapshot,
  subscribeCodexThreadGoal,
} from "./codexThreadGoalStore";
import {
  clearCodexGoalIntentForTests,
  clearCodexGoalIntent,
  peekCodexGoalIntent,
  setCodexGoalIntent,
  takeCodexGoalIntent,
} from "./codexGoalIntentStore";
import type { CodexThreadGoal } from "../services/codexRpc";
import {
  codexGoalStatusLabel,
  formatCodexGoalDuration,
  formatCodexGoalTokens,
} from "../utils/codexThreadGoal";

function goal(overrides: Partial<CodexThreadGoal> = {}): CodexThreadGoal {
  return {
    threadId: "thr-1",
    objective: "完成登录页",
    status: "active",
    tokenBudget: 50_000,
    tokensUsed: 120,
    timeUsedSeconds: 65,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

afterEach(() => {
  clearCodexThreadGoalStoreForTests();
  clearCodexGoalIntentForTests();
});

describe("codexThreadGoalStore", () => {
  test("按 tab 记忆目标快照，清除后返回 null", () => {
    expect(getCodexThreadGoalSnapshot("tab-a")).toBeNull();
    setCodexThreadGoalSnapshot("tab-a", goal());
    expect(getCodexThreadGoalSnapshot("tab-a")?.objective).toBe("完成登录页");
    expect(getCodexThreadGoalSnapshot("tab-b")).toBeNull();
    setCodexThreadGoalSnapshot("tab-a", null);
    expect(getCodexThreadGoalSnapshot("tab-a")).toBeNull();
  });

  test("相同快照不重复通知，计量变化会通知", () => {
    let n = 0;
    const unsub = subscribeCodexThreadGoal(() => {
      n += 1;
    });
    setCodexThreadGoalSnapshot("tab-a", goal());
    setCodexThreadGoalSnapshot("tab-a", goal());
    expect(n).toBe(1);
    setCodexThreadGoalSnapshot("tab-a", goal({ tokensUsed: 900 }));
    expect(n).toBe(2);
    unsub();
  });

  test("未设置目标的线程标记也随标签替换和关闭释放", () => {
    markCodexGoalHydrated("a", "first");
    markCodexGoalHydrated("a", "second");
    markCodexGoalHydrated("b", "other");
    pruneCodexThreadGoalSessions(new Set(["a"]));
    expect(hasHydratedCodexGoal("a", "first")).toBe(false);
    expect(hasHydratedCodexGoal("a", "second")).toBe(true);
    expect(hasHydratedCodexGoal("b", "other")).toBe(false);
  });

  test("prune 只保留存活标签", () => {
    setCodexThreadGoalSnapshot("tab-a", goal());
    setCodexThreadGoalSnapshot("tab-b", goal());
    expect(pruneCodexThreadGoalSessions(new Set(["tab-a"]))).toBe(true);
    expect(getCodexThreadGoalSnapshot("tab-a")).not.toBeNull();
    expect(getCodexThreadGoalSnapshot("tab-b")).toBeNull();
    expect(pruneCodexThreadGoalSessions(new Set(["tab-a"]))).toBe(false);
  });
});

describe("codexGoalIntentStore", () => {
  test("意图只生效一次", () => {
    setCodexGoalIntent("tab-a", { objective: "完成登录页", tokenBudget: 5000 });
    expect(peekCodexGoalIntent("tab-a")).toEqual({ objective: "完成登录页", tokenBudget: 5000 });
    expect(takeCodexGoalIntent("tab-a")).toEqual({ objective: "完成登录页", tokenBudget: 5000 });
    expect(takeCodexGoalIntent("tab-a")).toBeNull();
  });

  test("派发失败可丢弃意图，避免污染下一次普通消息", () => {
    setCodexGoalIntent("tab-a", { objective: "完成登录页" });
    clearCodexGoalIntent("tab-a");
    expect(peekCodexGoalIntent("tab-a")).toBeNull();
  });

  test("空目标不写入", () => {
    setCodexGoalIntent("tab-a", { objective: "   " });
    expect(takeCodexGoalIntent("tab-a")).toBeNull();
  });
});

describe("codexThreadGoal 展示格式", () => {
  test("状态中文标签", () => {
    expect(codexGoalStatusLabel("active")).toBe("进行中");
    expect(codexGoalStatusLabel("budgetLimited")).toBe("预算受限");
    expect(codexGoalStatusLabel("complete")).toBe("已完成");
  });

  test("token 用量含预算百分比，无预算时标注不限", () => {
    expect(formatCodexGoalTokens(goal())).toBe("120 / 50,000 tokens（0%）");
    expect(formatCodexGoalTokens(goal({ tokenBudget: null }))).toBe("120 tokens（预算不限）");
  });

  test("用时按秒/分/小时格式化", () => {
    expect(formatCodexGoalDuration(45)).toBe("45 秒");
    expect(formatCodexGoalDuration(65)).toBe("1 分 5 秒");
    expect(formatCodexGoalDuration(3725)).toBe("1 小时 2 分");
  });
});
