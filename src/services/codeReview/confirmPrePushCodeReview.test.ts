import { expect, mock, test } from "bun:test";
import { confirmPrePushCodeReview } from "./confirmPrePushCodeReview";
import type { PrePushCodeReviewDecision } from "./runPrePushCodeReview";
import type { CodeReviewRun } from "../../types/codeReview";

const run: CodeReviewRun = { id: "review", repositoryPath: "/repo/a", scope: "uncommitted", baseRef: null,
  branch: "main", createdAtMs: 1, recommendation: "REQUEST_CHANGES", summary: "crash", findings: [], openQuestions: [] };
const input = { repositoryPath: "/repo/a", hasUncommittedChanges: true };
function harness(decision: PrePushCodeReviewDecision, accept = false) {
  const deps = { evaluatePrePushCodeReview: mock(async () => decision), openCodeReviewDrawer: mock(() => {}),
    message: { error: mock(() => {}) }, confirm: mock((options: { onOk: () => void; onCancel: () => void }) => {
      if (accept) options.onOk(); else options.onCancel();
    }) };
  return { deps, check: () => confirmPrePushCodeReview(input, deps as unknown as NonNullable<Parameters<typeof confirmPrePushCodeReview>[1]>) };
}

test("single-repository push passes its repository to the existing gate", async () => {
  const h = harness({ action: "continue" });
  expect(await h.check()).toBe(true);
  expect(h.deps.evaluatePrePushCodeReview).toHaveBeenCalledWith(input);
  expect(h.deps.confirm).not.toHaveBeenCalled();
});

test("block stops push and opens the matching repository result", async () => {
  const h = harness({ action: "abort", reason: "blocked", run });
  expect(await h.check()).toBe(false);
  expect(h.deps.message.error).toHaveBeenCalledWith("blocked");
  expect(h.deps.openCodeReviewDrawer).toHaveBeenCalledWith(expect.objectContaining({ repositoryPath: "/repo/a", seededRun: run }));
});

test("warning continues only after confirmation", async () => {
  const rejected = harness({ action: "confirm", reason: "warning", run });
  expect(await rejected.check()).toBe(false);
  const accepted = harness({ action: "confirm", reason: "warning", run }, true);
  expect(await accepted.check()).toBe(true);
  expect(accepted.deps.openCodeReviewDrawer).not.toHaveBeenCalled();
});
