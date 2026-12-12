import { describe, expect, test } from "vitest";
import {
  extractAntigravityPermissionMode,
  extractAntigravitySandbox,
  resolveEffectiveAntigravityPermissionMode,
  resolveEffectiveAntigravitySandbox,
  serializeAntigravityDefaultSettings,
  setAntigravityPermissionModeInSettings,
  setAntigravitySandboxInSettings,
} from "./antigravityDefaultSettings";

describe("antigravityDefaultSettings", () => {
  test("空串或非法 JSON 回退默认 full 且沙箱关闭", () => {
    expect(extractAntigravityPermissionMode("")).toBeNull();
    expect(resolveEffectiveAntigravityPermissionMode("")).toBe("full");
    expect(resolveEffectiveAntigravitySandbox("")).toBe(false);

    expect(extractAntigravityPermissionMode("invalid")).toBeNull();
    expect(resolveEffectiveAntigravityPermissionMode('{"permissionMode":"bad"}')).toBe("full");
  });

  test("auto 模式默认开启终端沙箱", () => {
    const raw = serializeAntigravityDefaultSettings("auto", null);
    expect(extractAntigravityPermissionMode(raw)).toBe("auto");
    expect(extractAntigravitySandbox(raw)).toBeNull();
    expect(resolveEffectiveAntigravitySandbox(raw)).toBe(true);
  });

  test("切换模式与沙箱开关可正确持久化并往返解析", () => {
    const autoText = setAntigravityPermissionModeInSettings("", "auto");
    expect(resolveEffectiveAntigravityPermissionMode(autoText)).toBe("auto");
    expect(resolveEffectiveAntigravitySandbox(autoText)).toBe(true);

    const planNoSandbox = setAntigravitySandboxInSettings(
      setAntigravityPermissionModeInSettings(autoText, "plan"),
      false,
    );
    expect(resolveEffectiveAntigravityPermissionMode(planNoSandbox)).toBe("plan");
    expect(resolveEffectiveAntigravitySandbox(planNoSandbox)).toBe(false);

    const fullWithSandbox = setAntigravitySandboxInSettings("", true);
    expect(resolveEffectiveAntigravityPermissionMode(fullWithSandbox)).toBe("full");
    expect(resolveEffectiveAntigravitySandbox(fullWithSandbox)).toBe(true);
  });
});
