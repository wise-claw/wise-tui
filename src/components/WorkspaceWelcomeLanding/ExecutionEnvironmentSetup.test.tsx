import { afterEach, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DetectedAgent } from "../../types/detectedAgent";

const agent = (available: boolean): DetectedAgent => ({ id: "claude", kind: "claude", name: "Claude Code", command: "claude", available, backend: "cli", detectedAt: "" });
const refresh = mock(async () => [agent(false)]);
const install = mock(async () => [agent(true)]);
const save = mock(async (_engine: string) => {});
mock.module("../../services/agentRegistry", () => ({ refreshAgents: refresh, installBuiltinAgent: install }));
mock.module("../../services/wiseDefaultConfigStore", () => ({ loadDefaultExecutionEngineFromStore: async () => "claude", saveDefaultExecutionEngineToStore: save }));
mock.module("../ClaudeConfigDirPanel/CursorSdkConfigModal", () => ({ CursorSdkConfigModal: () => null }));
mock.module("antd", () => ({
  Button: (props: any) => <button {...props} />,
  Select: (_props: any) => null,
  Tag: ({ children }: any) => <span>{children}</span>,
  Alert: ({ message }: any) => <p>{message}</p>,
}));
const { ExecutionEnvironmentSetup } = await import("./ExecutionEnvironmentSetup");
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  refresh.mockReset(); refresh.mockImplementation(async () => [agent(false)]);
  install.mockClear(); save.mockClear();
});

test("missing environments keep repository actions blocked until installation and rescan succeed", async () => {
  const ready = mock((_value: boolean) => {});
  await act(async () => { renderer = create(<ExecutionEnvironmentSetup onReadyChange={ready} />); });
  expect(ready.mock.calls.at(-1)?.[0]).toBe(false);
  expect(save).not.toHaveBeenCalled();
  refresh.mockImplementation(async () => [agent(true)]);
  const button = renderer!.root.findAllByType("button").find(node => node.props.children === "安装")!;
  await act(async () => { await button.props.onClick(); });
  expect(install).toHaveBeenCalledWith("claude");
  expect(save).toHaveBeenCalledWith("claude");
  expect(ready.mock.calls.at(-1)?.[0]).toBe(true);
});

test("an installed environment becomes ready after saving the default", async () => {
  refresh.mockImplementation(async () => [agent(true)]);
  const ready = mock((_value: boolean) => {});
  await act(async () => { renderer = create(<ExecutionEnvironmentSetup onReadyChange={ready} />); });
  expect(save).toHaveBeenCalledWith("claude");
  expect(ready.mock.calls.at(-1)?.[0]).toBe(true);
});

test("detection failure leaves the welcome gate closed", async () => {
  refresh.mockImplementation(async () => { throw new Error("探测失败"); });
  const ready = mock((_value: boolean) => {});
  await act(async () => { renderer = create(<ExecutionEnvironmentSetup onReadyChange={ready} />); });
  expect(ready.mock.calls.at(-1)?.[0]).toBe(false);
  expect(save).not.toHaveBeenCalled();
});
