import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  isAuxMainWorkspaceWindow,
  readWindowScopedUiStorage,
  writeWindowScopedUiStorage,
} from "./windowScopedStorage";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

describe("windowScopedStorage", () => {
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  let local: Storage;
  let session: Storage;

  beforeEach(() => {
    local = createMemoryStorage();
    session = createMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: session, configurable: true });
  });

  afterEach(() => {
    if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (prevSession) Object.defineProperty(globalThis, "sessionStorage", prevSession);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });

  test("distinguishes primary and auxiliary workspace windows", () => {
    expect(isAuxMainWorkspaceWindow("main")).toBe(false);
    expect(isAuxMainWorkspaceWindow(null)).toBe(false);
    expect(isAuxMainWorkspaceWindow("hud")).toBe(false);
    expect(isAuxMainWorkspaceWindow("main-dock-123-1")).toBe(true);
  });

  test("primary window reads and writes localStorage directly", () => {
    writeWindowScopedUiStorage("wise.leftPanel.bottomTab", "git", "main");
    expect(local.getItem("wise.leftPanel.bottomTab")).toBe("git");
    expect(session.getItem("wise.leftPanel.bottomTab")).toBeNull();
    expect(readWindowScopedUiStorage("wise.leftPanel.bottomTab", "main")).toBe("git");
  });

  test("auxiliary window falls back to localStorage default but writes only to sessionStorage", () => {
    local.setItem("wise.leftPanel.bottomTab", "files");
    expect(readWindowScopedUiStorage("wise.leftPanel.bottomTab", "main-dock-1")).toBe("files");

    writeWindowScopedUiStorage("wise.leftPanel.bottomTab", "git", "main-dock-1");
    expect(session.getItem("wise.leftPanel.bottomTab")).toBe("git");
    expect(local.getItem("wise.leftPanel.bottomTab")).toBe("files");
    expect(readWindowScopedUiStorage("wise.leftPanel.bottomTab", "main-dock-1")).toBe("git");
    expect(readWindowScopedUiStorage("wise.leftPanel.bottomTab", "main")).toBe("files");
  });
});
