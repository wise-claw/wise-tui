import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MessagePart, ToolUsePart } from "../../types";
import {
  buildMergedTextGroups,
  buildProcessSteps,
  MessagePartsDisplay,
  partitionMessagePartGroups,
} from "./MessageParts";

const OVERRIDDEN_GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLButtonElement",
  "HTMLSpanElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "getComputedStyle",
  "ResizeObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let domWindow: Window | null = null;
let container: HTMLElement;
let root: Root | null = null;
let savedGlobals: Record<string, unknown> = {};

function makeTool(
  id: string,
  name: string,
  input: Record<string, unknown>,
  status: ToolUsePart["status"] = "completed",
): ToolUsePart {
  return {
    type: "tool_use",
    id,
    name,
    input,
    status,
  };
}

function makeEditTool(id: string, filePath: string): ToolUsePart {
  return {
    type: "tool_use",
    id,
    name: "Edit",
    input: {
      file_path: filePath,
      old_string: "compileSdkVersion = 36",
      new_string: "compileSdkVersion = 37",
    },
    status: "completed",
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

function renderParts(
  parts: MessagePart[],
  streaming = false,
  turnTiming?: { startedAt: number; completedAt: number | null },
): HTMLElement {
  act(() => {
    root?.render(
      <MessagePartsDisplay
        parts={parts}
        streaming={streaming}
        inlinePendingHint={false}
        turnTiming={turnTiming}
      />,
    );
  });
  return container;
}

describe("partitionMessagePartGroups", () => {
  test("纯文本消息不拆分执行过程", () => {
    const groups = buildMergedTextGroups([{ type: "text", text: "你好，这是纯文本回复。" }]);
    const partition = partitionMessagePartGroups(groups);
    expect(partition.processGroups).toHaveLength(0);
    expect(partition.trailingGroups).toHaveLength(1);
    expect(partition.activityGroupCount).toBe(0);
    expect(partition.hasFinalAnswer).toBe(false);
  });

  test("多步工具与过程说明拆分到 processGroups，末尾正文进入 trailingGroups", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Let me check package.json." },
      makeTool("t1", "Read", { file_path: "package.json" }),
      { type: "text", text: "Now running build." },
      makeTool("t2", "Bash", { command: "npm run android:apk" }),
      { type: "text", text: "打包成功。APK 位于 app-debug.apk。" },
    ];
    const groups = buildMergedTextGroups(parts);
    const partition = partitionMessagePartGroups(groups);
    expect(partition.processGroups).toHaveLength(4);
    expect(partition.trailingGroups).toHaveLength(1);
    expect(partition.activityGroupCount).toBe(2);
    expect(partition.processToolParts).toHaveLength(2);
    expect(partition.hasFinalAnswer).toBe(true);
  });
});

describe("buildProcessSteps", () => {
  test("将前置说明与紧随工具活动配对为独立步骤并标注编辑/错误/运行状态", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "检查项目配置" },
      makeTool("t1", "Read", { file_path: "package.json" }),
      { type: "text", text: "更新编译版本" },
      makeEditTool("t2", "android/variables.gradle"),
      { type: "text", text: "尝试构建" },
      makeTool("t3", "Bash", { command: "npm run android:apk" }, "error"),
      { type: "text", text: "重新构建中" },
      makeTool("t4", "Bash", { command: "npm run android:apk" }, "running"),
    ];
    const groups = buildMergedTextGroups(parts);
    const { processGroups } = partitionMessagePartGroups(groups);
    const steps = buildProcessSteps(processGroups);
    expect(steps).toHaveLength(4);
    expect(steps.map((s) => s.kind)).toEqual(["default", "edit", "error", "running"]);
    expect(steps[0]!.groups).toHaveLength(2);
    expect(steps[1]!.groups).toHaveLength(2);
  });
});

