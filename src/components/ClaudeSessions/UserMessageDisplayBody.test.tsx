import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClaudeMessage } from "../../types";
import { UserMessageDisplayBody } from "./UserMessageDisplayBody";

/** 回归测试：用户消息里的 `@文件` 引用按 Codex 桌面端语义高亮，正文保持纯文本。 */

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

function renderMessage(text: string): HTMLElement {
  act(() => {
    root?.render(<UserMessageDisplayBody msg={makeUserMessage(text)} />);
  });
  return container;
}

function refTexts(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll(".app-claude-user-message-at-ref")).map(
    (el) => el.textContent ?? "",
  );
}

describe("UserMessageDisplayBody @引用高亮", () => {
  test("把 @文件引用渲染成高亮 token，正文其余部分保持原文", () => {
    const text = "@phases/00-setup/docs/en.md 翻译为中文，并切换原文件";
    const host = renderMessage(text);
    expect(refTexts(host)).toEqual(["@phases/00-setup/docs/en.md"]);
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toBe(text);
  });

  test("多条引用都高亮，且不在正文里插入多余字符", () => {
    const text = "对比 @/repo/a.ts 与 @src/b.ts";
    const host = renderMessage(text);
    expect(refTexts(host)).toEqual(["@/repo/a.ts", "@src/b.ts"]);
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toBe(text);
  });

  test("邮箱 / URL 中的 @ 不算引用", () => {
    const text = "联系 a@b.com 或见 https://example.com/@user";
    const host = renderMessage(text);
    expect(refTexts(host)).toEqual([]);
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toBe(text);
  });
});

describe("UserMessageDisplayBody 附件展示", () => {
  test("图片附件渲染为可点击预览的缩略图，不再只显示附件数量", () => {
    const host = renderMessage("[附图 /tmp/demo.png]");
    expect(host.querySelectorAll(".app-claude-user-message-image-attachment").length).toBe(1);
    expect(host.querySelector(".app-claude-user-message-image-attachments")).not.toBeNull();
    expect(host.querySelector(".app-claude-user-message-attachments")).toBeNull();
  });

  test("多图附件逐张渲染缩略图，不额外插入文字说明", () => {
    const host = renderMessage("[附图 /tmp/a.png]\n[附图 /tmp/b.png]");
    expect(host.querySelectorAll(".app-claude-user-message-image-attachment").length).toBe(2);
    expect(host.querySelector(".app-claude-user-message-image-attachments")?.textContent).toBe("");
  });

  test("Composer 附图：@路径 格式同样渲染缩略图", () => {
    const host = renderMessage("看一下\n\n附图：@/tmp/demo.png");
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toBe("看一下");
    expect(host.querySelectorAll(".app-claude-user-message-image-attachment").length).toBe(1);
  });

  test("Composer 附图：同一行多个 @路径 逐张渲染缩略图", () => {
    const host = renderMessage("看一下\n\n附图：@/tmp/a.png @/tmp/b.png");
    expect(host.querySelectorAll(".app-claude-user-message-image-attachment").length).toBe(2);
  });

  test("非图片附件仍显示数量", () => {
    const host = renderMessage("[附图 /tmp/report.pdf]");
    expect(host.querySelector(".app-claude-user-message-attachments")?.textContent).toBe("1 个附件");
    expect(host.querySelector(".app-claude-user-message-image-attachments")).toBeNull();
  });

  test("图片与非图片附件同时存在时分别展示", () => {
    const host = renderMessage("[附图 /tmp/demo.png]\n[附图 /tmp/report.pdf]");
    expect(host.querySelectorAll(".app-claude-user-message-image-attachment").length).toBe(1);
    expect(host.querySelector(".app-claude-user-message-attachments")?.textContent).toBe("1 个附件");
  });

  test("视频、音频与流程图附件渲染为可展开预览的标签", () => {
    const host = renderMessage(
      "[附图 /tmp/demo.mp4]\n[附图 /tmp/voice.mp3]\n[附图 /tmp/arch.mmd]",
    );
    const chips = host.querySelectorAll<HTMLButtonElement>(".app-claude-user-message-media-chip");
    expect(chips.length).toBe(3);
    expect(host.querySelector(".app-claude-user-message-attachments")).toBeNull();

    act(() => { chips[0]!.click(); });
    expect(host.querySelector(".app-markdown-video")).not.toBeNull();

    act(() => { chips[1]!.click(); });
    expect(host.querySelector(".app-markdown-audio")).not.toBeNull();

    act(() => { chips[2]!.click(); });
    expect(host.querySelector(".app-markdown-mermaid-file")).not.toBeNull();

    act(() => { chips[2]!.click(); });
    expect(host.querySelector(".app-claude-user-message-media-preview")).toBeNull();
  });

  test("compactText 意外为空且无附件时回退展示原文，不出现空白用户气泡", () => {
    const host = renderMessage("<command-name>/review</command-name>");
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toContain("/review");
  });
});

describe("UserMessageDisplayBody 多行消息折叠", () => {
  test("多行消息默认折叠为单行预览并显示展开全文，点击后恢复完整内容", async () => {
    const text = "❯\n bun run tauri:dev\n\n$ tauri dev\n/bin/bash: tauri: command not found";
    const host = renderMessage(text);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(
      host.querySelector(".app-claude-user-message-collapsible--truncated"),
    ).not.toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>(
      ".app-claude-user-message-collapsible__toggle",
    );
    expect(toggle?.textContent).toBe("展开全文");
    expect(host.querySelector(".app-claude-user-message-plain")?.textContent).toContain(
      "bun run tauri:dev",
    );
    act(() => toggle?.click());
    expect(
      host.querySelector(".app-claude-user-message-collapsible--expanded"),
    ).not.toBeNull();
    expect(host.querySelector(".app-claude-user-message-collapsible__toggle")?.textContent).toBe(
      "收起",
    );
  });
});
