import { expect, test } from "bun:test";
import type { ClaudeMessage } from "../../types";
import { composerNextPrompt } from "./composerNextPrompt";

function message(id: number, role: ClaudeMessage["role"], content: string): ClaudeMessage {
  return { id, role, content, timestamp: id, parts: [{ type: "text", text: content }] };
}

function turn(reply: string) {
  return {
    id: "session",
    status: "completed" as const,
    messages: [message(1, "user", "打包应用"), message(2, "assistant", reply)],
  };
}

test("uses the first proposed action under a Markdown heading, ahead of generic verification", () => {
  const action = "将新版覆盖安装到现有应用目录，并重新启动 NoSleep。";
  const session = turn("测试通过。\n### **下一步建议**\n\n1. " + action + "\n2. 检查启动日志。");
  expect(composerNextPrompt(session)?.prompt).toBe(action);
  expect(composerNextPrompt(turn("已构建。下一步可以启动 `NoSleep`。"))?.prompt).toBe("启动 NoSleep。");
  expect(composerNextPrompt(turn("如果你愿意，我可以帮你检查启动日志。"))?.prompt).toBe("检查启动日志。");
  expect(composerNextPrompt(turn("Follow-up: Run the startup tests."))?.prompt).toBe("Run the startup tests.");
});

test("uses local evidence when the assistant omitted an explicit next step", () => {
  expect(composerNextPrompt(turn("已生成 [NoSleep.app](/out/NoSleep.app)。"))?.prompt).toContain("启动新版 NoSleep");
  expect(composerNextPrompt(turn("构建成功，产物在 out/Demo.app。还没有替换 /Applications 中的旧版。"))?.prompt)
    .toBe("将新版覆盖安装到现有应用目录，并重新启动 Demo。");
  expect(composerNextPrompt(turn("已完成修改，但测试未通过。"))?.prompt).toContain("定位失败原因");
  expect(composerNextPrompt(turn("已完成修改，无需后续操作。"))).toBeNull();
  expect(composerNextPrompt(turn("已修复。尚未运行相关测试。"))?.prompt).toContain("运行本次改动相关的测试");
  expect(composerNextPrompt(turn("测试均通过。"))?.prompt).toContain("边界情况");
  expect(composerNextPrompt(turn("你好，有什么可以帮你？"))).toBeNull();
});

test("requires a successful turn and keeps dismissal keys distinct across sessions and turns", () => {
  const session = turn("下一步：检查启动日志。");
  for (const status of ["running", "connecting", "cancelled", "error", "idle"] as const) {
    expect(composerNextPrompt({ ...session, status })).toBeNull();
  }
  const current = composerNextPrompt(session)!;
  expect(composerNextPrompt({ ...session, id: "other" })?.key).not.toBe(current.key);
  const idle = composerNextPrompt({ ...session, status: "idle", turnTiming: { startedAt: 5, completedAt: 6 } });
  expect(idle?.prompt).toBe(current.prompt);
  expect(idle?.key).not.toBe(current.key);
  session.messages.push(message(3, "system", "Claude 轮次失败：连接断开"));
  expect(composerNextPrompt(session)).toBeNull();
});

test("does not reuse an old turn, reasoning, or pre-tool progress", () => {
  const session = turn("下一步：检查启动日志。");
  session.messages.push(message(3, "user", "先等一下"));
  expect(composerNextPrompt(session)).toBeNull();
  const final = message(4, "assistant", "下一步：执行旧任务");
  final.parts.push(
    { type: "tool_use", id: "t", name: "Read", input: {}, output: "下一步：继续旧任务", status: "completed" },
    { type: "reasoning", text: "下一步：处理隐藏任务" },
  );
  session.messages.push(final);
  expect(composerNextPrompt(session)).toBeNull();
  final.parts.push({ type: "text", text: "下一步：确认最新状态。" });
  expect(composerNextPrompt(session)?.prompt).toBe("确认最新状态。");
});

test("ignores code, quotations, commands and markup that could change composer behavior", () => {
  for (const reply of [
    "> 下一步：检查启动日志。",
    "  ```md\n下一步：检查启动日志。\n  ```",
    "~~~\n下一步：检查启动日志。",
    "下一步：/clear",
    "下一步：@团队 继续处理",
    "下一步：<img src=x>",
    "下一步：打包应用",
  ]) expect(composerNextPrompt(turn(reply))).toBeNull();
});
