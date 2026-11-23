import { describe, expect, test } from "bun:test";
import { buildWiseAuthorLink, buildWiseWorkbenchLink, parseWiseUiHref } from "./wiseUiNavigation";

describe("wiseUiNavigation", () => {
  test("builds and parses author plugin hub links", () => {
    const href = buildWiseAuthorLink("claude-plugins", { tab: "installed" });
    expect(href).toBe("wise://author/claude-plugins?tab=installed");
    expect(parseWiseUiHref(href)).toEqual({
      kind: "author",
      pane: "claude-plugins",
      query: { tab: "installed" },
    });
  });

  test("rejects unknown author panes", () => {
    expect(parseWiseUiHref("wise://author/not-a-pane")).toBeNull();
  });

  test("builds and parses workbench deep links across all Wise workbenches", () => {
    const wfHref = buildWiseWorkbenchLink("workflows", { tab: "workflows", workflowId: "wf-123" });
    expect(wfHref).toBe("wise://workbench/workflows?tab=workflows&workflowId=wf-123");
    expect(parseWiseUiHref(wfHref)).toEqual({
      kind: "workbench",
      workbench: "workflows",
      tab: "workflows",
      workflowId: "wf-123",
      query: { tab: "workflows", workflowId: "wf-123" },
    });

    const schedHref = buildWiseWorkbenchLink("scheduled-tasks", {
      tab: "directory",
      workflowId: "wf-123",
      action: "create-workflow-schedule",
    });
    expect(parseWiseUiHref(schedHref)).toEqual({
      kind: "workbench",
      workbench: "scheduled-tasks",
      tab: "directory",
      workflowId: "wf-123",
      action: "create-workflow-schedule",
      query: {
        tab: "directory",
        workflowId: "wf-123",
        action: "create-workflow-schedule",
      },
    });

    const botHref = buildWiseWorkbenchLink("bot", {
      agentId: "bot-alpha",
      tab: "channels",
      action: "dispatch-bg-task",
    });
    expect(botHref).toBe("wise://workbench/bot?tab=channels&agentId=bot-alpha&action=dispatch-bg-task");
    expect(parseWiseUiHref(botHref)).toEqual({
      kind: "workbench",
      workbench: "bot",
      tab: "channels",
      agentId: "bot-alpha",
      action: "dispatch-bg-task",
      query: {
        tab: "channels",
        agentId: "bot-alpha",
        action: "dispatch-bg-task",
      },
    });

    expect(parseWiseUiHref("wise://workbench/unknown-view")).toBeNull();
  });
});
