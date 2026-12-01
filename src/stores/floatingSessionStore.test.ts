import { beforeEach, describe, expect, test } from "bun:test";
import {
  closeFloatingSession,
  getFloatingSessionState,
  migrateFloatingSessionId,
  openFloatingSession,
  resetFloatingSessionStoreForTest,
  setFloatingSessionBinding,
  setFloatingSessionMinimized,
  setFloatingSessionPosition,
  setFloatingSessionRect,
  toggleFloatingSession,
} from "./floatingSessionStore";

describe("floatingSessionStore", () => {
  beforeEach(() => {
    resetFloatingSessionStoreForTest();
  });

  test("toggle opens, restores minimized, and closes while preserving session binding", () => {
    expect(getFloatingSessionState().open).toBe(false);

    openFloatingSession({ sessionId: "sess-1", repositoryId: 42 });
    expect(getFloatingSessionState()).toMatchObject({
      open: true,
      minimized: false,
      sessionId: "sess-1",
      repositoryId: 42,
    });

    setFloatingSessionMinimized(true);
    expect(getFloatingSessionState().minimized).toBe(true);

    // toggle while minimized restores instead of closing
    toggleFloatingSession();
    expect(getFloatingSessionState()).toMatchObject({
      open: true,
      minimized: false,
      sessionId: "sess-1",
    });

    // toggle while expanded closes, preserving sessionId
    toggleFloatingSession();
    expect(getFloatingSessionState()).toMatchObject({
      open: false,
      minimized: false,
      sessionId: "sess-1",
      repositoryId: 42,
    });

    // reopening remembers previous session
    toggleFloatingSession();
    expect(getFloatingSessionState()).toMatchObject({
      open: true,
      sessionId: "sess-1",
      repositoryId: 42,
    });

    closeFloatingSession();
    expect(getFloatingSessionState().open).toBe(false);
  });

  test("migrateFloatingSessionId updates bound session id only when matching", () => {
    setFloatingSessionBinding({ sessionId: "tab-temp-1", repositoryId: 7 });
    migrateFloatingSessionId("other-tab", "real-claude-id");
    expect(getFloatingSessionState().sessionId).toBe("tab-temp-1");

    migrateFloatingSessionId("tab-temp-1", "real-claude-id");
    expect(getFloatingSessionState().sessionId).toBe("real-claude-id");
  });

  test("position and rect updates round coordinates cleanly", () => {
    setFloatingSessionPosition({ x: 120.6, y: 88.2 });
    expect(getFloatingSessionState().position).toEqual({ x: 121, y: 88 });

    setFloatingSessionRect({ x: 40.4, y: 50.8, width: 499.9, height: 510.1 });
    expect(getFloatingSessionState().position).toEqual({ x: 40, y: 51 });
    expect(getFloatingSessionState().size).toEqual({ width: 500, height: 510 });
  });
});
