import { expect, test } from "bun:test";
import { scheduledTaskSessionOptions } from "./scheduledTaskRuntime";

test("older tasks retain the default environment and model", () => {
  expect(scheduledTaskSessionOptions({})).toEqual({ skipActivate: true, connectionKind: "streaming" });
});
test("scheduled sessions receive their saved environment and trimmed model", () => {
  expect(scheduledTaskSessionOptions({ executionEngine: "codex-rpc", model: "  gpt-6  " })).toEqual({
    skipActivate: true, connectionKind: "streaming", initialExecutionEngine: "codex-rpc", initialModel: "gpt-6",
  });
});
test("an empty model uses the selected environment default", () => {
  expect(scheduledTaskSessionOptions({ executionEngine: "claude", model: " " })).toEqual({
    skipActivate: true, connectionKind: "streaming", initialExecutionEngine: "claude",
  });
});
test("workflow dispatch does not override node environments or models", () => {
  expect(scheduledTaskSessionOptions({ workflowId: "workflow", executionEngine: "cursor", model: "custom" })).toEqual({
    skipActivate: true, connectionKind: "streaming",
  });
});
