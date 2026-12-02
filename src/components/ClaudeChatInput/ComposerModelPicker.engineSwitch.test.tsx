import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../../types";

const CODEX_CATALOG = [
  { id: "gpt-5.6-astra", displayName: "GPT-5.6-Astra", provider: "openai" },
  { id: "deepseek-flash", displayName: "Deepseek-V4.1-Flash", provider: "deepseek" },
];
const CODEBUDDY_CATALOG = [
  { id: "hy4flash-free", displayName: "Hy4 Flash", description: "x0.00 credits" },
  { id: "deepseek-v4.1-flash", displayName: "Deepseek-V4.1-Flash · WorkBuddy AI" },
];
const CURSOR_CATALOG = [
  { id: "auto", displayName: "Auto" },
  { id: "composer-2.5", displayName: "Composer 2.5" },
];
const OPENCODE_CATALOG = [
  { id: "anthropic/claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", providerId: "anthropic" },
];

const invokeMock = mock(async (cmd: string) => {
  if (cmd === "get_claude_model_profile_store") {
    return {
      profiles: [],
      activeProfileId: null,
      activeCodexProfileId: null,
      activeOpencodeProfileId: null,
      effectiveModel: null,
      effectiveCodexModel: "deepseek-flash",
      effectiveOpencodeModel: null,
    };
  }
  if (cmd === "codex_list_models") return CODEX_CATALOG;
  if (cmd === "codebuddy_list_models") return CODEBUDDY_CATALOG;
  if (cmd === "cursor_list_models") return CURSOR_CATALOG;
  if (cmd === "opencode_list_models") return OPENCODE_CATALOG;
  if (cmd === "antigravity_list_models") return [];
  return null;
});

mock.module("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  isTauri: () => false,
}));

mock.module("../ClaudeSessions/ClaudeModelTopbarPanel", () => ({
  ClaudeModelTopbarPanel: () => null,
}));

import { ComposerModelPicker } from "./ComposerModelPicker";
import { useComposerModelSelection } from "../../hooks/useComposerModelSelection";
import { seedModelProfileStoreCache } from "../../stores/modelProfileStoreCache";
import {
  resetExecutionEngineModelListsForTests,
  saveCachedCodebuddyModels,
  saveCachedCodexModels,
  saveCachedCursorModels,
  saveCachedOpencodeModels,
} from "../../services/executionEngineModelListCache";
import {
  getCachedExecutionEngineDefaultModel,
  resetExecutionEngineModelDefaultsForTests,
  saveExecutionEngineDefaultModel,
} from "../../services/executionEngineModelDefaults";
import { resolveEngineSwitchComposerModel } from "../../utils/newSessionComposerDefaults";

const GLOBAL_KEYS = ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "navigator"] as const;

let descriptors: Array<PropertyDescriptor | undefined>;
let dom: Window;
let root: Root;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSession(engine: SessionExecutionEngine, model: string): ClaudeSession {
  return {
    id: "switch-session",
    claudeSessionId: "switch-session",
    repositoryPath: "/repo",
    repositoryName: "repo",
    executionEngine: engine,
    model,
    status: "idle",
    messages: [],
    createdAt: 0,
    pendingPrompt: "",
  } as ClaudeSession;
}

function EngineSwitchHost({
  initialEngine,
  initialModel,
  syncSessionModelOnEngineSwitch = true,
}: {
  initialEngine: SessionExecutionEngine;
  initialModel: string;
  syncSessionModelOnEngineSwitch?: boolean;
}) {
  const [engine, setEngine] = useState<SessionExecutionEngine>(initialEngine);
  const [session, setSession] = useState<ClaudeSession>(() => makeSession(initialEngine, initialModel));
  const [model, setModel] = useComposerModelSelection(session.id, engine, session.model);

  const onModelChange = useCallback(
    (next: string, opts?: { persistDefault?: boolean }) => {
      setModel(next);
      if (next.trim() && opts?.persistDefault !== false) {
        void saveExecutionEngineDefaultModel(engine, next);
      }
      setSession((prev) => (prev.model === next ? prev : { ...prev, model: next }));
    },
    [engine, setModel],
  );

  const switchTo = (nextEngine: SessionExecutionEngine) => {
    if (syncSessionModelOnEngineSwitch) {
      const nextModel = resolveEngineSwitchComposerModel(nextEngine, session.model, engine);
      setSession((prev) => ({ ...prev, executionEngine: nextEngine, model: nextModel }));
    }
    setEngine(nextEngine);
  };

  return (
    <div>
      <span className="host-engine">{engine}</span>
      <span className="host-model">{model}</span>
      <button type="button" className="to-codex" onClick={() => switchTo("codex-rpc")}>codex</button>
      <button type="button" className="to-codebuddy" onClick={() => switchTo("codebuddy")}>codebuddy</button>
      <button type="button" className="to-cursor" onClick={() => switchTo("cursor")}>cursor</button>
      <button type="button" className="to-opencode" onClick={() => switchTo("opencode")}>opencode</button>
      <button type="button" className="to-antigravity" onClick={() => switchTo("antigravity")}>antigravity</button>
      <ComposerModelPicker
        session={session}
        sessionExecutionEngine={engine}
        model={model}
        onModelChange={onModelChange}
      />
    </div>
  );
}

