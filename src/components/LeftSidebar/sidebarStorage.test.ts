import { beforeEach, describe, expect, test } from "bun:test";
import {
  readLeftBottomTabFromStorage,
  writeLeftBottomTabToStorage,
} from "./sidebarStorage";

function installLocalStorageMock(): void {
  const storage = new Map<string, string>();
  const mock = {
    get length() {
      return storage.size;
    },
    clear: () => storage.clear(),
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    removeItem: (key: string) => {
      storage.delete(key);
    },
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  } as Storage;
  globalThis.localStorage = mock;
  if (typeof globalThis.window !== "undefined") {
    Object.defineProperty(globalThis.window, "localStorage", {
      configurable: true,
      value: mock,
    });
  }
}

describe("sidebarStorage leftBottomTab", () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  test("defaults to repository file tree when unset", () => {
    expect(readLeftBottomTabFromStorage()).toBe("files");
  });

  test("preserves stored git and files selections", () => {
    writeLeftBottomTabToStorage("git");
    expect(readLeftBottomTabFromStorage()).toBe("git");

    writeLeftBottomTabToStorage("files");
    expect(readLeftBottomTabFromStorage()).toBe("files");
  });

  test("falls back to files for invalid stored value", () => {
    localStorage.setItem("wise.leftPanel.bottomTab", "invalid");
    expect(readLeftBottomTabFromStorage()).toBe("files");
  });
});
