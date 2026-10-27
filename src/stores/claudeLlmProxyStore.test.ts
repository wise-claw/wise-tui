import { afterEach, describe, expect, mock, test } from "bun:test";
import type { ClaudeLlmProxyRecord, ClaudeLlmProxyStatus } from "../services/claudeLlmProxy";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";

const handlers = new Set<(record: ClaudeLlmProxyRecord) => void>();
const configs = new Map<string, ClaudeLlmProxyStatus>();
const statusFor = (engine: string): ClaudeLlmProxyStatus => configs.get(engine) ?? {
  listening: false, running: false, port: null, upstream: `https://${engine}.example`,
  suggestedUpstream: `https://${engine}.example`, recordCount: 0, localProxyUrl: null,
};
const getConfig = mock(async (_path?: string | null, engine = "claude") => statusFor(engine));
const setConfig = mock(async (input: { executionEngine?: string; listening: boolean; upstream: string }) => {
  const engine = input.executionEngine ?? "claude";
  const next = { ...statusFor(engine), listening: input.listening, running: input.listening, upstream: input.upstream };
  configs.set(engine, next);
  return next;
});
const clearRecords = mock(async (_engine?: SessionExecutionEngine) => {});
mock.module("../services/claudeLlmProxy", () => ({
  getClaudeLlmProxyConfig: getConfig,
  getClaudeLlmProxyStatus: getConfig,
  setClaudeLlmProxyConfig: setConfig,
  listClaudeLlmProxyRecords: async () => [],
  clearClaudeLlmProxyRecords: clearRecords,
  subscribeClaudeLlmProxyRecords: async (handler: (record: ClaudeLlmProxyRecord) => void) => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  },
}));
const { getLlmProxyStore } = await import("./claudeLlmProxyStore");
const releases: Array<() => void> = [];
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

afterEach(() => {
  releases.splice(0).forEach(release => release());
  handlers.clear(); configs.clear();
  getConfig.mockClear(); setConfig.mockClear(); clearRecords.mockClear();
});

describe("environment-scoped LLM proxy stores", () => {
  test("Codex transports share their store while other environments stay separate", () => {
    expect(getLlmProxyStore("codex-rpc")).toBe(getLlmProxyStore("codex"));
    expect(getLlmProxyStore("codex")).not.toBe(getLlmProxyStore("claude"));
    expect(getLlmProxyStore("cursor")).not.toBe(getLlmProxyStore("claude"));
  });

  test("records, configuration and clearing affect only their execution environment", async () => {
    const claude = getLlmProxyStore("claude");
    const codex = getLlmProxyStore("codex-rpc");
    releases.push(claude.subscribe(() => {}), codex.subscribe(() => {}));
    await settle();
    for (const record of [
      { id: "legacy-claude" },
      { id: "codex-request", executionEngine: "codex" },
    ] as ClaudeLlmProxyRecord[]) handlers.forEach(handler => handler(record));
    expect(claude.getSnapshot().records.map(r => r.id)).toEqual(["legacy-claude"]);
    expect(codex.getSnapshot().records.map(r => r.id)).toEqual(["codex-request"]);
    await codex.applyConfig(true, "https://codex-upstream.example/v1", "/work");
    expect(setConfig.mock.calls[0]?.[0].executionEngine).toBe("codex");
    expect(claude.getSnapshot().status?.listening).toBe(false);
    expect(codex.getSnapshot().status?.listening).toBe(true);
    await codex.clear();
    expect(clearRecords.mock.calls[0]?.[0]).toBe("codex");
    expect(codex.getSnapshot().records).toEqual([]);
    expect(claude.getSnapshot().records).toHaveLength(1);
  });

  test("unsupported environments do not read or modify Claude proxy state", async () => {
    const cursor = getLlmProxyStore("cursor");
    releases.push(cursor.subscribe(() => {}));
    await cursor.refresh("/work");
    expect(getConfig).not.toHaveBeenCalled();
    expect(cursor.getSnapshot()).toEqual({ records: [], status: null });
  });

  test("rapid unsubscribe and resubscribe does not retain duplicate record listeners", async () => {
    const codex = getLlmProxyStore("codex");
    const first = codex.subscribe(() => {});
    first();
    releases.push(codex.subscribe(() => {}));
    await settle();
    expect(handlers.size).toBe(1);
  });
});
