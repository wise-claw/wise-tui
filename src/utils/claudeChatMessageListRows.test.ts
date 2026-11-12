import { describe, expect, test } from "bun:test";
import type { ClaudeMessage } from "../types";
import { sessionMessagesFromJsonlLines } from "./sessionMessagesMemory";
import {
  buildChatMessageListRows,
  buildChatMessageListRowsWithFolded,
  foldChatMessagesForList,
  shouldShowListEndThinkingHint,
  tryPatchChatMessageListRowsTail,
} from "./claudeChatMessageListRows";

function msg(partial: Partial<ClaudeMessage> & Pick<ClaudeMessage, "id" | "role">): ClaudeMessage {
  return {
    id: partial.id,
    role: partial.role,
    content: partial.content ?? "",
    timestamp: partial.timestamp ?? Date.now(),
    parts: partial.parts,
  };
}

describe("shouldShowListEndThinkingHint", () => {
  test("shows when running and last message is user", () => {
    expect(
      shouldShowListEndThinkingHint([msg({ id: 1, role: "user", content: "hi" })], "running"),
    ).toBe(true);
  });

  test("hides when idle", () => {
    expect(
      shouldShowListEndThinkingHint([msg({ id: 1, role: "user", content: "hi" })], "idle"),
    ).toBe(false);
  });

  test("hides when running but turn already failed with system notice", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "assistant", content: "partial" }),
          msg({ id: 3, role: "system", content: "Claude 轮次失败: tool parse failed" }),
        ],
        "running",
      ),
    ).toBe(false);
  });

  test("hides when last assistant is streaming non-empty reasoning (preview already indicates thinking)", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({
            id: 2,
            role: "assistant",
            parts: [{ type: "reasoning", text: "让我想想这个问题" }],
          }),
        ],
        "running",
      ),
    ).toBe(false);
  });

  test("hides when last assistant reasoning is blank (inline 思考中 card covers it)", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({
            id: 2,
            role: "assistant",
            parts: [{ type: "reasoning", text: "   " }],
          }),
        ],
        "running",
      ),
    ).toBe(false);
  });

  test("renders blank-reasoning assistant message as a message row (icon + 思考中 in content)", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hi" }),
      msg({
        id: 2,
        role: "assistant",
        parts: [{ type: "reasoning", text: "   " }],
      }),
    ];
    const showListEndThinkingHint = shouldShowListEndThinkingHint(messages, "running");
    expect(showListEndThinkingHint).toBe(false);
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "running",
      showListEndThinkingHint,
    });
    expect(rows.map((row) => (row.kind === "message" ? row.msg.id : row.kind))).toEqual([1, 2]);
    expect(rows[1]!.kind === "message" && rows[1]!.streamingThisBubble).toBe(true);
  });

  test("shows when last assistant's final renderable part is text (not reasoning)", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({
            id: 2,
            role: "assistant",
            parts: [
              { type: "reasoning", text: "思考完毕" },
              { type: "text", text: "答案是" },
            ],
          }),
        ],
        "running",
      ),
    ).toBe(true);
  });

  test("shows when trailing engine「执行中」system noise follows user (Codex/Cursor/OpenCode/Qoder)", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "system", content: "Codex 执行中（新会话，模型：默认）…" }),
        ],
        "running",
      ),
    ).toBe(true);
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "system", content: "Cursor Agent 执行中…" }),
        ],
        "running",
      ),
    ).toBe(true);
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "system", content: "OpenCode 执行中（续接会话，模型：默认）…" }),
        ],
        "running",
      ),
    ).toBe(true);
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "system", content: "Qoder CLI 执行中（新会话，模型：auto）…" }),
        ],
        "running",
      ),
    ).toBe(true);
  });

  test("still hides when blank-reasoning assistant is followed by engine running noise", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({
            id: 2,
            role: "assistant",
            parts: [{ type: "reasoning", text: "" }],
          }),
          msg({ id: 3, role: "system", content: "Cursor Agent 执行中…" }),
        ],
        "running",
      ),
    ).toBe(false);
  });
});

