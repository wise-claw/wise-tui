import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessageListRow } from "../../utils/claudeChatMessageListRows";
import { ChatMessageListVirtualBody } from "./ChatMessageListVirtualBody";

const OVERRIDDEN_GLOBAL_KEYS = [
  "window", "document", "HTMLElement", "HTMLDivElement", "HTMLButtonElement",
  "HTMLSpanElement", "Element", "Node", "Event", "MouseEvent",
  "getComputedStyle", "ResizeObserver", "requestAnimationFrame",
  "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
] as const;

let domWindow: Window | null = null;
let container: HTMLDivElement;
let root: Root | null = null;
let savedGlobals: Record<string, unknown> = {};

function makeUserRow(id: number, originalIndex: number, text: string): ChatMessageListRow {
  return {
    kind: "message",
    key: `${id}:${originalIndex}`,
    originalIndex,
    msg: {
      id,
      role: "user",
      content: text,
      parts: [{ type: "text", text }],
      timestamp: 1000 + originalIndex,
    },
    streamingThisBubble: false,
    mergedWithPrevious: false,
    toolUser: false,
  };
}

function makeAssistantRow(id: number, originalIndex: number, text: string): ChatMessageListRow {
  return {
    kind: "message",
    key: `${id}:${originalIndex}`,
    originalIndex,
    msg: {
      id,
      role: "assistant",
      content: text,
      parts: [{ type: "text", text }],
      timestamp: 2000 + originalIndex,
    },
    streamingThisBubble: false,
    mergedWithPrevious: false,
    toolUser: false,
  };
}

/** 模拟带局部状态的行内容，用来验证切会话时不会复用旧会话组件状态。 */
function StatefulRowBadge({ label }: { label: string }) {
  const [initialLabel] = useState(label);
  return <span data-initial-label={initialLabel}>{label}</span>;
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

describe("ChatMessageListVirtualBody cross-session isolation", () => {
  test("切到拥有相同 row.key（1:0|2:1）的新会话时不复用旧 DOM / 局部状态，且清空旧吸顶位移", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const sessionARows: ChatMessageListRow[] = [
      makeUserRow(1, 0, "会话A的问题"),
      makeAssistantRow(2, 1, "会话A的回复"),
    ];
    const sessionBRows: ChatMessageListRow[] = [
      makeUserRow(1, 0, "会话B的问题"),
      makeAssistantRow(2, 1, "会话B的回复"),
    ];

    const renderRow = (row: ChatMessageListRow) =>
      row.kind === "message" ? <StatefulRowBadge label={row.msg.content} /> : null;

    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={sessionARows}
            sessionId="session-A"
            listResetKey="session-A"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
          />
        </div>,
      );
    });

    const firstRowA = container.querySelector<HTMLElement>(".app-claude-messages-virtual-row--user-sticky");
    expect(firstRowA).not.toBeNull();
    // 模拟会话 A 吸顶交叠时留下的内联位移
    firstRowA!.style.transform = "translate3d(0, -48px, 0)";
    expect(firstRowA!.querySelector("[data-initial-label]")?.getAttribute("data-initial-label")).toBe("会话A的问题");

    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={sessionBRows}
            sessionId="session-B"
            listResetKey="session-B"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
          />
        </div>,
      );
    });

    const firstRowB = container.querySelector<HTMLElement>(".app-claude-messages-virtual-row--user-sticky");
    expect(firstRowB).not.toBeNull();
    // 必须是全新 DOM 节点与全新 React 子树，不能把会话 A 的 transform 或组件初态串给会话 B
    expect(firstRowB).not.toBe(firstRowA);
    expect(firstRowB!.style.transform).toBe("");
    expect(firstRowB!.classList.contains("app-claude-messages-virtual-row--user-sticky-active")).toBe(true);
    expect(firstRowB!.querySelector("[data-initial-label]")?.getAttribute("data-initial-label")).toBe("会话B的问题");
  });

  test("从无吸顶行的会话切到同 key 序列（1:0|2:1）但含用户消息的会话时仍正确激活吸顶", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const sessionARows: ChatMessageListRow[] = [
      makeAssistantRow(1, 0, "仅助手消息"),
      makeAssistantRow(2, 1, "第二条助手消息"),
    ];
    const sessionBRows: ChatMessageListRow[] = [
      makeUserRow(1, 0, "我的消息"),
      makeAssistantRow(2, 1, "助手回复"),
    ];
    const renderRow = (row: ChatMessageListRow) =>
      row.kind === "message" ? <span>{row.msg.content}</span> : null;

    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={sessionARows}
            sessionId="session-no-user"
            listResetKey="session-no-user"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
          />
        </div>,
      );
    });
    expect(container.querySelector(".app-claude-messages-virtual-row--user-sticky")).toBeNull();

    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={sessionBRows}
            sessionId="session-with-user"
            listResetKey="session-with-user"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
          />
        </div>,
      );
    });
    const stickyB = container.querySelector<HTMLElement>(".app-claude-messages-virtual-row--user-sticky");
    expect(stickyB).not.toBeNull();
    expect(stickyB!.classList.contains("app-claude-messages-virtual-row--user-sticky-active")).toBe(true);
  });

  test("rows 引用不变但回调 prop 变化导致连续重建 sticky 行时，不丢失 user-sticky-active", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const rows: ChatMessageListRow[] = [
      makeUserRow(1, 0, "第一条我的消息"),
      makeAssistantRow(2, 1, "助手回复"),
    ];
    const renderRow = (row: ChatMessageListRow) =>
      row.kind === "message" ? <span>{row.msg.content}</span> : null;

    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={rows}
            sessionId="session-stable-rows"
            listResetKey="session-stable-rows"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
            onReplayUserMessage={() => {}}
          />
        </div>,
      );
    });

    const stickyRow = container.querySelector<HTMLElement>(".app-claude-messages-virtual-row--user-sticky");
    expect(stickyRow).not.toBeNull();
    expect(stickyRow!.classList.contains("app-claude-messages-virtual-row--user-sticky-active")).toBe(true);

    // 传入新的回调引用但保持 rows 引用不变：element 缓存失效会重建 <div className={rowClassName}>，
    // 若 useLayoutEffect 依赖未感知连续重建，React 会覆写 className 并抹掉 user-sticky-active。
    act(() => {
      root?.render(
        <div ref={scrollRef}>
          <ChatMessageListVirtualBody
            rows={rows}
            sessionId="session-stable-rows"
            listResetKey="session-stable-rows"
            scrollContainerRef={scrollRef}
            renderRow={renderRow}
            onReplayUserMessage={() => {}}
          />
        </div>,
      );
    });

    const stickyRowAfter = container.querySelector<HTMLElement>(".app-claude-messages-virtual-row--user-sticky");
    expect(stickyRowAfter).toBe(stickyRow);
    expect(stickyRowAfter!.classList.contains("app-claude-messages-virtual-row--user-sticky-active")).toBe(true);
  });
});