function hostModel(): string {
  return dom.document.querySelector(".host-model")?.textContent?.trim() ?? "";
}

function clickButton(selector: string): Promise<void> {
  const btn = dom.document.querySelector(selector) as HTMLElement | null;
  expect(btn).toBeTruthy();
  return act(async () => {
    btn!.click();
    await sleep(40);
  });
}

async function clickModel(label: string): Promise<void> {
  const trigger = dom.document.querySelector(".app-composer-model-picker__select") as HTMLElement | null;
  expect(trigger).toBeTruthy();
  await act(async () => {
    trigger!.click();
    await sleep(40);
  });
  const items = Array.from(dom.document.querySelectorAll(".ant-dropdown-menu-item")) as HTMLElement[];
  const target = items.find((item) => item.textContent?.includes(label));
  expect(target).toBeTruthy();
  await act(async () => {
    target!.click();
    await sleep(40);
  });
}

beforeEach(async () => {
  descriptors = GLOBAL_KEYS.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  dom = new Window();
  for (const key of Object.getOwnPropertyNames(dom)) {
    if (key in globalThis) continue;
    try {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        get: () => (dom as unknown as Record<string, unknown>)[key],
      });
    } catch {
      /* ignore */
    }
  }
  for (const [key, value] of [
    ["window", dom],
    ["document", dom.document],
    ["IS_REACT_ACT_ENVIRONMENT", true],
    ["navigator", dom.navigator],
    ["getComputedStyle", dom.getComputedStyle.bind(dom)],
  ] as const) {
    Object.defineProperty(globalThis, key as string, { configurable: true, value });
  }
  dom.document.body.innerHTML = "";
  root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")));
  seedModelProfileStoreCache(null);
  resetExecutionEngineModelListsForTests();
  resetExecutionEngineModelDefaultsForTests();
  globalThis.localStorage?.clear?.();
  await saveCachedCodexModels(CODEX_CATALOG);
  await saveCachedCodebuddyModels(CODEBUDDY_CATALOG);
  await saveCachedCursorModels(CURSOR_CATALOG);
  await saveCachedOpencodeModels(OPENCODE_CATALOG);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
  GLOBAL_KEYS.forEach((key, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(globalThis, key, { configurable: true, value: descriptor.value });
    else Reflect.deleteProperty(globalThis, key);
  });
});

describe("切换执行环境同步切换到各环境最后选择的模型", () => {
  test("在 codex / CodeBuddy / Cursor / OpenCode / Antigravity 之间切换时各自恢复最后选择的模型", async () => {
    await act(async () => {
      root.render(<EngineSwitchHost initialEngine="codex-rpc" initialModel="gpt-5.6-astra" />);
      await sleep(40);
    });
    await clickModel("GPT-5.6-Astra");
    expect(hostModel()).toBe("gpt-5.6-astra");

    await clickButton(".to-codebuddy");
    await clickModel("Hy4 Flash");
    expect(hostModel()).toBe("hy4flash-free");

    await clickButton(".to-cursor");
    await clickModel("Composer 2.5");
    expect(hostModel()).toBe("composer-2.5");

    await clickButton(".to-opencode");
    await clickModel("Claude Sonnet 4.5");
    expect(hostModel()).toBe("anthropic/claude-sonnet-4-5");

    await clickButton(".to-antigravity");
    await clickModel("Gemini 4 Neon (High)");
    expect(hostModel()).toBe("gemini-4-neon-high");

    // 切回各执行环境：应分别切回各自最后选择的模型，而不是残留上一个环境的模型或回落档案
    await clickButton(".to-codex");
    expect(hostModel()).toBe("gpt-5.6-astra");

    await clickButton(".to-codebuddy");
    expect(hostModel()).toBe("hy4flash-free");

    await clickButton(".to-cursor");
    expect(hostModel()).toBe("composer-2.5");

    await clickButton(".to-opencode");
    expect(hostModel()).toBe("anthropic/claude-sonnet-4-5");

    await clickButton(".to-antigravity");
    expect(hostModel()).toBe("gemini-4-neon-high");
  });

  test("多屏/滞后场景下 session.model 未同步更新时，切环境仍立即切到目标环境最后选择的模型且不污染默认配置", async () => {
    await saveExecutionEngineDefaultModel("codex-rpc", "gpt-5.6-astra");
    await saveExecutionEngineDefaultModel("codebuddy", "hy4flash-free");
    await saveExecutionEngineDefaultModel("cursor", "composer-2.5");

    await act(async () => {
      root.render(
        <EngineSwitchHost
          initialEngine="codebuddy"
          initialModel="hy4flash-free"
          syncSessionModelOnEngineSwitch={false}
        />,
      );
      await sleep(40);
    });
    expect(hostModel()).toBe("hy4flash-free");

    await clickButton(".to-codex");
    expect(hostModel()).toBe("gpt-5.6-astra");
    expect(getCachedExecutionEngineDefaultModel("codex-rpc")).toBe("gpt-5.6-astra");
    expect(getCachedExecutionEngineDefaultModel("codebuddy")).toBe("hy4flash-free");

    await clickButton(".to-cursor");
    expect(hostModel()).toBe("composer-2.5");
    expect(getCachedExecutionEngineDefaultModel("cursor")).toBe("composer-2.5");

    await clickButton(".to-codebuddy");
    expect(hostModel()).toBe("hy4flash-free");
  });
});
