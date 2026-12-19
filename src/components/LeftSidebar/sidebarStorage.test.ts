import { beforeEach, describe, expect, test } from "bun:test";
import {
  readLeftBottomTabFromStorage,
  readLeftFilesExplorerCollapsedFromStorage,
  writeLeftBottomTabToStorage,
  writeLeftFilesExplorerCollapsedToStorage,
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

describe("sidebarStorage leftFilesExplorerCollapsed", () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  test("defaults to collapsed (hidden) when unset or only legacy key exists", () => {
    expect(readLeftFilesExplorerCollapsedFromStorage()).toBe(true);
    localStorage.setItem("wise.leftPanel.filesExplorerCollapsed", "0");
    expect(readLeftFilesExplorerCollapsedFromStorage()).toBe(true);
  });

  test("persists explicit expanded and collapsed states", () => {
    writeLeftFilesExplorerCollapsedToStorage(false);
    expect(readLeftFilesExplorerCollapsedFromStorage()).toBe(false);

    writeLeftFilesExplorerCollapsedToStorage(true);
    expect(readLeftFilesExplorerCollapsedFromStorage()).toBe(true);
  });
});
