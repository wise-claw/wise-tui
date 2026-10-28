import { expect, test } from "bun:test";
import { getCollabSessionBinding, getCollabSessionSpawnExtras, migrateCollabSessionBindings, registerCollabSessionBinding, releaseCollabSessionBinding, resolveCollabSessionId } from "./collabSessionSpawnStore";

test("temporary → native session migration preserves identity and can be released through an old id", () => {
  registerCollabSessionBinding("group-tmp-1", { kind: "attempt", attemptId: "a", taskId: "t", requirementId: "r", fencingToken: 3, extras: { appendSystemPrompt: "独立群成员身份", strictMcpConfig: true } });
  migrateCollabSessionBindings("group-tmp-1", "group-native-1");
  migrateCollabSessionBindings("group-native-1", "group-native-final");
  expect(resolveCollabSessionId("group-tmp-1")).toBe("group-native-final");
  expect(getCollabSessionSpawnExtras("group-native-final")?.appendSystemPrompt).toBe("独立群成员身份");
  expect(getCollabSessionBinding("group-tmp-1")?.kind).toBe("attempt");
  releaseCollabSessionBinding("group-tmp-1");
  expect(getCollabSessionBinding("group-native-final")).toBeNull();
});
