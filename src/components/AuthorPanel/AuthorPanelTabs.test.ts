import { describe, expect, test } from "bun:test";
import { AUTHOR_TAB_GROUPS, AUTHOR_TABS, isAuthorPane } from "./AuthorPanelTabs";

describe("AuthorPanelTabs", () => {
  test("groups configuration center by Hub / Automation / Channel / Artifact / runtime", () => {
    expect(AUTHOR_TAB_GROUPS.map((group) => group.title)).toEqual([
      "能力",
      "自动化",
      "通道",
      "运行",
    ]);
    expect(AUTHOR_TAB_GROUPS.some((group) => group.title === "Claude Code")).toBe(false);
  });

  test("exposes capability and automation pages while preserving direct routes", () => {
    const labels = AUTHOR_TAB_GROUPS.flatMap((group) => group.items.map((item) => `${item.key}:${item.label}`));
    for (const [key, label] of [
      ["mcp", "MCP 工具"], ["skills", "技能"], ["my-extensions", "我的扩展"],
      ["extensions", "扩展市场"], ["hooks", "钩子"], ["claude-plugins", "插件"],
      ["worktree-inbox", "并行与验收"], ["incident-pipeline", "感知修复闭环"], ["workflows", "工作流"],
    ]) {
      expect(labels).toContain(`${key}:${label}`);
      expect(isAuthorPane(key)).toBe(true);
    }
    expect(new Set(AUTHOR_TABS.map((tab) => tab.key)).size).toBe(AUTHOR_TABS.length);
    expect(labels).toContain("agents-explorer:智能体");
    expect(labels).not.toContain("agents:终端");
    expect(labels).not.toContain("artifacts:产物检查台");
    for (const key of ["agents", "auto-approve", "sandbox", "collab-agents", "artifacts", "workspaces"]) {
      expect(isAuthorPane(key)).toBe(true);
    }
  });
});
