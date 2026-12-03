import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { bindGitActionShortcuts, matchGitActionShortcut } from "./useGitActionShortcuts";
import { beginKeyShortcutCapture, resetKeyShortcutCaptureLockForTests } from "../utils/keyShortcutCaptureLock";
import { requestGitShortcutAction, WISE_GIT_SHORTCUT_ACTION } from "../constants/gitUiEvents";

const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
let dom: Window;
let dispose: (() => void) | undefined;
beforeEach(() => {
  dom = new Window();
  for (const key of ["window", "document", "Element", "CustomEvent"]) {
    saved.set(key, globals[key]);
    globals[key] = (dom as unknown as Record<string, unknown>)[key];
  }
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  resetKeyShortcutCaptureLockForTests();
  for (const [key, value] of saved) globals[key] = value;
  saved.clear();
  dom.happyDOM.cancelAsync();
});

function key(code: string, modifiers: Record<string, boolean> = {}) {
  return new dom.KeyboardEvent("keydown", { code, key: code.slice(3), shiftKey: true, metaKey: true,
    bubbles: true, cancelable: true, ...modifiers }) as unknown as KeyboardEvent;
}

test("Mac 和 Windows/Linux 快捷键分别触发提交和推送，修饰键精确匹配", () => {
  expect(matchGitActionShortcut(key("KeyC"))).toBe("commit");
  expect(matchGitActionShortcut(key("KeyP", { metaKey: false, ctrlKey: true }))).toBe("push");
  expect(matchGitActionShortcut(key("KeyU"))).toBe("pull");
  expect(matchGitActionShortcut(key("KeyR"))).toBe("review");
  expect(matchGitActionShortcut(key("KeyR", { metaKey: false, ctrlKey: true }))).toBe("review");
  expect(matchGitActionShortcut(key("KeyU", { metaKey: false, ctrlKey: true }))).toBe("pull");
  expect(matchGitActionShortcut(key("KeyC", { shiftKey: false }))).toBeNull();
  expect(matchGitActionShortcut(key("KeyC", { altKey: true }))).toBeNull();
  expect(matchGitActionShortcut(key("KeyP", { ctrlKey: true }))).toBeNull();
  expect(matchGitActionShortcut(key("KeyP", { repeat: true }))).toBeNull();
  expect(matchGitActionShortcut(key("KeyC", { isComposing: true }))).toBeNull();
});

test("textarea 和 contentEditable 聚焦时在捕获阶段执行，保留会话草稿且不会发送消息", () => {
  const run = mock(() => {});
  const target = { repositoryPath: "/repo/focused" };
  dispose = bindGitActionShortcuts(() => target, run);
  for (const tag of ["textarea", "div"]) {
    const input = dom.document.createElement(tag);
    input.setAttribute("contenteditable", "true");
    input.textContent = "尚未发送的会话草稿";
    dom.document.body.append(input);
    const composerHandler = mock((event: Event) => event.stopPropagation());
    input.addEventListener("keydown", composerHandler);
    const event = key("KeyC");
    input.dispatchEvent(event as unknown as Event);
    expect(event.defaultPrevented).toBe(true);
    expect(composerHandler).not.toHaveBeenCalled();
    expect(input.textContent).toBe("尚未发送的会话草稿");
  }
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenLastCalledWith("commit", target);
  const input = dom.document.createElement("textarea");
  dom.document.body.append(input);
  const pull = key("KeyU");
  input.dispatchEvent(pull as unknown as Event);
  expect(pull.defaultPrevented).toBe(true);
  expect(run).toHaveBeenLastCalledWith("pull", target);
});

test("快捷键录制和确认弹窗不触发 Git，普通发送快捷键保持原行为", () => {
  const run = mock(() => {});
  dispose = bindGitActionShortcuts(() => ({ repositoryPath: "/repo" }), run);
  const input = dom.document.createElement("textarea");
  dom.document.body.append(input);
  beginKeyShortcutCapture();
  input.dispatchEvent(key("KeyP") as unknown as Event);
  expect(run).not.toHaveBeenCalled();
  resetKeyShortcutCaptureLockForTests();
  const dialog = dom.document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.append(input);
  dom.document.body.append(dialog);
  input.dispatchEvent(key("KeyC") as unknown as Event);
  expect(run).not.toHaveBeenCalled();
  const enter = key("Enter", { shiftKey: false });
  input.dispatchEvent(enter as unknown as Event);
  expect(enter.defaultPrevented).toBe(false);

  const topbarPopover = dom.document.createElement("div");
  topbarPopover.className = "ant-popover app-topbar-git-popover";
  const popoverBody = dom.document.createElement("div");
  popoverBody.setAttribute("role", "dialog");
  const popoverInput = dom.document.createElement("textarea");
  popoverBody.append(popoverInput);
  topbarPopover.append(popoverBody);
  dom.document.body.append(topbarPopover);
  popoverInput.dispatchEvent(key("KeyP") as unknown as Event);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenLastCalledWith("push", { repositoryPath: "/repo" });
});

test("已挂载的 Git 面板可消费命令，未挂载的仓库使用后备执行路径", () => {
  const consume = (event: Event) => {
    if ((event as CustomEvent<{ path: string }>).detail.path === "/mounted") event.preventDefault();
  };
  dom.addEventListener(WISE_GIT_SHORTCUT_ACTION, consume);
  expect(requestGitShortcutAction({ path: "/mounted", action: "push" })).toBe(true);
  expect(requestGitShortcutAction({ path: "/other", action: "commit" })).toBe(false);
  dom.removeEventListener(WISE_GIT_SHORTCUT_ACTION, consume);
});
