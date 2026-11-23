import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClaudeSession } from "../../types";
import {
  WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE,
  type ApplyComposerCommonPhraseDetail,
} from "../../constants/composerCommonPhraseEvents";
import { ClaudeChatMessagesPane } from "./ClaudeChatMessagesPane";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "DocumentFragment",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "CustomEvent",
  "getComputedStyle",
  "ResizeObserver",
  "MutationObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;

const emptySession: ClaudeSession = {
  id: "session-empty-1",
  claudeSessionId: null,
  repositoryPath: "/Users/sjl/Documents/github/wise-tui",
  repositoryName: "wise-tui",
  model: "",
  status: "idle",
  messages: [],
  createdAt: 1,
  pendingPrompt: "",
};

beforeEach(() => {
  for (const key of DOM_KEYS) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await domWindow.happyDOM.abort();
  for (const key of DOM_KEYS) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

test("空会话展示仓库与引擎上下文徽章以及 4 张快捷开场卡片，点击填入、点发送直发", async () => {
  const received: ApplyComposerCommonPhraseDetail[] = [];
  const onPhrase = (event: Event) => {
    received.push((event as CustomEvent<ApplyComposerCommonPhraseDetail>).detail);
  };
  window.addEventListener(WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE, onPhrase);

  try {
    await act(async () =>
      root.render(
        <ClaudeChatMessagesPane
          session={emptySession}
          messagesScrollRef={createRef<HTMLDivElement>()}
          messageListNavRef={createRef()}
          showListEndThinkingHint={false}
          fullTranscriptLoading={false}
          onMessagesBlur={() => {}}
          onNavigateMessage={() => {}}
          onFullTranscriptStart={() => {}}
          onFullTranscriptEnd={() => {}}
          sessionExecutionEngine="antigravity"
        />,
      ),
    );

    const contextChip = container.querySelector<HTMLButtonElement>(".app-claude-messages-empty__context-chip");
    expect(contextChip).toBeTruthy();
    expect(contextChip?.textContent).toContain("wise-tui");
    expect(contextChip?.textContent).toContain("Antigravity CLI");

    const starterBtns = container.querySelectorAll<HTMLButtonElement>(".app-claude-messages-empty__starter");
    expect(starterBtns).toHaveLength(4);

    await act(async () => {
      starterBtns[0]!.click();
    });
    expect(received).toHaveLength(1);
    expect(received[0]!.sessionId).toBe("session-empty-1");
    expect(received[0]!.phrase.action).toBe("insert");
    expect(received[0]!.phrase.text).toContain("「wise-tui」");

    const sendBtn = container.querySelector<HTMLButtonElement>(".app-claude-messages-empty__starter-send")!;
    await act(async () => {
      sendBtn.click();
    });
    expect(received).toHaveLength(2);
    expect(received[1]!.phrase.action).toBe("send");
  } finally {
    window.removeEventListener(WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE, onPhrase);
  }
});

test("空会话快捷键胶囊可直接点击触发新建、终端与搜索回调", async () => {
  let newSessionCalls = 0;
  let terminalCalls = 0;
  let searchCalls = 0;

  await act(async () =>
    root.render(
      <ClaudeChatMessagesPane
        session={emptySession}
        messagesScrollRef={createRef<HTMLDivElement>()}
        messageListNavRef={createRef()}
        showListEndThinkingHint={false}
        fullTranscriptLoading={false}
        onMessagesBlur={() => {}}
        onNavigateMessage={() => {}}
        onFullTranscriptStart={() => {}}
        onFullTranscriptEnd={() => {}}
        sessionExecutionEngine="antigravity"
        onCreateNewSession={() => { newSessionCalls += 1; }}
        onToggleTerminal={() => { terminalCalls += 1; }}
        onOpenSearch={() => { searchCalls += 1; }}
      />,
    ),
  );

  const shortcutBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>(".app-claude-messages-empty__shortcut-btn"),
  );
  const findByText = (label: string) =>
    shortcutBtns.find((btn) => btn.textContent?.includes(label))!;

  await act(async () => {
    findByText("新建").click();
    findByText("终端").click();
    findByText("搜索").click();
  });

  expect(newSessionCalls).toBe(1);
  expect(terminalCalls).toBe(1);
  expect(searchCalls).toBe(1);
});

test("多屏伴生窗格不展示开场卡片，保持紧凑", async () => {
  await act(async () =>
    root.render(
      <ClaudeChatMessagesPane
        session={emptySession}
        messagesScrollRef={createRef<HTMLDivElement>()}
        messageListNavRef={createRef()}
        showListEndThinkingHint={false}
        fullTranscriptLoading={false}
        onMessagesBlur={() => {}}
        onNavigateMessage={() => {}}
        onFullTranscriptStart={() => {}}
        onFullTranscriptEnd={() => {}}
        messageListProfile="companion"
        sessionExecutionEngine="antigravity"
      />,
    ),
  );

  expect(container.querySelectorAll(".app-claude-messages-empty__starter")).toHaveLength(0);
});