describe("buildChatMessageListRows", () => {
  test("skips empty assistant noise and appends thinking hint", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hello" }),
      msg({ id: 2, role: "assistant", content: "no response requested." }),
      msg({ id: 3, role: "assistant", content: "world" }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "running",
      showListEndThinkingHint: true,
    });
    expect(rows.map((r) => r.kind)).toEqual(["message", "message", "thinking-hint"]);
    expect(rows[0]!.kind === "message" && rows[0]!.msg.id).toBe(1);
    expect(rows[1]!.kind === "message" && rows[1]!.streamingThisBubble).toBe(true);
  });

  test("skips assistant rows with no visible body", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "开始" }),
      msg({ id: 2, role: "assistant", content: "", parts: [{ type: "text", text: "" }] }),
      msg({
        id: 3,
        role: "system",
        content: "InputValidationError: EnterPlanMode failed",
      }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => (row.kind === "message" ? row.msg.id : row.kind))).toEqual([1, 3]);
  });

  test("coalesces consecutive assistant rows into one bubble", () => {
    const messages = [
      msg({ id: 1, role: "assistant", content: "a" }),
      msg({ id: 2, role: "assistant", content: "b" }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    // 助手分段在 fold 阶段已 coalesce，列表只保留一条，不再产生 merged 行。
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === "message" && rows[0]!.mergedWithPrevious).toBe(false);
  });

  test("keeps consecutive user messages as separate bubbles", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "你好" }),
      msg({ id: 2, role: "user", content: "你好" }),
      msg({ id: 3, role: "user", content: "你好" }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows).toHaveLength(3);
    // 每条用户消息都要独立成组：否则第二条起会失去用户消息卡片样式。
    expect(rows.map((row) => (row.kind === "message" ? row.mergedWithPrevious : null))).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("folds absorbed tool_result user rows before building list rows", () => {
    const messages = [
      msg({
        id: 1,
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool_use",
            id: "toolu_task_3",
            name: "TaskUpdate",
            input: { taskId: "3" },
            status: "completed",
          },
        ],
      }),
      msg({
        id: 2,
        role: "user",
        content: "Updated task #3 status",
        parts: [
          {
            type: "tool_use",
            id: "toolu_task_3",
            name: "",
            input: {},
            output: "Updated task #3 status",
            status: "completed",
          },
        ],
      }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === "message" && rows[0]!.msg.role).toBe("assistant");
    const part = rows[0]!.kind === "message" ? rows[0]!.msg.parts[0] : null;
    expect(part).toMatchObject({
      type: "tool_use",
      name: "TaskUpdate",
      output: "Updated task #3 status",
    });
  });

  test("idle rebuild survives interrupted Write with null input", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "edit", timestamp: 10 }),
      msg({
        id: 2,
        role: "assistant",
        content: "partial",
        timestamp: 11,
        parts: [
          {
            type: "tool_use",
            id: "w-null",
            name: "Write",
            status: "running",
            input: null as unknown as Record<string, unknown>,
            output: "",
          },
          { type: "text", text: "partial" },
        ],
      }),
    ];
    expect(() =>
      buildChatMessageListRows(messages, {
        sessionStatus: "idle",
        showListEndThinkingHint: false,
      }),
    ).not.toThrow();
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows.map((r) => r.kind)).toEqual(["message", "message"]);
  });

  test("shows a file summary for actual changes recorded after a shell command", () => {
    const messages: ClaudeMessage[] = [
      { id: 1, role: "user", content: "追加 hello", timestamp: 10 },
      { id: 2, role: "assistant", content: "已完成", timestamp: 11, parts: [{ type: "text", text: "已完成" }] },
      { id: 3, role: "assistant", content: "", timestamp: 12, parts: [
        { type: "tool_use", id: "snapshot", name: "wise_turn_file_changes", status: "completed", input: { changes: [
          { filePath: "/repo/upload.sh", addedLineCount: 1, removedLineCount: 0 },
        ] }, output: "" },
      ] },
    ];
    const rows = buildChatMessageListRows(messages, { sessionStatus: "completed", showListEndThinkingHint: false });
    const summary = rows.find((row) => row.kind === "files-changed-summary");
    expect(summary?.kind === "files-changed-summary" && summary.files[0]?.fileName).toBe("upload.sh");
    expect(rows.filter((row) => row.kind === "message")).toHaveLength(2);
  });

  test("appends files-changed-summary after idle turn with file edits", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "edit", timestamp: 10 }),
      msg({
        id: 2,
        role: "assistant",
        content: "done",
        timestamp: 11,
        parts: [
          {
            type: "tool_use",
            id: "w1",
            name: "Write",
            status: "completed",
            input: { file_path: "/repo/a.ts", content: "x\ny" },
            output: "",
          },
          { type: "text", text: "done" },
        ],
      }),
    ];
    const idleRows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(idleRows.map((r) => r.kind)).toEqual(["message", "message", "files-changed-summary"]);
    expect(idleRows[2]!.kind === "files-changed-summary" && idleRows[2]!.files[0]!.fileName).toBe(
      "a.ts",
    );

    const runningRows = buildChatMessageListRows(messages, {
      sessionStatus: "running",
      showListEndThinkingHint: false,
    });
    expect(runningRows.map((r) => r.kind)).toEqual(["message", "message"]);
  });

  test("coalesces consecutive tool-only assistant rows into one tool group row", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "look" }),
      msg({
        id: 2,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r1",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/a.tsx" },
            output: "a",
          },
        ],
      }),
      msg({
        id: 3,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r2",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/b.tsx" },
            output: "b",
          },
        ],
      }),
      msg({
        id: 4,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "b1",
            name: "Bash",
            status: "completed",
            input: { command: "ls" },
            output: "ok",
          },
        ],
      }),
      msg({
        id: 5,
        role: "assistant",
        parts: [{ type: "text", text: "看到了这些文件" }],
      }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    // 连续 assistant（含工具 + 正文）先合并成一条消息，再渲染为单气泡。
    expect(rows.map((r) => r.kind)).toEqual(["message", "message"]);
    expect(rows[1]!.kind === "message" && rows[1]!.msg.id).toBe(2);
    expect(
      rows[1]!.kind === "message" &&
        rows[1]!.msg.parts.filter((p) => p.type === "tool_use").map((p) => (p as { id: string }).id),
    ).toEqual(["r1", "r2", "b1"]);
    expect(
      rows[1]!.kind === "message" &&
        rows[1]!.msg.parts.some((p) => p.type === "text" && p.text === "看到了这些文件"),
    ).toBe(true);
  });

  test("keeps tool and text parts in one assistant bubble when fragmented across jsonl lines", () => {
    const messages = [
      msg({
        id: 1,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r1",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/a.tsx" },
            output: "a",
          },
        ],
      }),
      msg({
        id: 2,
        role: "assistant",
        parts: [{ type: "text", text: "中间说明" }],
      }),
      msg({
        id: 3,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r2",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/b.tsx" },
            output: "b",
          },
        ],
      }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === "message" && rows[0]!.msg.parts.map((p) => p.type)).toEqual([
      "tool_use",
      "text",
      "tool_use",
    ]);
  });

  test("coalesces consecutive assistant text fragments into one message row", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "你好" }),
      msg({ id: 2, role: "assistant", parts: [{ type: "text", text: "会话已初始化" }] }),
      msg({ id: 3, role: "assistant", parts: [{ type: "text", text: "，当前状态如下：" }] }),
      msg({ id: 4, role: "assistant", parts: [{ type: "text", text: "？例如" }] }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
    });
    expect(rows.map((r) => r.kind)).toEqual(["message", "message"]);
    expect(rows[1]!.kind === "message" && rows[1]!.msg.content).toContain("会话已初始化，当前状态如下：");
    expect(rows[1]!.kind === "message" && rows[1]!.msg.content).toContain("？例如");
  });
});

