import { afterEach, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const requests: Array<{ sessionId: string; resolve: (status: string) => void }> = [];
mock.module("@tauri-apps/api/core", () => ({
  invoke: (_command: string, args: { sessionId: string }) => new Promise<string>((resolve) => {
    requests.push({ sessionId: args.sessionId, resolve });
  }),
}));
const { useCodexRuntimeStatus } = await import("./useCodexRuntimeStatus");
let renderer: ReactTestRenderer | undefined;
let label = "";
function Probe({ id, busy = false, enabled = true }: { id: string; busy?: boolean; enabled?: boolean }) {
  label = useCodexRuntimeStatus(id, enabled, busy);
  return null;
}
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  requests.length = 0;
});

test("late status from another session cannot overwrite the active session", async () => {
  await act(async () => { renderer = create(<Probe id="a" />); });
  const old = requests[0];
  await act(async () => { renderer!.update(<Probe id="b" />); });
  expect(label).toBe("未连接");
  await act(async () => requests[1].resolve("ready"));
  expect(label).toBe("待命");
  await act(async () => old.resolve("running"));
  expect(label).toBe("待命");
});

test("connecting, running and resident readiness follow backend state", async () => {
  await act(async () => { renderer = create(<Probe id="a" busy />); });
  expect(label).toBe("连接中");
  await act(async () => requests[0].resolve("running"));
  expect(label).toBe("运行中");
  await act(async () => { renderer!.update(<Probe id="a" />); });
  await act(async () => requests[1].resolve("resident"));
  expect(label).toBe("常驻待命");
});

test("other engines do not start runtime polling", async () => {
  await act(async () => { renderer = create(<Probe id="a" enabled={false} />); });
  expect(requests).toHaveLength(0);
});

test("30 个隐藏会话不轮询，恢复可见后各查询一次，慢请求不重入", async () => {
  const previousDocument = globalThis.document;
  const visibility = new EventTarget() as EventTarget & { visibilityState: string };
  visibility.visibilityState = "hidden";
  Object.assign(globalThis, { document: visibility });
  try {
    await act(async () => {
      renderer = create(<>{Array.from({ length: 30 }, (_, index) => <Probe key={index} id={`tab-${index}`} />)}</>);
    });
    expect(requests).toHaveLength(0);
    visibility.visibilityState = "visible";
    await act(async () => { visibility.dispatchEvent(new Event("visibilitychange")); });
    expect(requests).toHaveLength(30);
    await act(async () => { visibility.dispatchEvent(new Event("visibilitychange")); });
    expect(requests).toHaveLength(30);
    await act(async () => { for (const request of requests) request.resolve("running"); });
    await act(async () => { renderer?.unmount(); });
    renderer = undefined;
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(requests).toHaveLength(30);
  } finally {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    Object.assign(globalThis, { document: previousDocument });
  }
});

test("输入让路期间推迟连接查询，交互结束后能恢复", async () => {
  const { pollInteractionReliefRef } = await import("../utils/adaptivePoll");
  const previousRelief = pollInteractionReliefRef.current;
  const previousDocument = globalThis.document;
  const visibility = new EventTarget() as EventTarget & { visibilityState: string };
  visibility.visibilityState = "visible";
  Object.assign(globalThis, { document: visibility });
  let typing = true;
  pollInteractionReliefRef.current = () => typing;
  try {
    await act(async () => { renderer = create(<Probe id="typing" />); });
    expect(requests).toHaveLength(0);
    await act(async () => { visibility.dispatchEvent(new Event("visibilitychange")); });
    expect(requests).toHaveLength(0);
    typing = false;
    await act(async () => { visibility.dispatchEvent(new Event("visibilitychange")); });
    expect(requests).toHaveLength(1);
    await act(async () => requests[0].resolve("ready"));
    expect(label).toBe("待命");
  } finally {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    Object.assign(globalThis, { document: previousDocument });
    pollInteractionReliefRef.current = previousRelief;
  }
});
