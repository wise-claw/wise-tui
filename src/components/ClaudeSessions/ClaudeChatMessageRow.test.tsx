import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClaudeMessage } from "../../types";
import { ClaudeChatMessageRow } from "./ClaudeChatMessageRow";

/** 回归测试：主聊天（chat 变体）用户消息 hover 操作按钮必须渲染，不能整行缺失。 */

const OVERRIDDEN_GLOBAL_KEYS = [
  "window", "document", "HTMLElement", "HTMLDivElement", "HTMLUListElement",
  "HTMLLIElement", "HTMLButtonElement", "HTMLSpanElement", "Element", "Node",
  "Event", "MouseEvent", "getComputedStyle", "ResizeObserver", "requestAnimationFrame",
  "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
] as const;

let domWindow: Window | null = null;
let container: HTMLElement;
let root: Root | null = null;
let savedGlobals: Record<string, unknown> = {};

function makeUserMessage(text: string): ClaudeMessage {
  return {
    id: 1,
    role: "user",
    content: text,
    parts: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

beforeEach(() => {
  savedGlobals = {};
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    savedGlobals[key] = (globalThis as unknown as Record<string, unknown>)[key];
  }
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  domWindow = new Window({ url: "http://localhost/" });
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as unknown as Record<string, unknown>)[key] =
      (domWindow as unknown as Record<string, unknown>)[key];
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    (globalThis as unknown as Record<string, unknown>)[key] = savedGlobals[key];
  }
  savedGlobals = {};
  domWindow = null;
});

function renderRow(msg: ClaudeMessage, onReplayUserMessage?: (prompt: string) => void): HTMLElement {
  act(() => {
    root?.render(
      <ClaudeChatMessageRow
        sessionId="session-1"
        msg={msg}
        streamingThisBubble={false}
        mergedWithPrevious={false}
        toolUser={false}
        onReplayUserMessage={onReplayUserMessage}
      />,
    );
  });
  return container;
}

describe("ClaudeChatMessageRow 用户消息 hover 操作按钮", () => {
  test("用户消息渲染 floating 操作区（复制 / 填入输入框）", () => {
    const host = renderRow(makeUserMessage("支持通过对话在智能体目录增加 skill。"));
    const actions = host.querySelector(".app-claude-message-floating-actions");
    expect(actions).not.toBeNull();
    expect(actions?.querySelector('[aria-label="复制消息"]')).not.toBeNull();
    expect(actions?.querySelector('[aria-label="填入会话输入框并聚焦"]')).not.toBeNull();
  });

  test("提供回放回调时用户消息渲染「再次执行」按钮", () => {
    const host = renderRow(makeUserMessage("再次执行这条指令"), () => {});
    expect(host.querySelector('[aria-label="再次执行"]')).not.toBeNull();
  });

  test("助手消息不渲染 hover 操作按钮", () => {
    const msg: ClaudeMessage = {
      id: 2,
      role: "assistant",
      content: "这是助手回复。",
      parts: [{ type: "text", text: "这是助手回复。" }],
      timestamp: Date.now(),
    };
    const host = renderRow(msg);
    expect(host.querySelector(".app-claude-message-floating-actions")).toBeNull();
    expect(host.querySelector(".app-claude-message-quick-commands")).toBeNull();
  });

  test("助手提示运行斜杠命令时渲染一键执行按钮", () => {
    const msg: ClaudeMessage = {
      id: 3,
      role: "assistant",
      content: "Not logged in · Please run /login",
      parts: [{ type: "text", text: "Not logged in · Please run /login" }],
      timestamp: Date.now(),
    };
    const host = renderRow(msg);
    const btn = host.querySelector<HTMLButtonElement>(".app-claude-message-quick-cmd-btn");
    expect(btn).not.toBeNull();
    expect(btn?.textContent?.trim()).toBe("执行 /login");
  });
});