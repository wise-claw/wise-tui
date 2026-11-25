import { describe, expect, test } from "bun:test";
import type { AssistantEntry } from "../../types/assistant";
import type { DetectedAgent } from "../../types/detectedAgent";
import {
  buildQuickActionTargetSummary,
  buildUniqueQuickActionName,
  filterQuickActions,
  normalizeExternalUrlInput,
  pickPreferredDefaultEngineId,
  QUICK_ACTION_PRESETS,
} from "./quickActionPresets";

function makeAssistant(patch: Partial<AssistantEntry>): AssistantEntry {
  return {
    id: "custom:1",
    source: "custom",
    name: "测试快捷操作",
    description: "",
    avatarColor: null,
    engineId: "claude",
    model: null,
    systemPrompt: "",
    createdAt: "",
    updatedAt: "",
    ...patch,
  };
}

function makeAgent(patch: Partial<DetectedAgent>): DetectedAgent {
  return {
    id: "claude",
    name: "Claude",
    backend: "claude",
    kind: "claude",
    available: true,
    command: "claude",
    binaryPath: "/usr/local/bin/claude",
    detectedAt: "2026-11-23T00:00:00Z",
    ...patch,
  };
}

describe("quickActionPresets helpers", () => {
  test("starter presets have unique keys, names and complete runnable payloads", () => {
    const keys = new Set(QUICK_ACTION_PRESETS.map((p) => p.key));
    const names = new Set(QUICK_ACTION_PRESETS.map((p) => p.name));
    expect(keys.size).toBe(QUICK_ACTION_PRESETS.length);
    expect(names.size).toBe(QUICK_ACTION_PRESETS.length);

    const starters = QUICK_ACTION_PRESETS.filter((p) => p.starter);
    expect(starters.length).toBeGreaterThanOrEqual(4);
    for (const preset of starters) {
      expect(preset.needsCustomization).not.toBe(true);
      if (preset.entryKind === "run_script") {
        expect(preset.entryScript?.trim()).toBeTruthy();
      }
    }
  });

  test("pickPreferredDefaultEngineId prefers available builtin engines over hardcoded claude", () => {
    expect(pickPreferredDefaultEngineId([])).toBe("claude");
    expect(
      pickPreferredDefaultEngineId([
        makeAgent({ id: "claude", backend: "claude", kind: "claude", available: false }),
        makeAgent({ id: "codex", backend: "codex", kind: "codex", command: "codex", available: true }),
      ]),
    ).toBe("codex-rpc");
    expect(
      pickPreferredDefaultEngineId([
        makeAgent({ id: "custom:foo", backend: "custom", kind: "custom", command: "foo", available: true }),
        makeAgent({ id: "opencode", backend: "opencode", kind: "opencode", command: "opencode", available: true }),
      ]),
    ).toBe("opencode");
  });

  test("buildUniqueQuickActionName avoids collisions cleanly", () => {
    expect(buildUniqueQuickActionName("代码变更审查", [])).toBe("代码变更审查");
    expect(buildUniqueQuickActionName("代码变更审查", ["代码变更审查"])).toBe("代码变更审查 2");
    expect(
      buildUniqueQuickActionName("代码变更审查", ["代码变更审查", "代码变更审查 (副本)"], {
        suffix: "副本",
      }),
    ).toBe("代码变更审查 (副本 2)");
  });

  test("normalizeExternalUrlInput adds scheme for bare domains and localhost", () => {
    expect(normalizeExternalUrlInput("github.com/org/repo")).toBe("https://github.com/org/repo");
    expect(normalizeExternalUrlInput("localhost:3000/docs")).toBe("http://localhost:3000/docs");
    expect(normalizeExternalUrlInput("https://example.com/a")).toBe("https://example.com/a");
    expect(normalizeExternalUrlInput("not a url")).toBe("not a url");
    expect(normalizeExternalUrlInput("   ")).toBe("");
  });

  test("filterQuickActions filters by entry kind and keyword across fields", () => {
    const items = [
      makeAssistant({
        id: "custom:1",
        name: "代码变更审查",
        description: "查看 diff",
        entryKind: "dispatch_direct",
        systemPrompt: "请审查 git diff",
      }),
      makeAssistant({
        id: "custom:2",
        name: "运行测试",
        entryKind: "run_script",
        entryScript: "bun test",
      }),
      makeAssistant({
        id: "custom:3",
        name: "文档入口",
        entryKind: "open_link",
        entryUrl: "https://docs.wise.dev/guide",
      }),
    ];

    expect(filterQuickActions(items, { entryKind: "run_script" }).map((i) => i.id)).toEqual(["custom:2"]);
    expect(filterQuickActions(items, { keyword: "docs.wise" }).map((i) => i.id)).toEqual(["custom:3"]);
    expect(filterQuickActions(items, { keyword: "bun", entryKind: "run_script" }).map((i) => i.id)).toEqual([
      "custom:2",
    ]);
    expect(filterQuickActions(items, { keyword: "bun", entryKind: "open_link" })).toEqual([]);
  });

  test("buildQuickActionTargetSummary avoids showing claude for script, link and workflow entries", () => {
    expect(
      buildQuickActionTargetSummary(
        makeAssistant({ entryKind: "open_link", entryUrl: "https://github.com/wise/tui/pulls" }),
      ),
    ).toBe("github.com/wise/tui/pulls");

    expect(
      buildQuickActionTargetSummary(
        makeAssistant({ entryKind: "run_script", entryScript: "# comment\nbun test --watch" }),
      ),
    ).toBe("$ bun test --watch");

    expect(
      buildQuickActionTargetSummary(
        makeAssistant({ entryKind: "run_script", entryScriptFilePath: "scripts/release.sh" }),
      ),
    ).toBe("./scripts/release.sh");

    expect(
      buildQuickActionTargetSummary(
        makeAssistant({ entryKind: "run_workflow", entryWorkflowId: "wf-1" }),
        new Map([["wf-1", "发布流水线"]]),
      ),
    ).toBe("工作流 · 发布流水线");

    expect(
      buildQuickActionTargetSummary(makeAssistant({ entryKind: "run_workflow", entryWorkflowId: null })),
    ).toBe("独立后台 Worker");

    expect(
      buildQuickActionTargetSummary(
        makeAssistant({ entryKind: "dispatch_direct", engineId: "claude", model: "claude-sonnet-4-6" }),
      ),
    ).toBe("claude · claude-sonnet-4-6");
  });
});
