import { expect, mock, test } from "bun:test";
import { startClaudeTurnPreparation } from "./claudeTurnPreparation";
import { createClaudeTurnCompleteWaiter } from "../utils/claudeTurnCompleteWaiter";

const metrics = { estimatedTokens: 150_000, ctxPercent: 75 };

test("late estimate after a startup failure does not publish a stale plan", async () => {
  let release!: (value: typeof metrics) => void;
  const onReady = mock(() => {});
  const preparation = startClaudeTurnPreparation({
    estimate: () => new Promise((resolve) => { release = resolve; }),
    isCurrent: () => true,
    onReady,
  });
  preparation.cancel();
  release(metrics);
  expect((await preparation.result).ok).toBe(false);
  await expect(preparation.beforeSpawn()).rejects.toThrow("会话轮次已结束");
  expect(onReady).not.toHaveBeenCalled();
});

test("plan is committed before a fast completion can be observed", async () => {
  let release!: (value: typeof metrics) => void;
  let planned = false;
  const waiter = createClaudeTurnCompleteWaiter();
  const preparation = startClaudeTurnPreparation({
    estimate: () => new Promise((resolve) => { release = resolve; }),
    isCurrent: () => true,
    onReady: () => { planned = true; },
  });
  const spawn = (async () => {
    await preparation.beforeSpawn();
    expect(planned).toBe(true);
    waiter.resolve("tab", 1, true);
  })();
  expect(planned).toBe(false);
  release(metrics);
  await spawn;
  expect(await waiter.wait("tab", 1)).toEqual({ success: true });
  expect(await preparation.result).toEqual({ ok: true, value: metrics });
});

test("a superseded turn cannot publish its estimate", async () => {
  const onReady = mock(() => {});
  const preparation = startClaudeTurnPreparation({
    estimate: async () => metrics,
    isCurrent: () => false,
    onReady,
  });
  await expect(preparation.beforeSpawn()).rejects.toThrow("会话轮次已结束");
  expect(onReady).not.toHaveBeenCalled();
});
