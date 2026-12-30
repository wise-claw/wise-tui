import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ClaudeLlmProxyRecord, ClaudeLlmProxyStatus } from "../services/claudeLlmProxy";

const statusFixture: ClaudeLlmProxyStatus = {
  listening: true,
  running: true,
  port: 8787,
  upstream: "https://api.anthropic.com",
  recordCount: 5,
  localProxyUrl: "http://127.0.0.1:8787",
  suggestedUpstream: "https://api.anthropic.com",
  configuredUpstream: null,
};

const sampleRecord: ClaudeLlmProxyRecord = {
  executionEngine: "claude",
  id: "rec-1",
  timestampMs: 1000,
  method: "POST",
  path: "/v1/messages",
  upstreamUrl: "https://api.anthropic.com/v1/messages",
  statusCode: 200,
  requestBodyPreview: "{}",
  responseBodyPreview: "{}",
  requestBytes: 2,
  responseBytes: 2,
  durationMs: 10,
  isStreaming: false,
  requestTruncated: false,
  responseTruncated: false,
  upstream: "https://api.anthropic.com",
};

const listRecordsMock = mock(async () => [sampleRecord]);
const getConfigMock = mock(async () => ({ ...statusFixture }));
const setStreamMock = mock(async (_active: boolean, _engine?: string) => {});
const subscribeCountMock = mock(async () => () => {});
const subscribeRecordsMock = mock(async () => () => {});

mock.module("../services/claudeLlmProxy", () => ({
  CLAUDE_LLM_PROXY_RECORD_EVENT: "claude-llm-proxy-record",
  CLAUDE_LLM_PROXY_COUNT_EVENT: "claude-llm-proxy-count",
  listClaudeLlmProxyRecords: listRecordsMock,
  clearClaudeLlmProxyRecords: mock(async () => {}),
  getClaudeLlmProxyConfig: getConfigMock,
  setClaudeLlmProxyConfig: mock(async () => ({ ...statusFixture })),
  setClaudeLlmProxyRecordsStream: setStreamMock,
  subscribeClaudeLlmProxyCount: subscribeCountMock,
  subscribeClaudeLlmProxyRecords: subscribeRecordsMock,
}));

const { getLlmProxyStore } = await import("./claudeLlmProxyStore");

async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe("claudeLlmProxyStore lazy record streaming", () => {
  beforeEach(() => {
    listRecordsMock.mockClear();
    getConfigMock.mockClear();
    setStreamMock.mockClear();
    subscribeCountMock.mockClear();
    subscribeRecordsMock.mockClear();
  });

  test("status-only subscribe does not fetch or stream full proxy records", async () => {
    const store = getLlmProxyStore("claude");
    const unsub = store.subscribe(() => {});
    await flushMicrotasks();

    expect(getConfigMock).toHaveBeenCalledTimes(1);
    expect(subscribeCountMock).toHaveBeenCalledTimes(1);
    expect(listRecordsMock).not.toHaveBeenCalled();
    expect(setStreamMock).not.toHaveBeenCalled();
    expect(subscribeRecordsMock).not.toHaveBeenCalled();
    expect(store.getSnapshot().status?.recordCount).toBe(5);
    expect(store.getSnapshot().records).toEqual([]);

    unsub();
  });

  test("retainRecords loads records and enables streaming, releasing clears records and disables stream", async () => {
    const store = getLlmProxyStore("claude");
    const unsubStatus = store.subscribe(() => {});
    await flushMicrotasks();

    const releaseRecords = store.retainRecords();
    await flushMicrotasks();

    expect(setStreamMock).toHaveBeenCalledWith(true, "claude");
    expect(listRecordsMock).toHaveBeenCalledTimes(1);
    expect(subscribeRecordsMock).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().records).toHaveLength(1);

    releaseRecords();
    await flushMicrotasks();

    expect(setStreamMock).toHaveBeenLastCalledWith(false, "claude");
    expect(store.getSnapshot().records).toEqual([]);

    unsubStatus();
  });
});
