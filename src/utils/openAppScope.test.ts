import { describe, expect, test } from "bun:test";
import {
  buildEditorContextMenuItems,
  buildOpenAppConfigureMenuChildren,
  getIdeOpenAppTargets,
  GLOBAL_OPEN_APP_MENU_KEY_PREFIX,
  OPEN_APP_MENU_KEY_DEFAULT,
  parseGlobalOpenAppMenuKey,
  parseOpenAppConfigureMenuKey,
  repositoryEditorOpenMenuLabel,
  resolveEffectiveOpenAppId,
} from "./openAppScope";
import type { OpenAppTarget } from "../types";

const SAMPLE_TARGETS: OpenAppTarget[] = [
  { id: "vscode", label: "VS Code", kind: "app", appName: "Visual Studio Code", args: [] },
  { id: "cursor", label: "Cursor", kind: "app", appName: "Cursor", args: [] },
  { id: "finder", label: "Finder", kind: "finder", args: [] },
  { id: "terminal", label: "Terminal", kind: "command", command: "gnome-terminal", args: [] },
  { id: "ghostty", label: "Ghostty", kind: "command", command: "ghostty", args: [] },
  { id: "intellij", label: "IntelliJ IDEA", kind: "app", appName: "IntelliJ IDEA", args: [] },
];

describe("openAppScope", () => {
  test("resolveEffectiveOpenAppId prefers scoped override", () => {
    expect(resolveEffectiveOpenAppId("cursor")).toBe("cursor");
    expect(resolveEffectiveOpenAppId(null)).toBeTruthy();
  });

  test("repositoryEditorOpenMenuLabel reflects scoped target", () => {
    expect(repositoryEditorOpenMenuLabel("intellij")).toBe("在 IntelliJ IDEA 中打开");
  });

  test("parseOpenAppConfigureMenuKey handles default and scoped ids", () => {
    expect(parseOpenAppConfigureMenuKey(OPEN_APP_MENU_KEY_DEFAULT)).toBeNull();
    expect(parseOpenAppConfigureMenuKey("open-app-cursor")).toBe("cursor");
    expect(parseOpenAppConfigureMenuKey("editor")).toBeUndefined();
    expect(parseOpenAppConfigureMenuKey(`${GLOBAL_OPEN_APP_MENU_KEY_PREFIX}cursor`)).toBeUndefined();
  });

  test("parseGlobalOpenAppMenuKey parses global default keys without colliding with scoped keys", () => {
    expect(parseGlobalOpenAppMenuKey(`${GLOBAL_OPEN_APP_MENU_KEY_PREFIX}cursor`)).toBe("cursor");
    expect(parseGlobalOpenAppMenuKey("open-app-cursor")).toBeUndefined();
    expect(parseGlobalOpenAppMenuKey(OPEN_APP_MENU_KEY_DEFAULT)).toBeUndefined();
  });

  test("getIdeOpenAppTargets excludes finder and terminals", () => {
    expect(getIdeOpenAppTargets(SAMPLE_TARGETS).map((item) => item.id)).toEqual([
      "vscode",
      "cursor",
      "intellij",
    ]);
  });

  test("buildOpenAppConfigureMenuChildren includes follow-global option", () => {
    const children = buildOpenAppConfigureMenuChildren("cursor");
    expect(children[0]?.key).toBe(OPEN_APP_MENU_KEY_DEFAULT);
    expect(children.some((item) => item.label.includes("Cursor"))).toBe(true);
  });

  test("buildEditorContextMenuItems builds follow-global, IDE list, and global default submenu", () => {
    const items = buildEditorContextMenuItems("cursor", { openTargets: SAMPLE_TARGETS });
    const keys = items
      .filter((item): item is NonNullable<typeof item> & { key: string } => Boolean(item && "key" in item))
      .map((item) => item.key);
    expect(keys).toEqual([
      OPEN_APP_MENU_KEY_DEFAULT,
      "open-app-vscode",
      "open-app-cursor",
      "open-app-intellij",
      "global-open-app-submenu",
    ]);

    const cursorItem = items.find((item) => item && "key" in item && item.key === "open-app-cursor");
    expect(cursorItem && "label" in cursorItem ? cursorItem.label : "").toBe("✓ Cursor");

    const globalSubmenu = items.find((item) => item && "key" in item && item.key === "global-open-app-submenu");
    const globalChildren =
      globalSubmenu && "children" in globalSubmenu && Array.isArray(globalSubmenu.children)
        ? globalSubmenu.children
        : [];
    expect(globalChildren.map((child) => (child && "key" in child ? child.key : ""))).toEqual([
      "global-open-app-vscode",
      "global-open-app-cursor",
      "global-open-app-intellij",
    ]);
  });

  test("buildEditorContextMenuItems marks follow-global when no scoped override is set", () => {
    const items = buildEditorContextMenuItems(null, {
      openTargets: SAMPLE_TARGETS,
      includeGlobalDefault: false,
    });
    const first = items[0];
    expect(first && "label" in first ? String(first.label) : "").toStartWith("✓ 跟随全局默认");
    expect(items.some((item) => item && "key" in item && item.key === "global-open-app-submenu")).toBe(false);
  });
});
