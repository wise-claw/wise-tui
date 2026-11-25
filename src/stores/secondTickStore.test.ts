import { afterEach, describe, expect, it } from "bun:test";
import {
  getSecondTickNow,
  isSecondTickTimerActiveForTests,
  resetSecondTickStoreForTests,
  subscribeSecondTick,
} from "./secondTickStore";

describe("secondTickStore", () => {
  afterEach(() => {
    resetSecondTickStoreForTests();
  });

  it("shares one active timer across subscribers and stops when the last unsubscribes", () => {
    expect(isSecondTickTimerActiveForTests()).toBe(false);

    const unsubA = subscribeSecondTick(() => {});
    expect(isSecondTickTimerActiveForTests()).toBe(true);
    expect(getSecondTickNow()).toBeGreaterThan(0);

    const unsubB = subscribeSecondTick(() => {});
    expect(isSecondTickTimerActiveForTests()).toBe(true);

    unsubA();
    expect(isSecondTickTimerActiveForTests()).toBe(true);

    unsubB();
    expect(isSecondTickTimerActiveForTests()).toBe(false);
  });
});
