import { getFloatingSessionState } from "../stores/floatingSessionStore";

const MODAL_OR_DRAWER_OPEN_SELECTOR =
  '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, [role="dialog"][aria-modal="true"]';

const OTHER_CLOSE_SHORTCUT_PANEL_SELECTOR =
  ".terminal-panel, .app-terminal-panel, .app-file-editor-panel";

export function isCloseWindowShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  const mod = event.metaKey || event.ctrlKey;
  if (!mod || event.shiftKey || event.altKey) return false;
  return event.key === "w" || event.key === "W" || event.code === "KeyW";
}

export function floatingSessionCloseShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌘W"
    : "Ctrl+W";
}

function isNodeInsideSelector(node: EventTarget | null, selector: string): boolean {
  if (!node || typeof Element === "undefined") return false;
  if (node instanceof Element) {
    return Boolean(node.closest(selector));
  }
  if (typeof Node !== "undefined" && node instanceof Node && node.parentElement) {
    return Boolean(node.parentElement.closest(selector));
  }
  return false;
}

function isKeyboardEventInsideElement(container: HTMLElement, event: KeyboardEvent): boolean {
  const target = event.target;
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const targetInside = typeof Node !== "undefined" && target instanceof Node && container.contains(target);
  const activeInside = typeof Node !== "undefined" && active instanceof Node && container.contains(active);
  return targetInside || activeInside;
}

function isKeyboardEventInsideOtherClosePanel(event: KeyboardEvent): boolean {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  return (
    isNodeInsideSelector(event.target, OTHER_CLOSE_SHORTCUT_PANEL_SELECTOR) ||
    isNodeInsideSelector(active, OTHER_CLOSE_SHORTCUT_PANEL_SELECTOR)
  );
}

function hasOpenModalOrDrawer(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(MODAL_OR_DRAWER_OPEN_SELECTOR));
}

export function shouldFloatingSessionHandleCloseShortcut(
  event: KeyboardEvent,
  options: {
    open: boolean;
    minimized: boolean;
    rootElement: HTMLElement | null;
  },
): boolean {
  if (!options.open) return false;
  if (!isCloseWindowShortcut(event)) return false;

  const insideFloating = Boolean(
    options.rootElement && isKeyboardEventInsideElement(options.rootElement, event),
  );
  if (insideFloating) {
    return true;
  }

  // 最小化胶囊态仅当焦点/事件目标明确在胶囊内时才响应 ⌘W，避免在工作区误关后台胶囊。
  if (options.minimized) {
    return false;
  }

  // 上层存在模态框/抽屉时让位，不穿透关闭下层浮窗。
  if (hasOpenModalOrDrawer()) {
    return false;
  }

  // 焦点明确在终端、文件编辑器或已聚焦的中栏面板内时，交由对应面板处理 ⌘W。
  if (isKeyboardEventInsideOtherClosePanel(event)) {
    return false;
  }

  return true;
}

/**
 * 供中栏面板（需求 / 待办 / 快捷操作）在自己的全局 ⌘W 监听中调用：
 * 若独立浮窗会话当前应接管本次 ⌘W，则中栏面板主动让位，避免一次按键同时关闭两层或关错底层。
 */
export function shouldYieldCloseShortcutToFloatingSession(event: KeyboardEvent): boolean {
  const { open, minimized } = getFloatingSessionState();
  if (!open) return false;
  const rootElement =
    typeof document !== "undefined"
      ? document.querySelector<HTMLElement>(".wise-floating-session, .wise-floating-session-pill")
      : null;
  return shouldFloatingSessionHandleCloseShortcut(event, {
    open,
    minimized,
    rootElement,
  });
}
