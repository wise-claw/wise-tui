import { describe, expect, test } from "bun:test";
import {
  computeSkydiveWindowHeight,
  skydiveModeShortLabel,
  skydivePhaseLabel,
} from "./SkydiveCompanionPill";

describe("SkydiveCompanionPill helpers", () => {
  test("maps phases and execution modes to concise Chinese labels", () => {
    expect(skydivePhaseLabel("idle")).toBe("Skydive 就绪");
    expect(skydivePhaseLabel("observing")).toBe("正在观察窗口");
    expect(skydivePhaseLabel("acting")).toBe("桌面操控中");
    expect(skydivePhaseLabel("dry_run")).toBe("预演演示中");
    expect(skydivePhaseLabel("awaiting_confirmation")).toBe("等待安全确认");
    expect(skydivePhaseLabel("paused")).toBe("已暂停操控");
    expect(skydivePhaseLabel("emergency_stopped")).toBe("已紧急急停");

    expect(skydiveModeShortLabel("background")).toBe("后台");
    expect(skydiveModeShortLabel("drive")).toBe("协同");
    expect(skydiveModeShortLabel("dry_run")).toBe("预演");
  });

  test("computes bounded companion window heights for all expansion states", () => {
    expect(computeSkydiveWindowHeight(false, false, false)).toBe(64);
    expect(computeSkydiveWindowHeight(false, false, true)).toBe(120);
    expect(computeSkydiveWindowHeight(true, false, false)).toBe(222);
    expect(computeSkydiveWindowHeight(false, true, false)).toBe(380);
    // Combined expansion must never exceed the max window height (480px).
    expect(computeSkydiveWindowHeight(true, true, true)).toBe(480);
  });
});
