import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolUsePart } from "../../types";
import { compactFileEditEntries, latestToolActivity, shouldRollToolStatus, ToolGroupDisplay } from "./MessageParts";
import { ChatRepositoryProvider } from "./chatRepositoryContext";

function tool(id: string, name: string, input: Record<string, unknown>, status: ToolUsePart["status"]): ToolUsePart {
  return { id, type: "tool_use", name, input, status };
}

describe("latest tool activity", () => {
  test("shows the most recent running command under its count", () => {
    const parts = [tool("a", "Bash", { command: "pwd" }, "completed"), tool("b", "Bash", { command: "rg -n hello src" }, "running")];
    const html = renderToStaticMarkup(<ToolGroupDisplay parts={parts.map((part, originalIndex) => ({ part, originalIndex }))} />);
    expect(html).toContain("执行 2 条命令");
    expect(html).toContain("正在执行");
    expect(html).toContain("rg -n hello src");
    expect(html.indexOf("执行 2 条命令")).toBeLessThan(html.indexOf("正在执行"));
    expect(html).toContain("app-tool-latest-activity__pulse");
    expect(html).toContain("app-tool-group-spinner");
    expect(html).toContain("app-tool-latest-activity--running");
    expect(html).toContain("app-status-text-shimmer");
    expect(html).not.toContain("app-tool-latest-activity__roll-exit");
  });
  test("completed groups render static status without spinners or roll layers", () => {
    const parts = [tool("a", "Bash", { command: "pwd" }, "completed")];
    const html = renderToStaticMarkup(<ToolGroupDisplay parts={parts.map((part, originalIndex) => ({ part, originalIndex }))} />);
    expect(html).toContain("已执行");
    expect(html).not.toContain("app-tool-group-spinner");
    expect(html).not.toContain("app-tool-latest-activity--running");
    expect(html).not.toContain("app-tool-latest-activity__roll-exit");
    expect(html).not.toContain("app-tool-latest-activity__roll-enter");
  });
  test("roll transition only fires from running/pending to a different status", () => {
    expect(shouldRollToolStatus("running", "completed")).toBe(true);
    expect(shouldRollToolStatus("pending", "error")).toBe(true);
    expect(shouldRollToolStatus("running", "running")).toBe(false);
    expect(shouldRollToolStatus("completed", "completed")).toBe(false);
    expect(shouldRollToolStatus(null, "running")).toBe(false);
    expect(shouldRollToolStatus("completed", "running")).toBe(false);
  });
  test("uses active item when simultaneous later work has already finished", () => {
    const active = tool("read", "Read", { file_path: "/repo/main.ts" }, "running");
    const completed = tool("done", "Bash", { command: "pwd" }, "completed");
    expect(latestToolActivity([active, completed])).toMatchObject({ action: "正在读取", detail: "main.ts", part: active });
  });
  test("retains the latest completed or failed activity and skips unknown entries", () => {
    expect(latestToolActivity([tool("done", "Bash", { command: "bun test" }, "completed")])).toMatchObject({ action: "已执行", detail: "bun test", running: false });
    expect(latestToolActivity([tool("agy", "run_command", { CommandLine: "echo hello_headless_demo" }, "completed")])).toMatchObject({ action: "已执行", detail: "echo hello_headless_demo", running: false });
    expect(latestToolActivity([tool("error", "Read", { file_path: "/repo/a.ts" }, "error")])).toMatchObject({ action: "读取失败", detail: "a.ts" });
    expect(latestToolActivity([tool("unknown", "unknown", {}, "completed")])).toBeNull();
  });
});