describe("MessagePartsDisplay 层级展示", () => {
  test("短流程（1-2 步）有最终回答时也默认折叠，展开后过程说明与最终回答应用不同层级类名", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "先检查 package.json 配置。" },
      makeTool("t1", "Read", { file_path: "package.json" }),
      { type: "text", text: "检查完成，配置正常。" },
    ];
    const host = renderParts(parts, false);
    expect(host.querySelector(".app-message-process--collapsed")).not.toBeNull();
    expect(host.querySelector(".app-message-answer--after-collapsed")).not.toBeNull();
    expect(host.querySelector(".app-message-part--final-answer")?.textContent).toContain("检查完成，配置正常。");

    const toggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle--collapsed");
    act(() => toggle?.click());
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    expect(host.querySelector(".app-message-process__body--rail")).not.toBeNull();
    expect(host.querySelector(".app-message-part--process-note")?.textContent).toContain("先检查 package.json 配置。");
    expect(host.querySelector(".app-message-answer--after-expanded")).not.toBeNull();
  });

  test("长已完成流程（多步 + 最终回答）默认折叠执行过程，保留编辑文件卡片并可展开查看", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1: check package.json" },
      makeTool("t1", "Read", { file_path: "package.json" }),
      { type: "text", text: "Step 2: check node" },
      makeTool("t2", "Bash", { command: "node -v" }),
      { type: "text", text: "Step 3: bump sdk" },
      makeEditTool("t3", "android/variables.gradle"),
      { type: "text", text: "Step 4: verify apk" },
      makeTool("t4", "Bash", { command: "ls app-debug.apk" }),
      { type: "text", text: "打包成功。APK 位于 android/app/build/outputs/apk/debug/app-debug.apk" },
    ];
    const host = renderParts(parts, false);

    // 默认折叠，直接突出最终回答，同时保留文件改动摘要卡
    expect(host.querySelector(".app-message-process--collapsed")).not.toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle--collapsed");
    expect(toggle).not.toBeNull();
    expect(toggle?.textContent).toContain("执行过程");
    expect(toggle?.textContent).toContain("4 步");
    expect(host.querySelector(".app-message-process__collapsed-edits")?.textContent).toContain("variables.gradle");
    expect(host.querySelector(".app-message-part--process-note")).toBeNull();
    expect(host.querySelector(".app-message-answer--after-collapsed")).not.toBeNull();
    expect(host.querySelector(".app-message-part--final-answer")?.textContent).toContain("打包成功");

    // 点击展开后可见完整过程时间轴与步骤节点
    act(() => toggle?.click());
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    expect(host.querySelectorAll(".app-message-process__step")).toHaveLength(4);
    expect(host.querySelectorAll(".app-message-process__step-dot")).toHaveLength(4);
    expect(host.querySelector(".app-message-process__step--edit")).not.toBeNull();
    expect(host.querySelectorAll(".app-message-part--process-note")).toHaveLength(4);

    // 再次点击可重新收起
    const expandedToggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle--expanded");
    act(() => expandedToggle?.click());
    expect(host.querySelector(".app-message-process--collapsed")).not.toBeNull();
  });

  test("流式长流程保持展开不自动折叠", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1" },
      makeTool("t1", "Read", { file_path: "a.ts" }),
      { type: "text", text: "Step 2" },
      makeTool("t2", "Bash", { command: "echo 2" }),
      { type: "text", text: "Step 3" },
      makeTool("t3", "Bash", { command: "echo 3" }),
      { type: "text", text: "Step 4" },
      makeTool("t4", "Bash", { command: "echo 4" }),
      { type: "text", text: "正在输出最终结论" },
    ];
    const host = renderParts(parts, true);
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    expect(host.querySelector(".app-message-process--collapsed")).toBeNull();
  });

  test("实时跑完的回合流式结束后默认折叠，用户展开过则保持展开", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1" },
      makeTool("t1", "Read", { file_path: "a.ts" }),
      { type: "text", text: "Step 2" },
      makeTool("t2", "Bash", { command: "echo 2" }),
      { type: "text", text: "安装完成，应用已启动。" },
    ];
    const host = renderParts(parts, true);
    expect(host.querySelector(".app-message-process--collapsed")).toBeNull();

    // 流式结束（同一组件实例更新）后默认折叠
    renderParts(parts, false);
    expect(host.querySelector(".app-message-process--collapsed")).not.toBeNull();

    // 用户显式展开后，后续更新保持展开
    const toggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle--collapsed");
    act(() => toggle?.click());
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    renderParts(parts, false);
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
  });

  test("流式执行中只展示最新一步（含处理消息与执行命令），显式展开后显示完整过程", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1" },
      makeTool("t1", "Read", { file_path: "a.ts" }),
      { type: "text", text: "Step 2" },
      makeTool("t2", "Bash", { command: "echo 2" }),
      { type: "text", text: "Step 3" },
      makeTool("t3", "Bash", { command: "echo 3" }, "running"),
    ];
    const host = renderParts(parts, true);
    // 头部仍统计全部步数，body 只渲染最新一步的处理说明与对应工具/命令，不叠加历史步骤
    expect(host.querySelector(".app-message-process__meta")?.textContent).toContain("3 步");
    const visibleNotes = host.querySelectorAll(".app-message-part--process-note");
    expect(visibleNotes).toHaveLength(1);
    expect(visibleNotes[0]?.textContent).toContain("Step 3");
    expect(host.textContent).not.toContain("Step 1");
    expect(host.textContent).not.toContain("Step 2");
    expect(host.textContent).toContain("Step 3");
    expect(host.textContent).toContain("echo 3");
    expect(host.querySelector(".app-message-process__hint")?.textContent).toBe("展开全部");

    // 显式展开后恢复完整过程时间轴
    const toggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle");
    act(() => toggle?.click());
    expect(host.querySelectorAll(".app-message-part--process-note")).toHaveLength(3);
    expect(host.textContent).toContain("Step 1");
    expect(host.textContent).toContain("Step 2");
    expect(host.textContent).toContain("Step 3");
    expect(host.querySelector(".app-message-process__hint")?.textContent).toBe("收起");

    // 正在执行中再次点击「收起」时，回到只展示当前执行步骤，不得把仍在执行的步骤隐藏掉
    act(() => toggle?.click());
    expect(host.querySelector(".app-message-process--collapsed")).toBeNull();
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    expect(host.querySelectorAll(".app-message-part--process-note")).toHaveLength(1);
    expect(host.textContent).not.toContain("Step 1");
    expect(host.textContent).not.toContain("Step 2");
    expect(host.textContent).toContain("Step 3");
    expect(host.textContent).toContain("echo 3");
    expect(host.querySelector(".app-message-process__step--running")).not.toBeNull();
    expect(host.querySelector(".app-message-process__hint")?.textContent).toBe("展开全部");

    // 后续流式推进到新步骤并最终结束有回答时，仍能看到最新运行步骤并在完成后默认折叠
    const nextParts: MessagePart[] = [
      ...parts.slice(0, -1),
      makeTool("t3", "Bash", { command: "echo 3" }, "completed"),
      { type: "text", text: "Step 4" },
      makeTool("t4", "Bash", { command: "echo 4" }, "running"),
    ];
    renderParts(nextParts, true);
    expect(host.textContent).toContain("Step 4");
    expect(host.textContent).toContain("echo 4");
    expect(host.querySelector(".app-message-process__step--running")).not.toBeNull();

    renderParts(
      [
        ...nextParts.slice(0, -1),
        makeTool("t4", "Bash", { command: "echo 4" }, "completed"),
        { type: "text", text: "全部执行完成。" },
      ],
      false,
    );
    expect(host.querySelector(".app-message-process--collapsed")).not.toBeNull();
    expect(host.querySelector(".app-message-process__hint")?.textContent).toBe("展开");
  });

  test("单步执行流式进入最终回答时已展示完整步骤，不显示多余的展开全部提示", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "先检查 README.md" },
      makeTool("t1", "Read", { file_path: "README.md" }),
      { type: "text", text: "正在整理最终结论…" },
    ];
    const host = renderParts(parts, true);
    expect(host.querySelectorAll(".app-message-part--process-note")).toHaveLength(1);
    expect(host.textContent).toContain("先检查 README.md");
    expect(host.textContent).toContain("README.md");
    expect(host.querySelector(".app-message-process__hint")?.textContent).toBe("收起");
  });

  test("仅有工具活动、没有最终回答时不自动折叠", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1" },
      makeTool("t1", "Read", { file_path: "a.ts" }),
      { type: "text", text: "Step 2" },
      makeTool("t2", "Bash", { command: "echo 2" }),
      { type: "text", text: "Step 3" },
      makeTool("t3", "Bash", { command: "echo 3" }),
      { type: "text", text: "Step 4" },
      makeTool("t4", "Bash", { command: "echo 4" }),
    ];
    const host = renderParts(parts, false);
    expect(host.querySelector(".app-message-process--expanded")).not.toBeNull();
    expect(host.querySelector(".app-message-process--collapsed")).toBeNull();
  });

  test("执行过程标题栏内展示本轮用时（折叠态与展开态均可见），纯文本回复展示轻提示用时", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "Step 1" },
      makeTool("t1", "Read", { file_path: "README.md" }),
      { type: "text", text: "Step 2" },
      makeEditTool("t2", "src/a.ts"),
      { type: "text", text: "Step 3" },
      makeTool("t3", "Bash", { command: "echo 3" }),
      { type: "text", text: "Step 4" },
      makeTool("t4", "Bash", { command: "echo 4" }),
      { type: "text", text: "已完成全部修改。" },
    ];
    const host = renderParts(parts, false, { startedAt: 1000, completedAt: 74000 });
    const toggle = host.querySelector<HTMLButtonElement>(".app-message-process__toggle");
    expect(toggle?.querySelector(".app-message-process__duration")?.textContent).toBe("用时 1分13秒");
    expect(host.querySelector(".app-message-turn-duration")).toBeNull();

    // 展开后用时仍保留在执行过程标题栏中
    act(() => toggle?.click());
    expect(host.querySelector(".app-message-process__duration")?.textContent).toBe("用时 1分13秒");

    // 纯文本回复（无执行过程栏）在末尾以轻提示展示用时
    renderParts([{ type: "text", text: "纯文本结论" }], false, { startedAt: 2000, completedAt: 14000 });
    expect(host.querySelector(".app-message-turn-duration__text")?.textContent).toBe("用时 12秒");
  });

  test("流式运行态保持单一清晰焦点：有工具旋转时不重复叠加用时旋转器，纯文本流式时由用时承接旋转指示", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "我来分析一下项目结构。" },
      makeTool("t1", "Read", { file_path: "README.md" }),
    ];
    const host = renderParts(parts, true, { startedAt: Date.now() - 5000, completedAt: null });

    // 末段工具组展示单一旋转器与扫光
    expect(host.querySelector(".app-tool-group-spinner")).not.toBeNull();
    expect(host.querySelector(".app-message-parts__tool-group-summary__label.app-status-text-shimmer")).not.toBeNull();
    // 末段过程节点处于运行态
    expect(host.querySelector(".app-message-process__step--running")).not.toBeNull();
    // 用时行保持克制，不叠第二个旋转器或跳动点
    expect(host.querySelector(".app-message-turn-duration--live")).not.toBeNull();
    expect(host.querySelector(".app-message-turn-duration__spinner")).toBeNull();
    expect(host.querySelector(".app-message-turn-duration--live .app-thinking-dots")).toBeNull();

    // 纯文本流式（无工具卡片）时，由用时行承接单一旋转器与扫光
    const textHost = renderParts(
      [{ type: "text", text: "正在整理结论..." }],
      true,
      { startedAt: Date.now() - 3000, completedAt: null },
    );
    expect(textHost.querySelector(".app-message-turn-duration__spinner")).not.toBeNull();
    expect(textHost.querySelector(".app-message-turn-duration__text.app-status-text-shimmer")).not.toBeNull();
  });

  test("单工具组 + 最终回答回合将用时嵌入工具组标题栏，不渲染悬空的独立用时行", () => {
    const parts: MessagePart[] = [
      makeTool("t1", "Read", { file_path: "/repo/src/a.ts" }),
      makeTool("t2", "Bash", { command: "bun test" }),
      { type: "text", text: "已完成检查。" },
    ];
    const host = renderParts(parts, false, { startedAt: 1000, completedAt: 160000 });
    expect(host.querySelector(".app-message-turn-duration")).toBeNull();
    const summaryAside = host.querySelector(
      ".app-message-parts__tool-group-summary__aside .app-message-process__duration",
    );
    expect(summaryAside?.textContent).toBe("用时 2分39秒");
  });
});
