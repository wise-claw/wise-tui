import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { llmProxyEnvironmentKey, supportsLlmProxy } from "../utils/llmProxyEnvironment";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import {
  clearClaudeLlmProxyRecords,
  getClaudeLlmProxyConfig,
  listClaudeLlmProxyRecords,
  setClaudeLlmProxyConfig,
  setClaudeLlmProxyRecordsStream,
  subscribeClaudeLlmProxyCount,
  subscribeClaudeLlmProxyRecords,
  type ClaudeLlmProxyRecord,
  type ClaudeLlmProxyStatus,
} from "../services/claudeLlmProxy";
import { claudeStreamEvent } from "../constants/claudeStreamEvents";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import { WISE_CLAUDE_USER_SETTINGS_CHANGED } from "../services/claudeModelProfiles";
import { tryIngestStreamJsonLineForLlmProxy } from "../utils/streamJsonLlmProxyIngest";

// Match the proxy's bounded history so the UI does not silently discard captured records.
const MAX_RECORDS = 200;

type Listener = () => void;

type StoreSnapshot = {
  records: ClaudeLlmProxyRecord[];
  status: ClaudeLlmProxyStatus | null;
};

function createLlmProxyStore(engine: SessionExecutionEngine) {
  let records: ClaudeLlmProxyRecord[] = [];
  let status: ClaudeLlmProxyStatus | null = null;
  /** 稳定引用；仅在数据变更时替换，供 useSyncExternalStore 做 Object.is 比较 */
  let snapshot: StoreSnapshot = { records, status };

  let generation = 0;
  let recordsGeneration = 0;
  let statusRevision = 0;
  let configWriteRevision = 0;
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let recordsInitPromise: Promise<void> | null = null;
  let countUnlisten: UnlistenFn | null = null;
  let recordsUnlisten: UnlistenFn | null = null;
  let recordsStreamActive = false;
  let claudeOutputUnlisten: UnlistenFn | null = null;
  let claudeOutputIngestPromise: Promise<void> | null = null;
  let settingsChangedHandler: ((e: Event) => void) | null = null;
  const listeners = new Set<Listener>();
  let recordsConsumers = 0;
  let stdoutIngestConsumers = 0;

  function statusFieldsEqual(
    a: ClaudeLlmProxyStatus | null,
    b: ClaudeLlmProxyStatus | null,
  ): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
      a.listening === b.listening &&
      a.running === b.running &&
      a.port === b.port &&
      a.upstream === b.upstream &&
      a.recordCount === b.recordCount &&
      a.localProxyUrl === b.localProxyUrl &&
      a.suggestedUpstream === b.suggestedUpstream &&
      a.configuredUpstream === b.configuredUpstream
    );
  }

  function publish(): void {
    snapshot = { records, status };
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        /* ignore subscriber errors */
      }
    }
  }

  function handleClaudeOutputLine(line: string): void {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    // HTTP 代理已在监听时由 Rust 侧抓包；stdout 兜底会与 /v1/messages 重复。
    if (status?.listening && status?.running) return;
    if (recordsConsumers <= 0) return;
    const rec = tryIngestStreamJsonLineForLlmProxy(line);
    if (rec) upsertRecord(rec);
  }

  async function ensureClaudeOutputIngestAttached(): Promise<void> {
    if (claudeOutputUnlisten) return;
    if (claudeOutputIngestPromise) return claudeOutputIngestPromise;
    claudeOutputIngestPromise = (async () => {
      try {
        const next = await listen<string>(claudeStreamEvent("output"), (ev) => {
          const line = typeof ev.payload === "string" ? ev.payload : String(ev.payload ?? "");
          handleClaudeOutputLine(line);
        });
        if (stdoutIngestConsumers <= 0) {
          safeUnlisten(next);
          return;
        }
        claudeOutputUnlisten = next;
      } catch {
        /* 非 Tauri 环境 */
      } finally {
        claudeOutputIngestPromise = null;
      }
    })();
    return claudeOutputIngestPromise;
  }

  function detachClaudeOutputIngest(): void {
    safeUnlisten(claudeOutputUnlisten);
    claudeOutputUnlisten = null;
  }

  function upsertRecord(record: ClaudeLlmProxyRecord) {
    if (recordsConsumers <= 0) {
      if (status) {
        status = { ...status, recordCount: Math.min(MAX_RECORDS, status.recordCount + 1) };
        publish();
      }
      return;
    }
    const idx = records.findIndex((r) => r.id === record.id);
    if (idx >= 0) {
      records = [...records.slice(0, idx), record, ...records.slice(idx + 1)];
    } else {
      records = [record, ...records].slice(0, MAX_RECORDS);
    }
    if (status) {
      status = { ...status, recordCount: records.length };
    }
    publish();
  }

  function detachRecordsStream(): void {
    recordsGeneration += 1;
    recordsInitPromise = null;
    safeUnlisten(recordsUnlisten);
    recordsUnlisten = null;
    if (recordsStreamActive) {
      recordsStreamActive = false;
      void setClaudeLlmProxyRecordsStream(false, engine).catch(() => {});
    }
    if (records.length > 0) {
      records = [];
      snapshot = { records, status };
      for (const fn of listeners) {
        try {
          fn();
        } catch {
          /* ignore subscriber errors */
        }
      }
    }
  }

  async function ensureRecordsAttached(): Promise<void> {
    if (!supportsLlmProxy(engine) || recordsConsumers <= 0) return;
    if (recordsUnlisten && recordsStreamActive) return;
    if (recordsInitPromise) return recordsInitPromise;
    const currentRecordsGen = recordsGeneration;
    recordsInitPromise = (async () => {
      try {
        recordsStreamActive = true;
        await setClaudeLlmProxyRecordsStream(true, engine).catch(() => {
          /* 非 Tauri 环境 */
        });
        if (recordsGeneration !== currentRecordsGen || recordsConsumers <= 0) {
          if (recordsStreamActive) {
            recordsStreamActive = false;
            void setClaudeLlmProxyRecordsStream(false, engine).catch(() => {});
          }
          return;
        }
        const loaded = await listClaudeLlmProxyRecords(engine);
        if (recordsGeneration !== currentRecordsGen || recordsConsumers <= 0) {
          return;
        }
        records = loaded.slice(0, MAX_RECORDS);
        if (status) {
          status = { ...status, recordCount: records.length };
        }
        const nextRecordsUnlisten = await subscribeClaudeLlmProxyRecords((record) => {
          if (
            recordsConsumers > 0 &&
            llmProxyEnvironmentKey(record.executionEngine ?? "claude") === engine
          ) {
            upsertRecord(record);
          }
        });
        if (recordsGeneration !== currentRecordsGen || recordsConsumers <= 0) {
          safeUnlisten(nextRecordsUnlisten);
          return;
        }
        recordsUnlisten = nextRecordsUnlisten;
        publish();
      } catch {
        /* 非 Tauri 环境 */
      } finally {
        if (recordsGeneration === currentRecordsGen) {
          recordsInitPromise = null;
        }
      }
    })();
    return recordsInitPromise;
  }

  async function ensureInitialized(): Promise<void> {
    if (!supportsLlmProxy(engine) || initialized) return;
    if (initPromise) return initPromise;
    const currentGeneration = generation;
    const currentStatusRevision = statusRevision;
    initPromise = (async () => {
      try {
        const st = await getClaudeLlmProxyConfig(undefined, engine);
        if (generation !== currentGeneration) return;
        if (statusRevision === currentStatusRevision) status = st;
        const nextCountUnlisten = await subscribeClaudeLlmProxyCount((ev) => {
          if (llmProxyEnvironmentKey(ev.executionEngine ?? "claude") !== engine) return;
          if (!status) return;
          if (status.recordCount === ev.recordCount) return;
          status = { ...status, recordCount: ev.recordCount };
          publish();
        });
        if (
          generation !== currentGeneration ||
          (listeners.size === 0 && recordsConsumers <= 0 && stdoutIngestConsumers <= 0)
        ) {
          safeUnlisten(nextCountUnlisten);
          return;
        }
        countUnlisten = nextCountUnlisten;
        if (recordsConsumers > 0) {
          void ensureRecordsAttached();
        }
        if (stdoutIngestConsumers > 0) {
          await ensureClaudeOutputIngestAttached();
        }
        if (generation !== currentGeneration) {
          safeUnlisten(nextCountUnlisten);
          countUnlisten = null;
          return;
        }
        settingsChangedHandler = (e: Event) => {
          const detail = (e as CustomEvent<{ optimistic?: boolean }>).detail;
          if (detail?.optimistic) return;
          void refreshClaudeLlmProxyStatus();
        };
        if (typeof window !== "undefined") {
          window.addEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, settingsChangedHandler);
        }
        initialized = true;
        publish();
      } catch {
        /* 非 Tauri 环境 */
      } finally {
        if (generation === currentGeneration) initPromise = null;
      }
    })();
    return initPromise;
  }

  function teardownRuntimeIfIdle(): void {
    if (listeners.size > 0 || recordsConsumers > 0 || stdoutIngestConsumers > 0) return;
    generation += 1;
    statusRevision += 1;
    safeUnlisten(countUnlisten);
    countUnlisten = null;
    detachRecordsStream();
    detachClaudeOutputIngest();
    if (settingsChangedHandler) {
      if (typeof window !== "undefined") {
        window.removeEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, settingsChangedHandler);
      }
      settingsChangedHandler = null;
    }
    initialized = false;
    initPromise = null;
    records = [];
    status = null;
    snapshot = { records, status };
  }

  /** 仅在打开流量面板 / 链路抽屉时按引用计数拉取与订阅完整抓包记录。 */
  function retainRecords(): () => void {
    if (!supportsLlmProxy(engine)) return () => {};
    recordsConsumers += 1;
    void ensureInitialized();
    void ensureRecordsAttached();
    return () => {
      recordsConsumers = Math.max(0, recordsConsumers - 1);
      if (recordsConsumers <= 0) {
        detachRecordsStream();
        teardownRuntimeIfIdle();
      }
    };
  }

  /** 仅在 LLM 代理面板打开时需要 stdout 兜底抓包；避免顶栏徽章订阅拖慢全局 claude-output。 */
  function retainClaudeLlmProxyStdoutIngest(): () => void {
    if (engine !== "claude") return () => {};
    stdoutIngestConsumers += 1;
    void ensureInitialized().then(() => {
      if (stdoutIngestConsumers > 0) {
        void ensureClaudeOutputIngestAttached();
      }
    });
    return () => {
      stdoutIngestConsumers = Math.max(0, stdoutIngestConsumers - 1);
      if (stdoutIngestConsumers <= 0) {
        detachClaudeOutputIngest();
        teardownRuntimeIfIdle();
      }
    };
  }

  function subscribeClaudeLlmProxyStore(listener: Listener): () => void {
    listeners.add(listener);
    void ensureInitialized();
    return () => {
      listeners.delete(listener);
      teardownRuntimeIfIdle();
    };
  }

  function getClaudeLlmProxyStoreSnapshot(): StoreSnapshot {
    return snapshot;
  }

  async function refreshClaudeLlmProxyStatus(projectPath?: string | null): Promise<void> {
    try {
      if (!supportsLlmProxy(engine)) return;
      const revision = ++statusRevision;
      const next = await getClaudeLlmProxyConfig(projectPath, engine);
      if (revision !== statusRevision) return;
      if (statusFieldsEqual(status, next)) return;
      status = next;
      publish();
    } catch {
      /* ignore */
    }
  }

  async function applyClaudeLlmProxyConfig(
    listening: boolean,
    upstream: string,
    projectPath?: string | null,
  ): Promise<void> {
    const revision = ++configWriteRevision;
    statusRevision += 1;
    const next = await setClaudeLlmProxyConfig({
      executionEngine: engine,
      listening,
      upstream,
      projectPath,
    });
    if (revision !== configWriteRevision) return;
    statusRevision += 1;
    status = next;
    if (!listening) {
      records = [];
    }
    publish();
  }

  async function clearClaudeLlmProxyStore(): Promise<void> {
    await clearClaudeLlmProxyRecords(engine);
    records = [];
    if (status) status = { ...status, recordCount: 0 };
    publish();
  }

  return {
    subscribe: subscribeClaudeLlmProxyStore,
    getSnapshot: getClaudeLlmProxyStoreSnapshot,
    refresh: refreshClaudeLlmProxyStatus,
    applyConfig: applyClaudeLlmProxyConfig,
    clear: clearClaudeLlmProxyStore,
    retainRecords,
    retainStdoutIngest: retainClaudeLlmProxyStdoutIngest,
  };
}

const stores = new Map<SessionExecutionEngine, ReturnType<typeof createLlmProxyStore>>();
export function getLlmProxyStore(engine: SessionExecutionEngine) {
  const key = llmProxyEnvironmentKey(engine);
  let store = stores.get(key);
  if (!store) {
    store = createLlmProxyStore(key);
    stores.set(key, store);
  }
  return store;
}

// 保留既有 Claude 调用路径，供旧集成逐步迁移。
const claudeStore = getLlmProxyStore("claude");
export const subscribeClaudeLlmProxyStore = claudeStore.subscribe;
export const getClaudeLlmProxyStoreSnapshot = claudeStore.getSnapshot;
export const refreshClaudeLlmProxyStatus = claudeStore.refresh;
export const applyClaudeLlmProxyConfig = claudeStore.applyConfig;
export const clearClaudeLlmProxyStore = claudeStore.clear;
export const retainClaudeLlmProxyRecords = claudeStore.retainRecords;
export const retainClaudeLlmProxyStdoutIngest = claudeStore.retainStdoutIngest;