describe("compact file edits", () => {
  test("groups multiple file edits without rendering patch bodies", () => {
    const parts = [
      tool("one", "Edit", { file_path: "/repo/src/a.ts", old_string: "before_a", new_string: "after_a" }, "completed"),
      tool("two", "Edit", { file_path: "/repo/src/b.css", old_string: "before_b", new_string: "after_b" }, "completed"),
    ];
    const html = renderToStaticMarkup(<ChatRepositoryProvider repositoryPath="/repo"><ToolGroupDisplay parts={parts.map((part, originalIndex) => ({ part, originalIndex }))} /></ChatRepositoryProvider>);
    expect(html.match(/app-turn-files-changed--compact/g)).toHaveLength(1);
    expect(html).toContain("a.ts");
    expect(html).toContain("b.css");
    expect(html).toContain("+1");
    expect(html).toContain("-1");
    expect(html).not.toContain("before_a");
    expect(html).not.toContain("after_b");
    expect(html).not.toContain("app-tool-edit-card__body");
    expect(html).toContain("app-turn-files-changed__filename--clickable");
  });
  test("merges relative and absolute references to the same file", () => {
    const parts = [
      tool("one", "Edit", { file_path: "src/a.ts", old_string: "one", new_string: "two" }, "completed"),
      tool("two", "Edit", { file_path: "/repo/src/a.ts", old_string: "two", new_string: "three" }, "completed"),
    ];
    expect(compactFileEditEntries(parts, "/repo")).toEqual([expect.objectContaining({ fileName: "a.ts", addedLineCount: 2, removedLineCount: 2 })]);
  });

  test("keeps spinner outside text container and renders semantic nowrap segments for clean wrapping", () => {
    const parts = [
      tool("e1", "Edit", { file_path: "/repo/src/a.ts", old_string: "a", new_string: "a\nb" }, "completed"),
      tool("r1", "Read", { file_path: "/repo/src/media.js" }, "completed"),
      tool("s1", "Grep", { pattern: "foo" }, "completed"),
      tool("c1", "Bash", { command: "bun test" }, "running"),
    ];
    const html = renderToStaticMarkup(
      <ToolGroupDisplay parts={parts.map((part, originalIndex) => ({ part, originalIndex }))} />,
    );
    expect(html.indexOf("app-tool-group-spinner")).toBeLessThan(
      html.indexOf("app-message-parts__tool-group-summary__text"),
    );
    expect(html).toContain("app-message-parts__tool-group-summary__segment--nowrap");
    expect(html).toContain("<wbr/>");
    expect(html).toContain("执行 1 条命令");
  });

  test("strips leading cd <repo> && prefix from command detail while keeping fullDetail", () => {
    const parts = [
      tool(
        "cmd1",
        "run_command",
        { CommandLine: "cd /Users/me/wise-tui && bun test src/foo.test.ts" },
        "completed",
      ),
    ];
    expect(latestToolActivity(parts, "/Users/me/wise-tui")).toMatchObject({
      action: "已执行",
      detail: "bun test src/foo.test.ts",
      fullDetail: "cd /Users/me/wise-tui && bun test src/foo.test.ts",
      running: false,
    });
    expect(
      latestToolActivity(
        [
          tool(
            "cmd2",
            "Bash",
            { command: 'cd "/Users/me/wise-tui/" ; bun run build' },
            "completed",
          ),
        ],
        "/Users/me/wise-tui",
      ),
    ).toMatchObject({
      detail: "bun run build",
      fullDetail: 'cd "/Users/me/wise-tui/" ; bun run build',
    });
    expect(
      latestToolActivity(
        [tool("cmd3", "Bash", { command: "cd /Users/me/wise-tui" }, "completed")],
        "/Users/me/wise-tui",
      ),
    ).toMatchObject({
      detail: "cd /Users/me/wise-tui",
    });
  });

  test("suppresses completed redundant edit latest-activity when edit file rows are shown", () => {
    const parts = [
      tool(
        "e1",
        "Edit",
        { file_path: "/repo/src/a.ts", old_string: "old", new_string: "new" },
        "completed",
      ),
    ];
    const html = renderToStaticMarkup(
      <ChatRepositoryProvider repositoryPath="/repo">
        <ToolGroupDisplay
          parts={parts.map((part, originalIndex) => ({ part, originalIndex }))}
        />
      </ChatRepositoryProvider>,
    );
    expect(html).not.toContain("app-tool-latest-activity");
    expect(html).toContain("app-turn-files-changed__filename");
  });

  test("renders turnTiming badge inside ToolGroupDisplay summary aside", () => {
    const parts = [
      tool("cmd1", "Bash", { command: "bun test" }, "completed"),
    ];
    const html = renderToStaticMarkup(
      <ToolGroupDisplay
        parts={parts.map((part, originalIndex) => ({ part, originalIndex }))}
        turnTiming={{ startedAt: 1000, completedAt: 16000 }}
      />,
    );
    expect(html).toContain("app-message-parts__tool-group-summary__aside");
    expect(html).toContain("app-message-process__duration");
    expect(html).toContain("用时 15秒");
  });
});
