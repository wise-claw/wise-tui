/**
 * 文件编辑器的 Git 追溯开关（两个独立维度）：
 * - 行内追溯：光标所在行行尾显示「改动人, 相对时间 • 提交摘要」，默认开启。
 * - 整列追溯：gutter 新增一列，逐行显示改动人 / 时间（GitLens 的 file blame annotation），
 *   占横向空间，默认关闭。
 *
 * 两者都用 localStorage 持久化，storage 事件跨窗口同步。
 */
interface BooleanFlagStore {
  isEnabled: () => boolean;
  setEnabled: (value: boolean) => void;
  subscribe: (listener: () => void) => () => void;
}

function createBooleanFlagStore(storageKey: string, defaultValue: boolean): BooleanFlagStore {
  const readInitial = (): boolean => {
    if (typeof window === "undefined") return defaultValue;
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw === null ? defaultValue : raw !== "0";
    } catch {
      return defaultValue;
    }
  };

  let enabled = readInitial();
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of listeners) listener();
  };

  return {
    isEnabled: () => enabled,
    setEnabled: (value) => {
      if (enabled === value) return;
      enabled = value;
      try {
        window.localStorage.setItem(storageKey, value ? "1" : "0");
      } catch {
        /* 隐私模式等写入失败时仅会话内生效 */
      }
      emit();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      const onStorage = (event: StorageEvent) => {
        if (event.key !== storageKey) return;
        const next = event.newValue === null ? defaultValue : event.newValue !== "0";
        if (next === enabled) return;
        enabled = next;
        emit();
      };
      if (typeof window !== "undefined") {
        window.addEventListener("storage", onStorage);
      }
      return () => {
        listeners.delete(listener);
        if (typeof window !== "undefined") {
          window.removeEventListener("storage", onStorage);
        }
      };
    },
  };
}

const inlineStore = createBooleanFlagStore("wise.gitBlameInlineEnabled", true);
const gutterStore = createBooleanFlagStore("wise.gitBlameGutterEnabled", false);

export const isGitBlameInlineEnabled = inlineStore.isEnabled;
export const setGitBlameInlineEnabled = inlineStore.setEnabled;
export const subscribeGitBlameInline = inlineStore.subscribe;

export const isGitBlameGutterEnabled = gutterStore.isEnabled;
export const setGitBlameGutterEnabled = gutterStore.setEnabled;
export const subscribeGitBlameGutter = gutterStore.subscribe;
