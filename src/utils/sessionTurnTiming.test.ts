import { afterEach, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import { beginSessionTurn, resetSessionTurnStoreForTests } from "../stores/sessionTurnStore";
import { formatSessionTurnElapsed, withSessionTurnTiming } from "./sessionTurnTiming";

const session = (status: ClaudeSession["status"] = "idle"): ClaudeSession => ({ id: "tab", status, messages: [] } as unknown as ClaudeSession);
afterEach(resetSessionTurnStoreForTests);

test("发送即从派发时间开始计时，连接和流式更新不重置", () => {
  const idle = session();
  beginSessionTurn("tab", 1000);
  const connecting = withSessionTurnTiming(idle, { ...idle, status: "connecting" }, 1200);
  expect(connecting.turnTiming).toEqual({ startedAt: 1000, completedAt: null });
  const running = { ...connecting, status: "running" as const };
  expect(withSessionTurnTiming(connecting, running, 5000)).toBe(running);
});

test("正常完成、取消和失败均冻结时间，后续更新与切换不会继续累计", () => {
  for (const status of ["idle", "completed", "cancelled", "error"] as const) {
    const running = { ...session("running"), turnTiming: { startedAt: 1000, completedAt: null } };
    const stopped = withSessionTurnTiming(running, { ...running, status }, 61000);
    expect(stopped.turnTiming).toEqual({ startedAt: 1000, completedAt: 61000 });
    expect(withSessionTurnTiming(stopped, stopped, 100000)).toBe(stopped);
    const reloaded = withSessionTurnTiming(stopped, session(status), 200000);
    expect(reloaded.turnTiming).toEqual(stopped.turnTiming);
  }
});

test("下一次发送重置时长，迁移 tab id 保留同轮时间", () => {
  const completed = { ...session("completed"), turnTiming: { startedAt: 1000, completedAt: 2000 } };
  beginSessionTurn("tab", 10000);
  const running = withSessionTurnTiming(completed, { ...completed, status: "running" }, 10100);
  expect(running.turnTiming).toEqual({ startedAt: 10000, completedAt: null });
  const migrated = { ...running, id: "real-session-id" };
  expect(withSessionTurnTiming(undefined, migrated, 15000)).toBe(migrated);
});

test("各会话独立计时，无发送的空闲会话不产生时长", () => {
  const idle = session();
  expect(withSessionTurnTiming(undefined, idle, 1000)).toBe(idle);
  const first = withSessionTurnTiming(idle, session("running"), 2000);
  const second = withSessionTurnTiming(undefined, { ...session("running"), id: "other" }, 5000);
  expect(first.turnTiming?.startedAt).toBe(2000);
  expect(second.turnTiming?.startedAt).toBe(5000);
});

test("时长支持零秒、分钟和小时", () => {
  expect(formatSessionTurnElapsed(0)).toBe("0秒");
  expect(formatSessionTurnElapsed(-1000)).toBe("0秒");
  expect(formatSessionTurnElapsed(59999)).toBe("59秒");
  expect(formatSessionTurnElapsed(61000)).toBe("1分1秒");
  expect(formatSessionTurnElapsed(3600000)).toBe("1小时");
  expect(formatSessionTurnElapsed(3661000)).toBe("1小时1分1秒");
});
