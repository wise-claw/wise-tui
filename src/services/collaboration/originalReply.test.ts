import { expect, test } from "bun:test";
import { collabOriginalReply } from "./executionBridge";

test("returns final assistant text verbatim, including whitespace and code", () => {
  const reply = "  完整回答\n\n```ts\nconst value = 1;\n```\n  ";
  expect(collabOriginalReply([
    { role: "user", content: "原始问题" },
    { role: "assistant", content: "中间进度" },
    { role: "system", content: "内部结果摘要" },
    { role: "assistant", content: reply },
    { role: "system", content: "执行结束" },
  ])).toBe(reply);
});

test("does not reuse an old reply or system output for an unanswered turn", () => {
  expect(collabOriginalReply([
    { role: "assistant", content: "上一轮回答" },
    { role: "user", content: "本轮问题" },
    { role: "system", content: "工具和内部状态" },
    { role: "assistant", content: "   " },
  ])).toBeNull();
});

test("strips intermediate pre-tool narration when assistant message has tool_use parts", () => {
  expect(collabOriginalReply([
    { role: "user", content: "为 album 仓库添加智能体" },
    {
      role: "assistant",
      content: "I'll explore the workspace first.\n\nLet me inspect the CLI.\n\n已完成。album 仓库智能体已创建。",
      parts: [
        { type: "text", text: "I'll explore the workspace first." },
        { type: "tool_use", id: "t1", name: "Bash", input: {}, status: "completed" },
        { type: "text", text: "Let me inspect the CLI." },
        { type: "tool_use", id: "t2", name: "Bash", input: {}, status: "completed" },
        { type: "text", text: "已完成。album 仓库智能体已创建。" },
      ],
    },
  ])).toBe("已完成。album 仓库智能体已创建。");
});
