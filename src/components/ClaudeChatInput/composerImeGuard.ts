/**
 * macOS WKWebView / Safari 下中文输入法按 Enter 确认候选词时，
 * 事件顺序常为 `compositionend` -> `keydown(Enter, isComposing=false)`（间隔通常 < 30ms），
 * 且部分输入法在组合态下 `e.isComposing` 为 false 但 `e.keyCode === 229`。
 * Semi UI 底层仅检查 `view.composing`，会漏掉上述场景导致候选确认时误发送或误触发补全。
 */
export const IME_POST_COMPOSITION_GUARD_MS = 80;

export interface ImeKeyboardEventLike {
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
  key?: string;
}

export interface ImeCompositionStateLike {
  composing?: boolean;
  lastCompositionEndAt?: number;
  now?: number;
}

/** 当前 keydown 是否处于输入法组合态中（不含 compositionend 后的短缓冲窗口）。 */
export function isActiveImeCompositionEvent(
  event: ImeKeyboardEventLike,
  composing = false,
): boolean {
  if (composing) return true;
  if (event.isComposing) return true;
  if (event.keyCode === 229 || event.which === 229) return true;
  if (event.key === "Process") return true;
  return false;
}

/** 当前 keydown 是否处于输入法组合态，或刚结束 compositionend 的短保护窗口内。 */
export function isImeComposingKeyEvent(
  event: ImeKeyboardEventLike,
  state?: ImeCompositionStateLike,
): boolean {
  if (isActiveImeCompositionEvent(event, state?.composing)) return true;
  const lastEnd = state?.lastCompositionEndAt ?? 0;
  if (lastEnd > 0) {
    const now = state?.now ?? Date.now();
    if (now - lastEnd <= IME_POST_COMPOSITION_GUARD_MS) {
      return true;
    }
  }
  return false;
}
