import { expect, mock, test } from "bun:test";
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useRepositoryShortcutSettings } from "../components/DefaultConfigPanel/useRepositoryShortcutSettings";
import { GLOBAL_REPOSITORY_ACTION_SHORTCUT_EVENT } from "../services/wiseDefaultConfigStore";
import type { Repository } from "../types";
import { beginKeyShortcutCapture, endKeyShortcutCapture } from "../utils/keyShortcutCaptureLock";
import { resetRepositoryActionShortcutDedupeForTests, useRepositoryActionShortcuts } from "./useRepositoryActionShortcuts";

test("directory binding tracks selection, pauses during capture and handles native and local events once", async () => {
  const dom = new Window();
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom, document: dom.document, CustomEvent: dom.CustomEvent, isTauri: true, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const settings = new Map<string, string>();
  const bindings: string[] = [];
  mockIPC((command, payload) => {
    const args = payload as { key: string; value: string; bindings: { directoryShortcut: string } };
    if (command === "get_app_setting") return settings.get(args.key) ?? null;
    if (command === "set_app_setting") settings.set(args.key, args.value);
    if (command === "cmd_register_repository_action_shortcuts") bindings.push(args.bindings.directoryShortcut);
  }, { shouldMockEvents: true });

  const repositories = [{ id: 1, path: "/one" }, { id: 2, path: "/two" }] as Repository[];
  const open = mock(() => {});
  const editor = mock(() => {});
  let change!: (chord: string) => Promise<void>;
  function Probe({ id }: { id: number | null }) {
    useRepositoryActionShortcuts({
      activeRepositoryId: id, repositories, onOpenInFinder: open, openRepositoryInPreferredEditor: editor,
    });
    const row = useRepositoryShortcutSettings().find((item) => item.kind === "directory")!;
    change = row.onChange;
    return <span>{row.value}</span>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = () => dom.dispatchEvent(new dom.KeyboardEvent("keydown", { code: "KeyD", key: "d", altKey: true }));
  const nativePress = () => emit(GLOBAL_REPOSITORY_ACTION_SHORTCUT_EVENT, { action: "directory" });
  resetRepositoryActionShortcutDedupeForTests();
  try {
    await act(async () => root.render(<Probe id={null} />));
    await act(async () => change("Alt+KeyD"));
    expect(container.textContent).toBe("Alt+KeyD");
    expect(bindings.at(-1)).toBe("Alt+KeyD");
    press();
    expect(open).not.toHaveBeenCalled();
    await act(async () => root.render(<Probe id={2} />));
    await act(async () => beginKeyShortcutCapture());
    try {
      expect(bindings.at(-1)).toBe("");
      await nativePress();
      press();
      expect(open).not.toHaveBeenCalled();
    } finally {
      await act(async () => endKeyShortcutCapture());
    }
    expect(bindings.at(-1)).toBe("Alt+KeyD");
    await nativePress();
    expect(open).toHaveBeenCalledWith(repositories[1]);
    press();
    expect(open).toHaveBeenCalledTimes(1);
    resetRepositoryActionShortcutDedupeForTests();
    await act(async () => root.render(<Probe id={1} />));
    press();
    expect(open).toHaveBeenLastCalledWith(repositories[0]);
    await act(async () => change(""));
    expect(bindings.at(-1)).toBe("");
    resetRepositoryActionShortcutDedupeForTests();
    press();
    expect(open).toHaveBeenCalledTimes(2);
    expect(editor).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    resetRepositoryActionShortcutDedupeForTests();
    await dom.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
