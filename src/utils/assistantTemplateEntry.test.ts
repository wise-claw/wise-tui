import { describe, expect, test } from "bun:test";
import type { AssistantEntry } from "../types/assistant";
import {
  assistantEntryActionLabel,
  assistantEntryKindLabel,
  isAssistantConversationEntry,
  normalizeAssistantEntryScript,
  resolveAssistantEntryKind,
  resolveAssistantRunScriptCommand,
  resolveAssistantRunScriptSource,
  toTerminalInjectableScriptCommand,
} from "./assistantTemplateEntry";

function customAssistant(partial: Partial<AssistantEntry>): AssistantEntry {
  return {
    id: "custom:test",
    source: "custom",
    name: "测试",
    description: "",
    avatarColor: null,
    engineId: "claude",
    model: null,
    systemPrompt: "",
    customId: "test",
    createdAt: "",
    updatedAt: "",
    ...partial,
  };
}

describe("assistantTemplateEntry", () => {
  test("resolveAssistantEntryKind defaults custom templates to dispatch_direct", () => {
    expect(resolveAssistantEntryKind(customAssistant({}))).toBe("dispatch_direct");
  });

  test("resolveAssistantEntryKind reads custom entry kinds", () => {
    expect(resolveAssistantEntryKind(customAssistant({ entryKind: "dispatch_direct" }))).toBe(
      "dispatch_direct",
    );
    expect(resolveAssistantEntryKind(customAssistant({ entryKind: "open_link" }))).toBe("open_link");
    expect(resolveAssistantEntryKind(customAssistant({ entryKind: "run_workflow" }))).toBe(
      "run_workflow",
    );
    expect(resolveAssistantEntryKind(customAssistant({ entryKind: "run_script" }))).toBe(
      "run_script",
    );
  });

  test("resolveAssistantEntryKind rejects legacy conversation kind", () => {
    expect(resolveAssistantEntryKind(customAssistant({ entryKind: "conversation" as never }))).toBe(
      "dispatch_direct",
    );
  });

  test("builtin assistants always resolve to dispatch_direct", () => {
    expect(
      resolveAssistantEntryKind({
        id: "builtin:word-doc",
        source: "builtin",
        entryKind: "open_link",
      } as AssistantEntry),
    ).toBe("dispatch_direct");
  });

  test("extension assistants always resolve to dispatch_direct", () => {
    expect(
      resolveAssistantEntryKind({
        id: "extension:foo",
        source: "extension",
      } as AssistantEntry),
    ).toBe("dispatch_direct");
  });

  test("labels and action text", () => {
    expect(assistantEntryKindLabel("dispatch_direct")).toBe("立即执行");
    expect(assistantEntryKindLabel("run_workflow")).toBe("直接派发执行");
    expect(assistantEntryActionLabel("open_link")).toBe("打开链接");
    expect(assistantEntryActionLabel("run_workflow")).toBe("派发执行");
    expect(assistantEntryActionLabel("dispatch_direct")).toBe("立即执行");
    // 对话助手形态已下线：isAssistantConversationEntry 始终返回 false
    expect(isAssistantConversationEntry(customAssistant({}))).toBe(false);
    expect(isAssistantConversationEntry(customAssistant({ entryKind: "run_workflow" }))).toBe(false);
  });

  test("normalizeAssistantEntryScript normalizes curly quotes and markdown fences", () => {
    expect(normalizeAssistantEntryScript('echo “你好”')).toBe('echo "你好"');
    expect(normalizeAssistantEntryScript("```bash\necho hi\n```")).toBe("echo hi");
  });

  test("resolveAssistantRunScriptSource prefers a repository-relative file path", () => {
    expect(
      resolveAssistantRunScriptSource({
        entryScript: "echo hi",
        entryScriptFilePath: "scripts/echo.sh",
      }),
    ).toBe("file");
    expect(
      resolveAssistantRunScriptSource({
        entryScript: "echo hi",
        entryScriptFilePath: "",
      }),
    ).toBe("inline");
  });

  test("resolveAssistantRunScriptCommand runs the file or inline script", () => {
    expect(
      resolveAssistantRunScriptCommand({
        entryScript: "",
        entryScriptFilePath: "bin/job.sh",
      }),
    ).toEqual({
      ok: true,
      mode: "file",
      scriptFilePath: "bin/job.sh",
      command: "zsh -- './bin/job.sh'",
    });
    expect(
      resolveAssistantRunScriptCommand({
        entryScript: "echo hi",
        entryScriptFilePath: "",
      }),
    ).toEqual({ ok: true, mode: "inline", command: "echo hi" });
    expect(
      resolveAssistantRunScriptCommand({
        entryScript: "  ",
        entryScriptFilePath: "",
      }),
    ).toEqual({ ok: false, reason: "脚本内容为空" });
  });

  test("toTerminalInjectableScriptCommand keeps single-line commands and wraps multiline scripts", () => {
    expect(toTerminalInjectableScriptCommand("bun run tauri:replace")).toBe(
      "bun run tauri:replace",
    );
    expect(toTerminalInjectableScriptCommand("zsh -- './scripts/echo.sh'")).toBe(
      "zsh -- './scripts/echo.sh'",
    );

    const multiline = "echo '第一行'\necho second";
    const wrapped = toTerminalInjectableScriptCommand(multiline);
    expect(wrapped).not.toContain("\n");
    expect(wrapped.startsWith('zsh -c "$(printf \'%s\' \'')).toBe(true);
    expect(wrapped.endsWith("' | base64 --decode)\"")).toBe(true);
    // 解出 base64 后应还原原始脚本（含 UTF-8 中文）。
    const match = wrapped.match(/'([A-Za-z0-9+/=]+)'/);
    expect(match?.[1]).toBeTruthy();
    const decoded = Buffer.from(match![1]!, "base64").toString("utf8");
    expect(decoded).toBe(multiline);
  });
});