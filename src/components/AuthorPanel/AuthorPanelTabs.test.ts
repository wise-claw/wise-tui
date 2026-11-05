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

  test("keeps removed entries out of navigation while preserving direct routes", () => {
    const labels = AUTHOR_TAB_GROUPS.flatMap((group) => group.items.map((item) => `${item.key}:${item.label}`));
    expect(labels).not.toContain("agents:终端");
    expect(labels).not.toContain("workflows:工作流");
    expect(isAuthorPane("agents")).toBe(true);
    expect(isAuthorPane("workflows")).toBe(true);
    for (const [key, label] of [["mcp", "MCP 工具"], ["skills", "技能"], ["my-extensions", "我的扩展"]]) {
      expect(labels).not.toContain(`${key}:${label}`);
      expect(isAuthorPane(key)).toBe(true);
    }
    expect(labels).not.toContain("artifacts:产物检查台");
    for (const [key, label] of [["auto-approve", "自动批准"], ["sandbox", "沙箱"]]) {
      expect(labels).not.toContain(`${key}:${label}`);
      expect(isAuthorPane(key)).toBe(true);
    }
    for (const [key, label] of [["extensions", "扩展市场"], ["hooks", "钩子"], ["claude-plugins", "插件"]]) {
      expect(labels).not.toContain(`${key}:${label}`);
      expect(isAuthorPane(key)).toBe(true);
    }
    expect(labels).toContain("agents-explorer:智能体");
    expect(labels).not.toContain("collab-agents:协作智能体");
    expect(isAuthorPane("collab-agents")).toBe(true);
    expect(isAuthorPane("artifacts")).toBe(true);
    expect(AUTHOR_TABS.some((tab) => tab.key === "workspaces")).toBe(true);
  });
});
