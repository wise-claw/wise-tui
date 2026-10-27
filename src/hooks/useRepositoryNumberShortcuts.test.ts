import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bindRepositoryNumberShortcuts, matchRepositoryNumberShortcut } from "./useRepositoryNumberShortcuts";
import { beginKeyShortcutCapture, endKeyShortcutCapture, resetKeyShortcutCaptureLockForTests } from "../utils/keyShortcutCaptureLock";
let dom: Window;
let dispose: (() => void) | undefined;
const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
beforeEach(() => {
  dom = new Window();
  for (const key of ["window", "document", "Element"]) { saved.set(key, globals[key]); globals[key] = (dom as unknown as Record<string, unknown>)[key]; }
});
afterEach(() => { dispose?.(); dispose = undefined; resetKeyShortcutCaptureLockForTests(); for (const [key,value] of saved) globals[key] = value; saved.clear(); dom.happyDOM.cancelAsync(); });
function key(digit: string, extra: KeyboardEventInit = {}) { return new dom.KeyboardEvent("keydown", { code: `Digit${digit}`, key: digit, metaKey: true, bubbles: true, cancelable: true, ...extra }) as unknown as KeyboardEvent; }
test("⌘1–9 select the matching visible index and ⌘0 selects the tenth", () => {
  for (let i = 1; i <= 9; i++) expect(matchRepositoryNumberShortcut(key(String(i)))).toBe(i - 1);
  expect(matchRepositoryNumberShortcut(key("0"))).toBe(9);
});
test("plain numbers, other modifiers, composing and repeated events are ignored", () => {
  for (const extra of [{metaKey:false},{ctrlKey:true},{altKey:true},{shiftKey:true},{repeat:true},{isComposing:true}]) expect(matchRepositoryNumberShortcut(key("1",extra))).toBeNull();
});
test("visible order controls switching while absent indexes retain native behavior", () => {
  const selected: number[] = []; dispose = bindRepositoryNumberShortcuts([{id:50},{id:20}], id => selected.push(id));
  const second = key("2"); window.dispatchEvent(second); expect(selected).toEqual([20]); expect(second.defaultPrevented).toBe(true);
  const missing = key("3"); window.dispatchEvent(missing); expect(missing.defaultPrevented).toBe(false); expect(selected).toEqual([20]);
});
test("capture mode and modal editors do not switch the background repository", () => {
  const selected: number[] = []; dispose = bindRepositoryNumberShortcuts([{id:1}], id => selected.push(id));
  beginKeyShortcutCapture(); window.dispatchEvent(key("1")); endKeyShortcutCapture();
  document.body.innerHTML = '<div class="ant-drawer-open"></div>'; window.dispatchEvent(key("1"));
  expect(selected).toEqual([]);
});
test("switching works from composer inputs and detaches cleanly", () => {
  const selected: number[] = []; dispose = bindRepositoryNumberShortcuts([{id:1}], id => selected.push(id));
  const input = document.createElement("input"); document.body.append(input); input.dispatchEvent(key("1")); expect(selected).toEqual([1]);
  dispose(); window.dispatchEvent(key("1")); expect(selected).toEqual([1]);
});
