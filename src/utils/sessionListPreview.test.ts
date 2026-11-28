import { describe, expect, test } from "bun:test";
import type { ClaudeMessage, ClaudeSession } from "../types";
import { PAGE_DEVELOPMENT_VERIFICATION_PROMPT } from "./pageDevelopmentVerificationPrompt";
import {
  deriveSessionListPreviewFromMessages,
  resolveSessionListPreviewSource,
  retainSessionListPreviewOnMessageDrop,
} from "./sessionListPreview";

function userMsg(text: string, id = 1): ClaudeMessage {
  return {
    id,
    role: "user",
    content: text,
    parts: [{ type: "text", text }],
    timestamp: id,
  };
}

function session(partial: Partial<ClaudeSession> & Pick<ClaudeSession, "messages">): ClaudeSession {
  return {
    id: "s1",
    claudeSessionId: "s1",
    repositoryPath: "/r",
    repositoryName: "r",
    model: "sonnet",
    status: "completed",
    createdAt: 1,
    pendingPrompt: "",
    ...partial,
  };
}

describe("sessionListPreview", () => {
  test("Wise execution context stays out of titles from messages and truncated disk previews", () => {
    expect(deriveSessionListPreviewFromMessages([userMsg(`你好\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`)])).toBe("你好");
    expect(resolveSessionListPreviewSource(session({ messages: [], diskPreview: "你好\n<wise-page-development-verification>\n规则" }))).toBe("你好");
    expect(resolveSessionListPreviewSource(session({ messages: [], diskPreview: PAGE_DEVELOPMENT_VERIFICATION_PROMPT, threadName: "会话" }))).toBe("会话");
  });

  test("deriveSessionListPreviewFromMessages prefers first user text", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("每个项目的新建会话、分屏打开"),
        { id: 2, role: "assistant", content: "好的", parts: [], timestamp: 2 },
      ]),
    ).toBe("每个项目的新建会话、分屏打开");
  });

  test("extracts core description instead of engine summary or attachment envelope", () => {
    const request = "会话列表展示我发送的信息。".repeat(40) + "\n第二行也要完整保留。";
    const envelope = "# Files mentioned by the user:\n\n## screenshot.png: /tmp/screenshot.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\n" + request;
    expect(resolveSessionListPreviewSource(session({ messages: [userMsg(envelope)], threadName: "引擎生成的摘要", diskPreview: "旧标题..." }))).toBe("会话列表展示我发送的信息");
  });

  test("trims trailing pasted-data lead-in and polite fillers to keep core intent", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("通过桌面控制打开wps生成一个表格，将下述内容整理到表格中：\n1. 项目A\n2. 项目B"),
      ]),
    ).toBe("通过桌面控制打开wps生成一个表格");
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("请帮我排查登录接口 500 错误，日志如下：\n2026-11-28 ERROR timeout"),
      ]),
    ).toBe("排查登录接口 500 错误");
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("请执行以下任务：优化侧边栏选中态\n\n任务ID：t1\n角色：前端"),
      ]),
    ).toBe("优化侧边栏选中态");
  });

  test("skips low-information greetings and bare slash commands when later user message has core task", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("你好", 1),
        userMsg("/workflows", 2),
        userMsg("清空wps表格，重新用computer use来一次", 3),
      ]),
    ).toBe("清空wps表格，重新用computer use来一次");
    expect(
      deriveSessionListPreviewFromMessages([userMsg("你好", 1)]),
    ).toBe("你好");
  });

  test("strips fenced code blocks, leading slash command, and section labels", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("```json\n{\"a\":1}\n```\n需求：\n支持导出会话为 Markdown"),
      ]),
    ).toBe("支持导出会话为 Markdown");
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("/autopilot 修复工作区切换闪烁"),
      ]),
    ).toBe("修复工作区切换闪烁");
  });

  test("deriveSessionListPreviewFromMessages reads parts when content empty", () => {
    const msg: ClaudeMessage = {
      id: 1,
      role: "user",
      content: "",
      parts: [{ type: "text", text: "来自 parts 的标题" }],
      timestamp: 1,
    };
    expect(deriveSessionListPreviewFromMessages([msg])).toBe("来自 parts 的标题");
  });

  test("代码审查 harness prompt 不上屏，改用工具会话标签", () => {
    const prompt = "你是 Wise 内置的代码审查引擎（对标 Cursor Bugbot 的本地审查体验）。\n只审查真实缺陷";
    expect(deriveSessionListPreviewFromMessages([userMsg(prompt)])).toBe("代码审查");
    expect(
      resolveSessionListPreviewSource(session({ messages: [], diskPreview: prompt })),
    ).toBe("代码审查");
  });

  test("resolveSessionListPreviewSource falls back to diskPreview", () => {
    expect(
      resolveSessionListPreviewSource(
        session({ messages: [], diskPreview: "磁盘预览标题" }),
      ),
    ).toBe("磁盘预览标题");
  });

  test("threadName is only used when there is no user bubble", () => {
    expect(
      resolveSessionListPreviewSource(
        session({ messages: [], threadName: "优化搜索速度", diskPreview: "" }),
      ),
    ).toBe("优化搜索速度");
  });

  test("strips 附图 path so workspace title is the sent prompt", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        userMsg("图中有什么\n\n附图：@/Users/sjl/.wise/composer-images/wise/demo.png"),
      ]),
    ).toBe("图中有什么");
  });

  test("无用户气泡时优先 diskPreview，避免助手中段污染侧栏", () => {
    expect(
      resolveSessionListPreviewSource(
        session({
          messages: [
            {
              id: 2,
              role: "assistant",
              content: "）- **系统能力**：macOS 语音/麦克风",
              parts: [],
              timestamp: 2,
            },
          ],
          diskPreview: "分析项目有哪些功能",
        }),
      ),
    ).toBe("分析项目有哪些功能");
  });

  test("助手预览会去掉 markdown 加粗标记", () => {
    expect(
      deriveSessionListPreviewFromMessages([
        {
          id: 2,
          role: "assistant",
          content: "**系统能力**：macOS 语音",
          parts: [],
          timestamp: 2,
        },
      ]),
    ).toBe("系统能力：macOS 语音");
  });

  test("retainSessionListPreviewOnMessageDrop locks title before eviction", () => {
    expect(
      retainSessionListPreviewOnMessageDrop(
        session({ messages: [userMsg("侧栏应保留此标题")] }),
      ),
    ).toBe("侧栏应保留此标题");
    expect(
      retainSessionListPreviewOnMessageDrop(
        session({ messages: [userMsg("忽略")], diskPreview: "已有预览" }),
      ),
    ).toBe("已有预览");
  });

  test("retainSessionListPreviewOnMessageDrop 不把尾部窗口的中段消息当标题", () => {
    expect(
      retainSessionListPreviewOnMessageDrop(
        session({
          messages: [userMsg("LT_CHANGED,\n  WISE_COMPOSER_FOOTER_CHROME_DEFAULT_CHANGED,")],
          diskTranscriptPartial: true,
        }),
      ),
    ).toBeUndefined();
  });

  test("尾部窗口里仍能读出的用户原话要留下，避免侧栏变成新会话", () => {
    expect(
      retainSessionListPreviewOnMessageDrop(
        session({
          messages: [userMsg("运行久了多个会话会卡")],
          diskTranscriptPartial: true,
        }),
      ),
    ).toBe("运行久了多个会话会卡");
  });
});