describe("tryPatchChatMessageListRowsTail", () => {
  test("reuses prefix rows when only the last message changes", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hello" }),
      msg({ id: 2, role: "assistant", content: "world" }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: true };
    const initialRows = buildChatMessageListRows(messages, options);
    const prevFolded = foldChatMessagesForList(messages);
    const nextMessages = [
      messages[0]!,
      msg({ id: 2, role: "assistant", content: "world!" }),
    ];
    const patched = tryPatchChatMessageListRowsTail(
      messages,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    expect(patched).not.toBeNull();
    expect(patched!.rows[0]).toBe(initialRows[0]);
    expect(patched!.rows[1]!.kind === "message" && patched!.rows[1]!.msg.content).toBe("world!");
    expect(patched!.rows.map((row) => row.kind)).toEqual(["message", "message", "thinking-hint"]);
  });

  test("keeps a snapshot summary after reloading the persisted transcript", () => {
    const lines = [
      JSON.stringify({ type: "user", timestamp: 1000, message: { role: "user", content: "修改文件" } }),
      JSON.stringify({ type: "assistant", timestamp: 1001, message: { role: "assistant", content: [{ type: "text", text: "完成" }] } }),
      JSON.stringify({ type: "assistant", timestamp: 1002, message: { role: "assistant", content: [{
        type: "tool_use", id: "snapshot", name: "wise_turn_file_changes", status: "completed",
        input: { changes: [{ filePath: "/repo/upload.sh", addedLineCount: 1, removedLineCount: 0 }] },
      }] } }),
    ];
    const { messages } = sessionMessagesFromJsonlLines(lines, { tailRequestLines: 20, fullTranscript: true });
    const rows = buildChatMessageListRows(messages, { sessionStatus: "completed", showListEndThinkingHint: false });
    const summary = rows.find((row) => row.kind === "files-changed-summary");
    expect(summary?.kind === "files-changed-summary" && summary.files[0]?.fileName).toBe("upload.sh");
  });

  test("does not drop a completed turn file summary when the last message updates", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "追加 hello", timestamp: 10 }),
      msg({ id: 2, role: "assistant", content: "完成", parts: [
        { type: "text", text: "完成" },
        { type: "tool_use", id: "snapshot", name: "wise_turn_file_changes", status: "completed", input: { changes: [
          { filePath: "/repo/upload.sh", addedLineCount: 1, removedLineCount: 0 },
        ] }, output: "" },
      ] }),
    ];
    const options = { sessionStatus: "completed" as const, showListEndThinkingHint: false };
    const previous = buildChatMessageListRowsWithFolded(messages, options);
    expect(previous.rows.some((row) => row.kind === "files-changed-summary")).toBe(true);
    const next = [messages[0]!, { ...messages[1]!, timestamp: messages[1]!.timestamp + 1 }];
    const patched = tryPatchChatMessageListRowsTail(messages, next, previous.rows, options, previous.folded);
    const rows = patched?.rows ?? buildChatMessageListRows(next, options);
    expect(rows.some((row) => row.kind === "files-changed-summary")).toBe(true);
  });

  test("builds a summary when a snapshot arrives after completion", () => {
    const user = msg({ id: 1, role: "user", content: "修改文件", timestamp: 10 });
    const reply = msg({ id: 2, role: "assistant", content: "完成", parts: [{ type: "text", text: "完成" }] });
    const previousMessages = [user, reply];
    const options = { sessionStatus: "completed" as const, showListEndThinkingHint: false };
    const previous = buildChatMessageListRowsWithFolded(previousMessages, options);
    const next = [user, { ...reply, parts: [...reply.parts!, {
      type: "tool_use" as const, id: "snapshot", name: "wise_turn_file_changes", status: "completed" as const,
      input: { changes: [{ filePath: "/repo/upload.sh", addedLineCount: 1, removedLineCount: 0 }] }, output: "",
    }] }];
    const patched = tryPatchChatMessageListRowsTail(previousMessages, next, previous.rows, options, previous.folded);
    const rows = patched?.rows ?? buildChatMessageListRows(next, options);
    expect(rows.some((row) => row.kind === "files-changed-summary")).toBe(true);
  });

  test("retains earlier file summaries as a later turn appends assistant output", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "修改文件", timestamp: 10 }),
      msg({ id: 2, role: "assistant", content: "完成", parts: [
        { type: "text", text: "完成" },
        { type: "tool_use", id: "snapshot", name: "wise_turn_file_changes", status: "completed", input: { changes: [
          { filePath: "/repo/upload.sh", addedLineCount: 1, removedLineCount: 0 },
        ] }, output: "" },
      ] }),
      msg({ id: 3, role: "user", content: "继续", timestamp: 20 }),
      msg({ id: 4, role: "assistant", content: "正在处理" }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const previous = buildChatMessageListRowsWithFolded(messages, options);
    expect(previous.rows.filter((row) => row.kind === "files-changed-summary")).toHaveLength(1);
    const next = [...messages, msg({ id: 5, role: "assistant", content: "继续处理" })];
    const patched = tryPatchChatMessageListRowsTail(messages, next, previous.rows, options, previous.folded);
    const rows = patched?.rows ?? buildChatMessageListRows(next, options);
    expect(rows.filter((row) => row.kind === "files-changed-summary")).toHaveLength(1);
  });

  test("returns null when a prefix message reference changes", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hello" }),
      msg({ id: 2, role: "assistant", content: "world" }),
    ];
    const options = { sessionStatus: "idle" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(messages, options);
    const nextMessages = [
      msg({ id: 1, role: "user", content: "hello!" }),
      messages[1]!,
    ];
    expect(
      tryPatchChatMessageListRowsTail(messages, nextMessages, initialRows, options),
    ).toBeNull();
  });

  test("returns null when message count changes", () => {
    const messages = [msg({ id: 1, role: "user", content: "hello" })];
    const options = { sessionStatus: "idle" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(messages, options);
    const nextMessages = [
      messages[0]!,
      msg({ id: 2, role: "assistant", content: "world" }),
    ];
    expect(
      tryPatchChatMessageListRowsTail(messages, nextMessages, initialRows, options),
    ).toBeNull();
  });

  test("early-returns same rows and folded when messages reference unchanged", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hello" }),
      msg({ id: 2, role: "assistant", content: "world" }),
    ];
    const options = { sessionStatus: "idle" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(messages, options);
    const prevFolded = foldChatMessagesForList(messages);
    const patched = tryPatchChatMessageListRowsTail(
      messages,
      messages,
      initialRows,
      options,
      prevFolded,
    );
    expect(patched).not.toBeNull();
    expect(patched!.rows).toHaveLength(initialRows.length);
    expect(patched!.rows[0]).toBe(initialRows[0]);
    expect(patched!.folded).toEqual(prevFolded);
  });

  test("incremental fold reuses prefix folded refs and equals full fold", () => {
    // 前缀引用全相同、仅末条 assistant 内容变（流式典型场景）：走末条换尾增量快路径。
    // 注意：连续 assistant 会被 coalesce，故快路径用例保持「user + 单条 assistant」。
    const userMsg = msg({ id: 1, role: "user", content: "请帮我重构" });
    const prevMessages = [
      userMsg,
      msg({ id: 2, role: "assistant", content: "正在分析" }),
    ];
    const nextMessages = [
      userMsg,
      msg({ id: 2, role: "assistant", content: "正在分析代码结构" }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(prevMessages, options);
    const prevFolded = foldChatMessagesForList(prevMessages);
    const nextLast = nextMessages[nextMessages.length - 1]!;

    const patched = tryPatchChatMessageListRowsTail(
      prevMessages,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    expect(patched).not.toBeNull();

    // 前缀 folded 引用复用（未重算 fold），末条换为 nextLast 引用。
    expect(patched!.folded[0]).toBe(prevFolded[0]);
    expect(patched!.folded[1]).toBe(nextLast);
    // 增量结果与全量 fold 等价。
    expect(patched!.folded).toEqual(foldChatMessagesForList(nextMessages));
    // 前缀 row 引用复用，末行重建。
    expect(patched!.rows[0]).toBe(initialRows[0]);
    expect(
      patched!.rows[1]!.kind === "message" && patched!.rows[1]!.msg.content,
    ).toBe("正在分析代码结构");
  });

  test("falls back to full fold when prevFolded omitted (backwards compatible)", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hi" }),
      msg({ id: 2, role: "assistant", content: "hello" }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(messages, options);
    const nextMessages = [
      messages[0]!,
      msg({ id: 2, role: "assistant", content: "hello!" }),
    ];
    // 不传 prevFolded：退化全量 fold，结果与传 prevFolded 一致。
    const withoutPrevFolded = tryPatchChatMessageListRowsTail(
      messages,
      nextMessages,
      initialRows,
      options,
    );
    const prevFolded = foldChatMessagesForList(messages);
    const withPrevFolded = tryPatchChatMessageListRowsTail(
      messages,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    expect(withoutPrevFolded).not.toBeNull();
    expect(withPrevFolded).not.toBeNull();
    expect(withoutPrevFolded!.rows).toEqual(withPrevFolded!.rows);
    expect(withoutPrevFolded!.folded).toEqual(withPrevFolded!.folded);
  });

  test("returns null when next last message is tool-result absorbed into earlier assistant", () => {
    // 中间夹 user 正文，避免连续 assistant 先被 coalesce；末条 tool_result 被 fold 进更早的 tool_use 后
    // folded 变短，tail-patch 无法安全复用前缀 → null。
    const assistantToolUse = msg({
      id: 1,
      role: "assistant",
      content: "调用工具中",
      parts: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "Read",
          input: { path: "a.ts" },
          status: "completed",
        },
      ],
    });
    const waitUser = msg({ id: 2, role: "user", content: "等一下" });
    const prevMessages = [
      assistantToolUse,
      waitUser,
      msg({ id: 3, role: "assistant", content: "正在处理" }),
    ];
    const nextMessages = [
      assistantToolUse,
      waitUser,
      msg({
        id: 4,
        role: "user",
        content: "Read result",
        parts: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "",
            input: {},
            output: "file contents",
            status: "completed",
          },
        ],
      }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(prevMessages, options);
    const prevFolded = foldChatMessagesForList(prevMessages);
    expect(
      tryPatchChatMessageListRowsTail(
        prevMessages,
        nextMessages,
        initialRows,
        options,
        prevFolded,
      ),
    ).toBeNull();
  });

  test("full-fold patches when consecutive tool-only assistants were message-coalesced", () => {
    const prevMessages = [
      msg({
        id: 1,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r1",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/a.tsx" },
            output: "a",
          },
        ],
      }),
      msg({
        id: 2,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r2",
            name: "Read",
            status: "running",
            input: { file_path: "/repo/b.tsx" },
          },
        ],
      }),
    ];
    const nextMessages = [
      prevMessages[0]!,
      msg({
        id: 2,
        role: "assistant",
        parts: [
          {
            type: "tool_use",
            id: "r2",
            name: "Read",
            status: "completed",
            input: { file_path: "/repo/b.tsx" },
            output: "b",
          },
        ],
      }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(prevMessages, options);
    expect(initialRows).toHaveLength(1);
    expect(
      initialRows[0]!.kind === "message" &&
        initialRows[0]!.msg.parts.filter((p) => p.type === "tool_use").map((p) => (p as { id: string }).id),
    ).toEqual(["r1", "r2"]);
    const patched = tryPatchChatMessageListRowsTail(
      prevMessages,
      nextMessages,
      initialRows,
      options,
      foldChatMessagesForList(prevMessages),
    );
    // 合并后的 folded 末条是合成对象，走全量 fold；结果仍应可用。
    expect(patched).not.toBeNull();
    expect(
      patched!.folded[0]!.parts.some(
        (p) => p.type === "tool_use" && p.id === "r2" && p.status === "completed",
      ),
    ).toBe(true);
  });

  test("appends a new assistant with incremental fold and reuses prefix rows", () => {
    const user = msg({ id: 1, role: "user", content: "hi" });
    const assistant = msg({ id: 2, role: "assistant", content: "hello" });
    const prevMessages = [user, assistant];
    const nextMessages = [
      user,
      assistant,
      msg({
        id: 3,
        role: "assistant",
        parts: [{ type: "tool_use", id: "t1", name: "Bash", status: "running", input: {} }],
      }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: true };
    const initialRows = buildChatMessageListRows(prevMessages, options);
    const prevFolded = foldChatMessagesForList(prevMessages);
    const patched = tryPatchChatMessageListRowsTail(
      prevMessages,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    expect(patched).not.toBeNull();
    // 连续 assistant 会 coalesce：folded 长度不变，末条变为合并对象。
    expect(patched!.folded.length).toBe(prevFolded.length);
    expect(patched!.folded[0]).toBe(prevFolded[0]);
    expect(patched!.folded[1]).not.toBe(prevFolded[1]);
    expect(foldChatMessagesForList(nextMessages)).toEqual(patched!.folded);
    const full = buildChatMessageListRows(nextMessages, options);
    expect(patched!.rows.filter((r) => r.kind === "message")).toHaveLength(
      full.filter((r) => r.kind === "message").length,
    );
  });

  test("appends tool_result user and absorbs into prior tool_use without full fold", () => {
    const user = msg({ id: 1, role: "user", content: "read it" });
    const assistantToolUse = msg({
      id: 2,
      role: "assistant",
      parts: [
        {
          type: "tool_use",
          id: "toolu_abs",
          name: "Read",
          status: "running",
          input: { file_path: "/a.ts" },
        },
      ],
    });
    const prevMessages = [user, assistantToolUse];
    const nextMessages = [
      user,
      assistantToolUse,
      msg({
        id: 3,
        role: "user",
        content: "Read result",
        parts: [
          {
            type: "tool_use",
            id: "toolu_abs",
            name: "",
            input: {},
            output: "file body",
            status: "completed",
          },
        ],
      }),
    ];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(prevMessages, options);
    const prevFolded = foldChatMessagesForList(prevMessages);
    const patched = tryPatchChatMessageListRowsTail(
      prevMessages,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    expect(patched).not.toBeNull();
    expect(patched!.folded).toHaveLength(2);
    expect(
      patched!.folded[1]!.parts?.some(
        (p) => p.type === "tool_use" && p.id === "toolu_abs" && p.status === "completed",
      ),
    ).toBe(true);
    expect(foldChatMessagesForList(nextMessages)).toEqual(patched!.folded);
  });

  test("tool_result 历史续流：合并前缀引用稳定，tail-patch 复用前缀行", () => {
    // 磁盘回放典型形态：每轮 assistant(tool_use) → user(tool_result) → assistant(小结)，
    // tool_result 吸收进助手后，相邻助手 coalesce 成合成行。
    // 修复前每次 fold 都重新克隆这些合成对象，前缀行 msg 引用失配 →
    // tryPatchChatMessageListRowsTail 返回 null 退化为全量重建；合并结果引用稳定后前缀行整块复用。
    const turn = (n: number, toolId: string): ClaudeMessage[] => [
      msg({ id: n * 10 + 1, role: "user", content: `读取 ${n}` }),
      msg({
        id: n * 10 + 2,
        role: "assistant",
        content: `分析 ${n}`,
        parts: [
          { type: "text", text: `分析 ${n}` },
          {
            type: "tool_use",
            id: toolId,
            name: "Read",
            input: { file_path: "/a.ts" },
            status: "completed",
          },
        ],
      }),
      msg({
        id: n * 10 + 3,
        role: "user",
        parts: [
          {
            type: "tool_use",
            id: toolId,
            name: "",
            input: {},
            output: "file body",
            status: "completed",
          },
        ],
      }),
      msg({
        id: n * 10 + 4,
        role: "assistant",
        content: `小结 ${n}`,
        parts: [{ type: "text", text: `小结 ${n}` }],
      }),
    ];
    const history = [...turn(1, "toolu_1"), ...turn(2, "toolu_2")];
    const options = { sessionStatus: "running" as const, showListEndThinkingHint: false };
    const initialRows = buildChatMessageListRows(history, options);
    const prevFolded = foldChatMessagesForList(history);
    // 续流：仅末条助手内容增长（等长替换）。
    const nextMessages = [
      ...history.slice(0, -1),
      msg({
        id: 24,
        role: "assistant",
        content: "小结 2 续写",
        parts: [{ type: "text", text: "小结 2 续写" }],
      }),
    ];
    const patched = tryPatchChatMessageListRowsTail(
      history,
      nextMessages,
      initialRows,
      options,
      prevFolded,
    );
    // 引用稳定后 tail-patch 成功（修复前为 null → 调用方全量重建整表）。
    expect(patched).not.toBeNull();
    // 前两轮折叠行（含被吸收 / 合并的助手）引用稳定，前缀行整块复用。
    expect(patched!.folded[1]).toBe(prevFolded[1]);
    expect(patched!.rows[1]).toBe(initialRows[1]);
    expect(patched!.folded).toEqual(foldChatMessagesForList(nextMessages));
  });
});

describe("showThinkingMessages=false：思考消息隐藏（默认配置关闭）", () => {
  const reasoningOnly = [
    msg({ id: 1, role: "user", content: "hi" }),
    msg({ id: 2, role: "assistant", parts: [{ type: "reasoning", text: "先拆解问题" }] }),
  ];

  test("只含思考的助手消息不再建行，底部提示行接管「思考中」", () => {
    expect(shouldShowListEndThinkingHint(reasoningOnly, "running", false)).toBe(true);
    const rows = buildChatMessageListRows(reasoningOnly, {
      sessionStatus: "running",
      showListEndThinkingHint: true,
      showThinkingMessages: false,
    });
    expect(rows.map((row) => (row.kind === "message" ? row.msg.id : row.kind))).toEqual([
      1,
      "thinking-hint",
    ]);
  });

  test("含正文的助手消息保留，思考段不影响建行", () => {
    const messages = [
      msg({ id: 1, role: "user", content: "hi" }),
      msg({
        id: 2,
        role: "assistant",
        parts: [
          { type: "reasoning", text: "先拆解问题" },
          { type: "text", text: "结论如下" },
        ],
      }),
    ];
    const rows = buildChatMessageListRows(messages, {
      sessionStatus: "idle",
      showListEndThinkingHint: false,
      showThinkingMessages: false,
    });
    expect(rows.map((row) => (row.kind === "message" ? row.msg.id : row.kind))).toEqual([1, 2]);
  });

  test("未传 showThinkingMessages 时保持旧语义（思考消息建行）", () => {
    const rows = buildChatMessageListRows(reasoningOnly, {
      sessionStatus: "running",
      showListEndThinkingHint: false,
    });
    expect(rows.map((row) => (row.kind === "message" ? row.msg.id : row.kind))).toEqual([1, 2]);
  });

  test("隐藏思考后末尾思考不再抑制提示行", () => {
    expect(
      shouldShowListEndThinkingHint(
        [
          msg({ id: 1, role: "user", content: "hi" }),
          msg({ id: 2, role: "assistant", parts: [{ type: "reasoning", text: "   " }] }),
        ],
        "running",
        false,
      ),
    ).toBe(true);
  });
});
