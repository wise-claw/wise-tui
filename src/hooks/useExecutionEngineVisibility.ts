import { useCallback, useEffect, useState } from "react";
import {
  isSessionExecutionEngine,
  normalizeSessionExecutionEngine,
  type SessionExecutionEngine,
} from "../constants/sessionExecutionEngine";

export const HIDDEN_EXECUTION_ENGINES_STORAGE_KEY = "wise:hidden-execution-engines";
const VISIBILITY_CHANGED_EVENT = "wise:execution-engine-visibility-changed";

export function readHiddenExecutionEngines(): SessionExecutionEngine[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HIDDEN_EXECUTION_ENGINES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<SessionExecutionEngine>();
    for (const item of parsed) {
      if (typeof item === "string" && isSessionExecutionEngine(item)) {
        seen.add(normalizeSessionExecutionEngine(item));
      }
    }
    return Array.from(seen);
  } catch {
    return [];
  }
}

export function writeHiddenExecutionEngines(hidden: readonly SessionExecutionEngine[]): void {
  if (typeof window === "undefined") return;
  try {
    const normalized = Array.from(new Set(hidden.map((e) => normalizeSessionExecutionEngine(e))));
    if (normalized.length === 0) {
      window.localStorage.removeItem(HIDDEN_EXECUTION_ENGINES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(HIDDEN_EXECUTION_ENGINES_STORAGE_KEY, JSON.stringify(normalized));
    }
    window.dispatchEvent(new CustomEvent(VISIBILITY_CHANGED_EVENT));
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function isExecutionEngineVisible(
  engine: SessionExecutionEngine,
  hiddenEngines?: ReadonlySet<SessionExecutionEngine>,
): boolean {
  if (!hiddenEngines || hiddenEngines.size === 0) return true;
  return !hiddenEngines.has(normalizeSessionExecutionEngine(engine));
}

export function useExecutionEngineVisibility() {
  const [hiddenList, setHiddenList] = useState<SessionExecutionEngine[]>(() =>
    readHiddenExecutionEngines(),
  );

  useEffect(() => {
    const sync = () => {
      setHiddenList(readHiddenExecutionEngines());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === HIDDEN_EXECUTION_ENGINES_STORAGE_KEY) {
        sync();
      }
    };
    window.addEventListener(VISIBILITY_CHANGED_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(VISIBILITY_CHANGED_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const hiddenEngines: ReadonlySet<SessionExecutionEngine> = new Set(hiddenList);

  const setEngineVisible = useCallback(
    (
      engine: SessionExecutionEngine,
      visible: boolean,
      installedEngines?: readonly SessionExecutionEngine[],
    ) => {
      const target = normalizeSessionExecutionEngine(engine);
      const next = new Set(readHiddenExecutionEngines());
      if (visible) {
        next.delete(target);
      } else {
        if (installedEngines && installedEngines.length > 0) {
          const remainingVisible = installedEngines.filter(
            (e) => normalizeSessionExecutionEngine(e) !== target && !next.has(normalizeSessionExecutionEngine(e)),
          );
          if (remainingVisible.length === 0) {
            return;
          }
        }
        next.add(target);
      }
      const nextList = Array.from(next);
      setHiddenList(nextList);
      writeHiddenExecutionEngines(nextList);
    },
    [],
  );

  const showAllEngines = useCallback(() => {
    setHiddenList([]);
    writeHiddenExecutionEngines([]);
  }, []);

  return {
    hiddenEngines,
    setEngineVisible,
    showAllEngines,
  };
}
