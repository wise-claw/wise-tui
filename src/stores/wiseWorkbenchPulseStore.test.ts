import { beforeEach, describe, expect, test } from "bun:test";
import {
  getWiseWorkbenchPulse,
  resetWiseWorkbenchPulse,
  subscribeWiseWorkbenchPulse,
  updateWiseWorkbenchPulse,
} from "./wiseWorkbenchPulseStore";

describe("wiseWorkbenchPulseStore", () => {
  beforeEach(() => {
    resetWiseWorkbenchPulse();
  });

  test("merges partial updates and notifies subscribers only when values change", () => {
    let calls = 0;
    const unsubscribe = subscribeWiseWorkbenchPulse(() => {
      calls += 1;
    });

    updateWiseWorkbenchPulse({ runningWorkflowCount: 2, worktreeReadyForReviewCount: 3 });
    expect(getWiseWorkbenchPulse().runningWorkflowCount).toBe(2);
    expect(getWiseWorkbenchPulse().worktreeReadyForReviewCount).toBe(3);
    expect(calls).toBe(1);

    // No-op update with identical values should not notify.
    updateWiseWorkbenchPulse({ runningWorkflowCount: 2 });
    expect(calls).toBe(1);

    updateWiseWorkbenchPulse({ connectedGatewayCount: 1, webhookBridgeReady: true });
    expect(getWiseWorkbenchPulse().connectedGatewayCount).toBe(1);
    expect(getWiseWorkbenchPulse().webhookBridgeReady).toBe(true);
    expect(getWiseWorkbenchPulse().runningWorkflowCount).toBe(2);
    expect(calls).toBe(2);

    unsubscribe();
  });
});
