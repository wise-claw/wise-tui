export interface TriggerInfo {
  mode: "at" | "slash" | null;
  query: string;
  rect: DOMRect | null;
}

export interface ComposerTrigger {
  mode: "at" | "slash";
  query: string;
  triggerStart: number;
}

/** 每个输入框独立持有，只有补全菜单订阅逐键变化的查询词。 */
export function createComposerTriggerStore() {
  let current: ComposerTrigger | null = null;
  const listeners = new Set<() => void>();
  const set = (next: ComposerTrigger | null) => {
    if (
      current?.mode === next?.mode &&
      current?.query === next?.query &&
      current?.triggerStart === next?.triggerStart
    ) return;
    current = next;
    for (const notify of listeners) notify();
  };
  return {
    set,
    dismiss: () => set(null),
    getSnapshot: () => current,
    getMode: () => current?.mode ?? null,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}
