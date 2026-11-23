import { afterEach, describe, expect, test } from "bun:test";
import { setWiseHudModeActive } from "../stores/wiseHudModeStore";
import {
  isWiseAppFocused,
  isWiseWindowFocusedAsync,
  shouldAcceptBackgroundClaudeStream,
} from "./isWiseAppFocused";

describe("isWiseAppFocused", () => {
  afterEach(() => {
    setWiseHudModeActive(false);
    if (typeof document !== "undefined") {
      document.body.removeAttribute("tabindex");
    }
  });

  test("returns true when document has focus", () => {
    if (typeof document === "undefined") return;
    document.body.setAttribute("tabindex", "-1");
    document.body.focus();
    expect(isWiseAppFocused()).toBe(true);
  });

  test("accepts background Claude stream while HUD mode is active", () => {
    setWiseHudModeActive(true);
    expect(shouldAcceptBackgroundClaudeStream()).toBe(true);
  });

  test("falls back to native window focus when child webview holds document focus", async () => {
    if (typeof document === "undefined") return;
    const origHasFocus = document.hasFocus;
    document.hasFocus = () => false;
    try {
      expect(await isWiseWindowFocusedAsync(async () => true)).toBe(true);
      expect(await isWiseWindowFocusedAsync(async () => false)).toBe(false);
      expect(
        await isWiseWindowFocusedAsync(async () => {
          throw new Error("no ipc");
        }),
      ).toBe(false);
    } finally {
      document.hasFocus = origHasFocus;
    }
  });
});
