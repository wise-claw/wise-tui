import { describe, expect, test } from "bun:test";
import { paneTerminalWorkspaceId } from "./terminalWorkspace";

describe("paneTerminalWorkspaceId", () => {
  test("keeps pane-N format for primary main window", () => {
    expect(paneTerminalWorkspaceId(0, "main")).toBe("pane-0");
    expect(paneTerminalWorkspaceId(2, "main")).toBe("pane-2");
    expect(paneTerminalWorkspaceId(-1, "main")).toBe("pane-0");
    expect(paneTerminalWorkspaceId(0, null)).toBe("pane-0");
  });

  test("namespaces auxiliary main workspace windows independently", () => {
    expect(paneTerminalWorkspaceId(0, "main-dock-1700000-1")).toBe("main-dock-1700000-1::pane-0");
    expect(paneTerminalWorkspaceId(1, "main-dock-1700000-2")).toBe("main-dock-1700000-2::pane-1");
    expect(paneTerminalWorkspaceId(0, "main-dock-1700000-1")).not.toBe(
      paneTerminalWorkspaceId(0, "main"),
    );
  });
});
