import { expect, test } from "bun:test";
import {
  getCollabSessionBinding,
  getCollabSessionSpawnExtras,
  migrateCollabSessionBindings,
  pruneCollabSessionSpawnStore,
  registerCollabSessionBinding,
  releaseCollabSessionBinding,
  resolveCollabSessionId,
} from "./collabSessionSpawnStore";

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

test("pruneCollabSessionSpawnStore drops stale bindings and aliases while preserving live ones", () => {
  registerCollabSessionBinding("live-1", {
    kind: "discussion",
    agentId: "a1",
    originSessionId: "origin-1",
    extras: {},
  });
  registerCollabSessionBinding("dead-tmp", {
    kind: "discussion",
    agentId: "a2",
    originSessionId: "origin-2",
    extras: {},
  });
  migrateCollabSessionBindings("dead-tmp", "dead-final");
  expect(pruneCollabSessionSpawnStore(new Set(["live-1"]))).toBe(true);
  expect(getCollabSessionBinding("live-1")?.kind).toBe("discussion");
  expect(getCollabSessionBinding("dead-final")).toBeNull();
  expect(resolveCollabSessionId("dead-tmp")).toBe("dead-tmp");
});
