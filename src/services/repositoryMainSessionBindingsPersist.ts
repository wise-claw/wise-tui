import { setAppSetting } from "./appSettingsStore";
import { repositoryMainSessionBindingsStorageKey } from "../utils/repositoryMainSessionBinding";
import { getCurrentMainWorkspaceWindowLabel } from "./mainWindow";

type BindingsPersistGate = {
  chain: Promise<void> | null;
  pending: Record<string, string> | null;
  generation: number;
  writeCount: number;
};

const gates = new Map<string, BindingsPersistGate>();

function getBindingsPersistGate(storageKey: string): BindingsPersistGate {
  let gate = gates.get(storageKey);
  if (!gate) {
    gate = { chain: null, pending: null, generation: 0, writeCount: 0 };
    gates.set(storageKey, gate);
  }
  return gate;
}

async function writeBindings(storageKey: string, bindings: Record<string, string>): Promise<void> {
  try {
    await setAppSetting(storageKey, JSON.stringify(bindings));
  } catch {
    /* ignore */
  }
}

async function drainBindingsPersist(
  storageKey: string,
  gate: BindingsPersistGate,
): Promise<void> {
  while (gate.pending) {
    const toWrite = gate.pending;
    gate.pending = null;
    await writeBindings(storageKey, toWrite);
    gate.writeCount += 1;
  }
}

/**
 * 串行合并写入仓库主会话绑定：按窗口隔离存储键，并发 bind/close/migrate 时只落最新快照，避免旧写盖新写。
 */
export function persistRepositoryMainSessionBindings(
  bindings: Record<string, string>,
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): Promise<void> {
  const storageKey = repositoryMainSessionBindingsStorageKey(windowLabel);
  const gate = getBindingsPersistGate(storageKey);
  gate.pending = bindings;
  gate.generation += 1;
  if (!gate.chain) {
    gate.chain = drainBindingsPersist(storageKey, gate).finally(() => {
      gate.chain = null;
      if (gate.pending != null) {
        void persistRepositoryMainSessionBindings(gate.pending, windowLabel);
      }
    });
  }
  return gate.chain;
}

/** @internal test helper */
export function resetRepositoryMainSessionBindingsPersistForTests(): void {
  gates.clear();
}

/** @internal test helper */
export function getRepositoryMainSessionBindingsPersistStatsForTests(
  windowLabel: string | null | undefined = getCurrentMainWorkspaceWindowLabel(),
): {
  generation: number;
  writeCount: number;
  hasPending: boolean;
  inFlight: boolean;
} {
  const storageKey = repositoryMainSessionBindingsStorageKey(windowLabel);
  const gate = getBindingsPersistGate(storageKey);
  return {
    generation: gate.generation,
    writeCount: gate.writeCount,
    hasPending: gate.pending != null,
    inFlight: gate.chain != null,
  };
}
