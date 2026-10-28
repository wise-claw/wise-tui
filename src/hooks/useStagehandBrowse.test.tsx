import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { message } from "antd";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import * as service from "../services/stagehandBrowse";
import { resetStagehandBrowseRuntimeForTests } from "../stores/stagehandBrowseRuntimeStore";
import { useStagehandBrowse } from "./useStagehandBrowse";

let config: service.StagehandStartOptions;
let hook!: ReturnType<typeof useStagehandBrowse>;
let renderer: ReactTestRenderer | undefined;
let previousActEnvironment: boolean | undefined;
const spies: Array<ReturnType<typeof spyOn>> = [];
let save: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
function Harness() { hook = useStagehandBrowse(); return null; }

beforeEach(() => {
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  previousActEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  resetStagehandBrowseRuntimeForTests();
  config = { env: "browserbase", browserbaseProjectId: "project-existing", cdpUrl: "9222" };
  spies.push(spyOn(service, "probeStagehandBrowse").mockResolvedValue({ sidecarReady: true, cliAvailable: true, skillInstalled: true } as service.StagehandBrowseProbe));
  spies.push(spyOn(service, "readStagehandDaemonStatus").mockResolvedValue({ running: false, url: null, title: null, pageCount: 0, authSummary: null, cookieCount: 0 }));
  spies.push(spyOn(service, "loadStagehandBrowseConfig").mockImplementation(async () => ({ ...config })));
  spies.push(spyOn(service, "loadStagehandBrowseLatestReport").mockResolvedValue({ found: false } as service.StagehandBrowseLatestReport));
  save = spyOn(service, "saveStagehandBrowseConfig").mockImplementation(async (input) => { config = { ...input }; return config; });
  errors = spyOn(message, "error").mockImplementation(() => (() => {}) as never);
  spies.push(save, errors, spyOn(message, "success").mockImplementation(() => (() => {}) as never));
});
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  for (const spy of spies.splice(0)) spy.mockRestore();
  resetStagehandBrowseRuntimeForTests();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});
async function mount() { await act(async () => { renderer = create(<Harness />); }); }

describe("browser settings persistence", () => {
  test("preserves an existing cloud project and inactive CDP address when switching modes", async () => {
    await mount();
    expect(hook.browserbaseProjectId).toBe("project-existing");
    await act(async () => hook.setEnv("local"));
    await act(async () => hook.saveConfig());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ env: "local", browserbaseProjectId: "project-existing", cdpUrl: "9222" }));
  });

  test("saves edited project IDs without adding a required field to local mode", async () => {
    await mount();
    await act(async () => hook.setBrowserbaseProjectId("  project-updated  "));
    await act(async () => hook.saveConfig());
    expect(config.browserbaseProjectId).toBe("project-updated");
    expect(hook.dirty).toBe(false);
  });

  test("normalizes a CDP port before persistence", async () => {
    await mount();
    await act(async () => hook.setEnv("cdp"));
    await act(async () => hook.saveConfig());
    expect(config.cdpUrl).toBe("http://127.0.0.1:9222");
  });

  test("refresh does not resurrect a cloud project removed from configuration", async () => {
    await mount();
    config = { ...config, browserbaseProjectId: undefined };
    await act(async () => hook.refresh());
    expect(hook.browserbaseProjectId).toBe("");
  });

  test("rejects invalid active CDP settings before overwriting saved configuration", async () => {
    await mount();
    await act(async () => { hook.setEnv("cdp"); hook.setCdpUrl(""); });
    await act(async () => hook.saveConfig());
    expect(save).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalled();
    expect(hook.dirty).toBe(true);
    expect(config.browserbaseProjectId).toBe("project-existing");
  });
  test("defaults automatic updates on and persists an explicit opt-out", async () => {
    await mount();
    expect(hook.autoUpdate).toBe(true);
    await act(async () => hook.setAutoUpdate(false));
    await act(async () => hook.saveConfig());
    expect(config.autoUpdate).toBe(false);
    await act(async () => hook.refresh());
    expect(hook.autoUpdate).toBe(false);
  });

  test("manual update surfaces failures and clears its busy state", async () => {
    const update = spyOn(service, "updateStagehandBrowse").mockResolvedValue({ ok: false, stdout: "", stderr: "运行时正在使用", exitCode: 1 });
    spies.push(update);
    await mount();
    await act(async () => hook.updateRuntime());
    expect(errors).toHaveBeenCalledWith("运行时正在使用");
    expect(hook.busy).toBe(false);
  });

});
