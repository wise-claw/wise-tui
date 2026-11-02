import { describe, expect, test } from "bun:test";
import { mergeContextFileMentions } from "../utils/serializeClaudePrompt";
import { buildClaudeComposerSendPayload } from "./claudeComposerPrompt";
import { buildCursorComposerSendPayload } from "./cursorComposerPrompt";

const quote = { type: "file" as const, path: "", key: "quote:1", quoteText: "第一行\n第二行" };

describe("消息引用附件", () => {
  test("与文件上下文一起序列化，保留引用全文", () => {
    expect(mergeContextFileMentions("请解释", [quote, { type: "file", path: "a.ts", key: "file" }]))
      .toBe("请解释 @a.ts\n\n> 第一行\n> 第二行");
  });
  test("Claude 和 Cursor 的发送内容包含引用，Claude 消息气泡也保留引用", async () => {
    const opts = { prompt: [{ type: "text" as const, text: "请解释" }], contextItems: [quote], images: [], repositoryPath: "/tmp" };
    const claude = await buildClaudeComposerSendPayload({ ...opts, userBubbleMain: "请解释" });
    const cursor = await buildCursorComposerSendPayload(opts);
    expect(claude.outbound).toContain("> 第一行\n> 第二行");
    expect(claude.userBubblePrompt).toContain("> 第一行\n> 第二行");
    expect(cursor.outbound).toContain("> 第一行\n> 第二行");
  });
});
