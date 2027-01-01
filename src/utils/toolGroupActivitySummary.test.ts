import { describe, expect, test } from "bun:test";
import type { ToolUsePart } from "../types";
import { buildToolGroupActivitySummary } from "./toolGroupActivitySummary";

function tool(
  name: string,
  input: Record<string, unknown> = {},
  status: ToolUsePart["status"] = "completed",
): ToolUsePart {
  return {
    type: "tool_use",
    id: `id-${name}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    input,
    status,
  };
}

describe("buildToolGroupActivitySummary", () => {
  test("summarizes explore + search + tools + command like Cursor", () => {
    const summary = buildToolGroupActivitySummary([
      tool("Read", { file_path: "/repo/.agents/skills/foo/SKILL.md" }),
      tool("Grep", { pattern: "GlobalComposer" }),
      tool("Grep", { pattern: "常用语" }),
      tool("mcp__codegraph__codegraph_explore", { query: "phrases" }),
      tool("Task", { description: "explore" }),
      tool("Bash", { command: "ls" }),
    ]);
    expect(summary.label).toContain("探索了 SKILL.md");
    expect(summary.label).toContain("2 次搜索");
    expect(summary.label).toContain("2 个工具");
    expect(summary.label).toContain("执行 1 条命令");
    expect(summary.running).toBe(false);
  });

  test("summarizes edits with line counts", () => {
    const summary = buildToolGroupActivitySummary([
      tool("Edit", {
        file_path: "/repo/a.tsx",
        old_string: "a\nb\n",
        new_string: "a\nb\nc\nd\n",
      }),
      tool("Edit", {
        file_path: "/repo/b.tsx",
        old_string: "x\ny\nz\n",
        new_string: "x\n",
      }),
      tool("Read", { file_path: "/repo/c.ts" }),
      tool("Read", { file_path: "/repo/d.ts" }),
    ]);
    expect(summary.label).toContain("编辑了 2 个文件");
    // 对照 Codex 桌面端：有编辑时仍保留首个被探索文件名。
    expect(summary.label).toContain("探索了 c.ts 等 2 个文件");
    expect(summary.addedLines).toBeGreaterThan(0);
    expect(summary.removedLines).toBeGreaterThan(0);
  });

  test("keeps running group statistics complete", () => {
    const summary = buildToolGroupActivitySummary([
      tool("Read", { file_path: "/repo/a.ts" }, "running"),
    ]);
    expect(summary.running).toBe(true);
    expect(summary.label).toBe("探索了 a.ts");
    expect(summary.liveFocus).toBe("正在查阅 a.ts");
  });

  test("classifies browser and desktop CUA tools and extracts liveFocus", () => {
    const summary = buildToolGroupActivitySummary([
      tool("browser_navigate", { url: "https://example.com" }, "completed"),
      tool("mcp__cua-driver__click", { description: "点击登录按钮" }, "running"),
    ]);
    expect(summary.label).toContain("操作网页 1 次");
    expect(summary.label).toContain("操作桌面 1 次");
    expect(summary.liveFocus).toBe("点击登录按钮");
  });

  test("classifies Antigravity native tools and ignores internal bookkeeping tools", () => {
    const summary = buildToolGroupActivitySummary([
      tool("update_steps", { steps: ["a", "b"] }),
      tool("task_boundary", { TaskName: "Writing" }),
      tool("view_file", { AbsolutePath: "/Users/me/.agents/skills/wechat-mp-article-writer/SKILL.md" }),
      tool("search_web", { query: "鱼油 EPA DHA" }),
      tool("write_to_file", { TargetFile: "/tmp/article.md", CodeContent: "# Title\nbody\n" }),
      tool("run_command", { CommandLine: "python3 render.py" }),
    ]);
    expect(summary.label).toContain("编辑了 article.md");
    expect(summary.label).toContain("探索了 SKILL.md");
    expect(summary.label).toContain("1 次搜索");
    expect(summary.label).toContain("执行 1 条命令");
    expect(summary.label).not.toContain("个工具");
    expect(summary.toolCount).toBe(4);
  });

  test("classifies Codex native command tools and ignores update_plan bookkeeping", () => {
    const summary = buildToolGroupActivitySummary([
      tool("update_plan", { plan: [{ status: "in_progress", step: "write" }] }),
      tool("exec_command", { cmd: "ls -la" }),
      tool("write_stdin", { chars: "\n" }),
      tool("apply_patch", {
        file_path: "/repo/article.md",
        patch: "+# Title\n+body\n",
      }),
    ]);
    expect(summary.label).toContain("编辑了 article.md");
    expect(summary.label).toContain("执行 2 条命令");
    expect(summary.label).not.toContain("个工具");
    expect(summary.toolCount).toBe(3);
  });

  test("deduplicates repeated edits and reads of the same file while preserving totals and toolCount", () => {
    const summary = buildToolGroupActivitySummary(
      [
        tool("Edit", {
          file_path: "/repo/src/utils/a.ts",
          old_string: "a",
          new_string: "a\nb",
        }),
        tool("Edit", {
          file_path: "src/utils/a.ts",
          old_string: "b",
          new_string: "b\nc\nd",
        }),
        tool("Edit", {
          file_path: "/repo/src/utils/b.ts",
          old_string: "x\ny",
          new_string: "x",
        }),
        tool("Read", { file_path: "/repo/src/utils/a.ts" }),
        tool("Read", { file_path: "src/utils/a.ts" }),
        tool("Read", { file_path: "/repo/src/utils/c.ts" }),
      ],
      "/repo",
    );
    expect(summary.label).toContain("编辑了 2 个文件");
    expect(summary.label).toContain("探索了 a.ts 等 2 个文件");
    expect(summary.addedLines).toBe(3);
    expect(summary.removedLines).toBe(1);
    expect(summary.toolCount).toBe(6);
  });
});
